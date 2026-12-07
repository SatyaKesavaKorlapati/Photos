import { readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { toCloudError, type CloudError } from '../cloud/errors'
import { getDb } from '../db'
import { backoffDelay } from '../util/backoff'
import type { CloudEvent, OperationKind, OperationStatus, OperationView } from '../../shared/cloudContract'

export interface OperationRow {
  id: number
  operation: OperationKind
  asset_id: number | null
  cloud_connection_id: number | null
  priority: number
  status: OperationStatus
  retries: number
  max_retries: number
  payload: string | null
}

export interface OperationContext {
  signal: AbortSignal
  progress(received: number, total: number): void
}

export type OperationHandler = (op: OperationRow, ctx: OperationContext) => Promise<void>

export interface QueueDeps {
  handlers: Partial<Record<OperationKind, OperationHandler>>
  /** `net.isOnline()` plus a cheap authenticated probe, cached by the caller. */
  online(): Promise<boolean>
  emit(ev: CloudEvent): void
  /** Cache folder whose half-written `.part` downloads are removed on boot. */
  cacheRoot?(): string
  now?: () => number
}

/** These mean "not now", not "this operation is broken": they pause instead of using up a retry. */
const PAUSING = new Set(['E_OFFLINE', 'E_QUOTA_EXCEEDED', 'E_REAUTH_REQUIRED'])
const PAUSE_MS: Record<string, number> = { E_OFFLINE: 30_000, E_QUOTA_EXCEEDED: 15 * 60_000, E_REAUTH_REQUIRED: 10 * 60_000 }
const LANES: { name: string; kinds: OperationKind[]; concurrency: number }[] = [
  { name: 'catalog', kinds: ['SYNC_CATALOG', 'UPLOAD'], concurrency: 1 },
  { name: 'transfer', kinds: ['DOWNLOAD_FULL', 'KEEP_OFFLINE', 'RELEASE_OFFLINE', 'VERIFY', 'FREE_LOCAL', 'REINDEX'], concurrency: 3 }
]
const TICK_MS = 1000
const DONE_VISIBLE_MS = 10 * 60_000

export interface EnqueueOptions {
  assetId?: number | null
  connectionId?: number | null
  priority?: number
  payload?: unknown
  maxRetries?: number
}

/**
 * Durable job queue over `cloud_operations`. Work survives restarts and offline periods: nothing is lost when the
 * network drops or the app quits mid-transfer.
 */
export class OperationQueue {
  private running = new Map<number, AbortController>()
  private timer: NodeJS.Timeout | null = null
  private stopping = false
  private ticking: Promise<void> | null = null
  private pausedUntil = 0
  private wasOnline = true

  constructor(private readonly deps: QueueDeps) {}

  private now(): number {
    return (this.deps.now ?? Date.now)()
  }

  private changed(): void {
    this.deps.emit({ type: 'operations-changed' })
  }

  /** The process died mid-operation: everything in flight goes back to pending and partial downloads are dropped. */
  async recover(): Promise<number> {
    const n = Number(getDb().prepare("UPDATE cloud_operations SET status = 'pending' WHERE status = 'in_flight'").run().changes)
    const root = this.deps.cacheRoot?.()
    if (root) await removeParts(join(root, 'cloud'))
    return n
  }

  /** Adds an operation unless the same one is already waiting or running. Returns its id. */
  enqueue(kind: OperationKind, o: EnqueueOptions = {}): number {
    const d = getDb()
    const dup = d.prepare(`SELECT id FROM cloud_operations WHERE operation = ? AND status IN ('pending', 'in_flight')
      AND asset_id IS ? AND cloud_connection_id IS ? AND payload IS ?`)
      .get(kind, o.assetId ?? null, o.connectionId ?? null, o.payload === undefined ? null : JSON.stringify(o.payload)) as { id: number } | undefined
    if (dup) {
      if (o.priority !== undefined) d.prepare('UPDATE cloud_operations SET priority = MIN(priority, ?) WHERE id = ?').run(o.priority, dup.id)
      return dup.id
    }
    const r = d.prepare(`INSERT INTO cloud_operations (operation, asset_id, cloud_connection_id, priority, max_retries, payload, created_at, next_attempt_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 0)`)
      .run(kind, o.assetId ?? null, o.connectionId ?? null, o.priority ?? 50, o.maxRetries ?? 5, o.payload === undefined ? null : JSON.stringify(o.payload), this.now())
    this.changed()
    this.wake()
    return Number(r.lastInsertRowid)
  }

  start(): void {
    this.stopping = false
    this.schedule(0)
  }

  /** Stops the loop and aborts transfers; interrupted rows stay `in_flight` and are recovered on the next boot. */
  stop(): void {
    this.stopping = true
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    for (const c of this.running.values()) c.abort()
  }

  private schedule(ms: number): void {
    if (this.stopping) return
    if (this.timer) clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.timer = null
      void this.tick().finally(() => this.schedule(TICK_MS))
    }, ms)
    this.timer.unref?.()
  }

  wake(): void {
    if (this.timer && !this.ticking) this.schedule(0)
  }

  /** One scheduling pass: fills every lane's free slots with runnable work. Returns once they are started. */
  tick(): Promise<void> {
    this.ticking ??= this.fill().finally(() => { this.ticking = null })
    return this.ticking
  }

  private async fill(): Promise<void> {
    const now = this.now()
    if (now < this.pausedUntil) return
    const d = getDb()
    const runnable = (kinds: OperationKind[], limit: number) =>
      d.prepare(`SELECT id, operation, asset_id, cloud_connection_id, priority, status, retries, max_retries, payload FROM cloud_operations
        WHERE status = 'pending' AND next_attempt_at <= ? AND operation IN (${kinds.map(() => '?').join(',')})
        ORDER BY priority, created_at, id LIMIT ?`).all(now, ...kinds, limit) as unknown as OperationRow[]
    const busy = (kinds: OperationKind[]) => (d.prepare(`SELECT COUNT(*) n FROM cloud_operations WHERE status = 'in_flight' AND operation IN (${kinds.map(() => '?').join(',')})`).get(...kinds) as { n: number }).n
    const batch: OperationRow[] = []
    for (const lane of LANES) {
      const free = lane.concurrency - busy(lane.kinds)
      if (free > 0) batch.push(...runnable(lane.kinds, free))
    }
    if (!batch.length) return
    const online = await this.deps.online().catch(() => false)
    if (online !== this.wasOnline) {
      this.wasOnline = online
      this.deps.emit({ type: 'online', online })
    }
    if (!online) {
      this.pausedUntil = this.now() + PAUSE_MS.E_OFFLINE
      return
    }
    for (const op of batch) this.run(op)
  }

  private run(op: OperationRow): void {
    const d = getDb()
    const handler = this.deps.handlers[op.operation]
    if (!handler) return
    const claimed = d.prepare("UPDATE cloud_operations SET status = 'in_flight', last_attempted_at = ? WHERE id = ? AND status = 'pending'").run(this.now(), op.id).changes
    if (!claimed) return
    const ctrl = new AbortController()
    this.running.set(op.id, ctrl)
    this.changed()
    const progress = (received: number, total: number) =>
      this.deps.emit({ type: 'transfer-progress', operationId: op.id, assetId: op.asset_id, received, total, status: 'in_flight' })
    void handler(op, { signal: ctrl.signal, progress })
      .then(() => {
        d.prepare("UPDATE cloud_operations SET status = 'done', completed_at = ?, last_error_code = NULL, last_error = NULL WHERE id = ? AND status = 'in_flight'").run(this.now(), op.id)
        this.deps.emit({ type: 'transfer-progress', operationId: op.id, assetId: op.asset_id, received: 1, total: 1, status: 'done' })
      })
      .catch((e) => this.failed(op, toCloudError(e), ctrl.signal.aborted))
      .finally(() => {
        this.running.delete(op.id)
        this.changed()
        this.wake()
      })
  }

  private failed(op: OperationRow, e: CloudError, aborted: boolean): void {
    const d = getDb()
    if (this.stopping) return // left in_flight on purpose; recovered on the next boot
    const status = (d.prepare('SELECT status FROM cloud_operations WHERE id = ?').get(op.id) as { status: string } | undefined)?.status
    if (status !== 'in_flight') return // cancelled meanwhile
    const now = this.now()
    if (aborted && e.code === 'E_INTERRUPTED') {
      d.prepare("UPDATE cloud_operations SET status = 'cancelled', completed_at = ? WHERE id = ?").run(now, op.id)
    } else if (PAUSING.has(e.code)) {
      const wait = PAUSE_MS[e.code]
      if (e.code === 'E_OFFLINE') this.pausedUntil = now + wait
      d.prepare("UPDATE cloud_operations SET status = 'pending', next_attempt_at = ?, last_error_code = ?, last_error = ? WHERE id = ?").run(now + wait, e.code, e.message, op.id)
    } else {
      const retries = op.retries + 1
      const dead = retries >= op.max_retries
      d.prepare(`UPDATE cloud_operations SET status = ?, retries = ?, next_attempt_at = ?, last_error_code = ?, last_error = ?, completed_at = ? WHERE id = ?`)
        .run(dead ? 'failed' : 'pending', retries, now + backoffDelay(retries), e.code, e.message, dead ? now : null, op.id)
    }
    this.deps.emit({ type: 'transfer-progress', operationId: op.id, assetId: op.asset_id, received: 0, total: 0, status: PAUSING.has(e.code) ? 'pending' : 'failed' })
  }

  /** Puts a failed or cancelled operation back in line with a fresh retry budget. */
  retry(id: number): void {
    getDb().prepare("UPDATE cloud_operations SET status = 'pending', retries = 0, next_attempt_at = 0, completed_at = NULL WHERE id = ? AND status IN ('failed', 'cancelled', 'pending')").run(id)
    this.pausedUntil = 0
    this.changed()
    this.wake()
  }

  cancel(id: number): void {
    getDb().prepare("UPDATE cloud_operations SET status = 'cancelled', completed_at = ? WHERE id = ? AND status IN ('pending', 'in_flight')").run(this.now(), id)
    this.running.get(id)?.abort()
    this.changed()
  }

  /** Lets queued work run right away, e.g. when the network comes back. */
  resume(): void {
    this.pausedUntil = 0
    getDb().prepare("UPDATE cloud_operations SET next_attempt_at = 0 WHERE status = 'pending' AND last_error_code = 'E_OFFLINE'").run()
    this.wake()
  }

  list(): OperationView[] {
    const rows = getDb().prepare(`SELECT o.id, o.operation, o.asset_id, a.name, o.status, o.retries, o.last_error_code, o.last_error, o.created_at
      FROM cloud_operations o LEFT JOIN assets a ON a.id = o.asset_id
      WHERE o.status IN ('pending', 'in_flight', 'failed') OR (o.completed_at IS NOT NULL AND o.completed_at > ?)
      ORDER BY CASE o.status WHEN 'in_flight' THEN 0 WHEN 'failed' THEN 1 WHEN 'pending' THEN 2 ELSE 3 END, o.priority, o.created_at DESC LIMIT 200`)
      .all(this.now() - DONE_VISIBLE_MS) as {
        id: number; operation: OperationKind; asset_id: number | null; name: string | null; status: OperationStatus
        retries: number; last_error_code: string | null; last_error: string | null; created_at: number
      }[]
    return rows.map((r) => ({
      id: r.id, operation: r.operation, assetId: r.asset_id, assetName: r.name, status: r.status, retries: r.retries,
      lastErrorCode: r.last_error_code, lastError: r.last_error, createdAt: r.created_at
    }))
  }

  /** Finished history older than a week is dropped; failures stay until retried or dismissed. */
  prune(): void {
    getDb().prepare("DELETE FROM cloud_operations WHERE status IN ('done', 'cancelled') AND completed_at < ?").run(this.now() - 7 * 86_400_000)
  }

  get activeCount(): number {
    return this.running.size
  }
}

async function removeParts(dir: string): Promise<void> {
  const list = await readdir(dir, { withFileTypes: true }).catch(() => [])
  for (const e of list) {
    const p = join(dir, e.name)
    if (e.isDirectory()) await removeParts(p)
    else if (e.name.endsWith('.part')) await rm(p, { force: true }).catch(() => undefined)
  }
}
