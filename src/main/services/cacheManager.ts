import { existsSync } from 'node:fs'
import { readdir, rm, rmdir, stat } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { CloudError } from '../cloud/errors'
import { getDb, tx } from '../db'
import type { CacheStats, CacheVariant } from '../../shared/cloudContract'
import type { CachedFile } from './downloader'

export const HIGH_WATER = 0.9
export const LOW_WATER = 0.7
const TOUCH_FLUSH_MS = 2000

export interface CacheManagerDeps {
  /** Library cache folder; downloaded originals live under `<root>/cloud`. */
  root(): string
  cap(): number
  now?: () => number
}

interface EntryRow {
  id: number
  asset_id: number
  variant: string
  file_path: string
  bytes: number
  pinned: number
}

/**
 * Bounded LRU over downloaded cloud originals. Thumbnails are not counted: they are catalog data and never evicted.
 * Pinned entries (Keep Offline) are never evicted either; they can push usage past the cap, which the UI reports.
 */
export class CacheManager {
  private touches = new Map<string, { assetId: number; variant: string; at: number }>()
  private timer: NodeJS.Timeout | null = null
  private evicting: Promise<number> | null = null

  constructor(private readonly deps: CacheManagerDeps) {}

  private now(): number {
    return (this.deps.now ?? Date.now)()
  }

  private cloudDir(): string {
    return join(this.deps.root(), 'cloud')
  }

  /** Bytes counted against the cap. Sidecars are catalog data: always pinned and outside the cap. */
  used(): { total: number; pinned: number } {
    const r = getDb().prepare(`SELECT COALESCE(SUM(bytes), 0) total, COALESCE(SUM(CASE WHEN pinned = 1 THEN bytes END), 0) pinned
      FROM cache_entries WHERE variant <> 'sidecar'`).get() as { total: number; pinned: number }
    return r
  }

  record(f: CachedFile): void {
    const d = getDb()
    const keepOffline = (d.prepare('SELECT keep_offline FROM assets WHERE id = ?').get(f.assetId) as { keep_offline: number } | undefined)?.keep_offline ?? 0
    const keep = keepOffline || f.variant === 'sidecar' ? 1 : 0
    const now = this.now()
    d.prepare(`INSERT INTO cache_entries (asset_id, variant, file_path, bytes, pinned, created_at, last_access_at, access_count)
      VALUES (?, ?, ?, ?, ?, ?, ?, 1)
      ON CONFLICT(asset_id, variant) DO UPDATE SET file_path = excluded.file_path, bytes = excluded.bytes,
        pinned = MAX(pinned, excluded.pinned), last_access_at = excluded.last_access_at, access_count = access_count + 1`)
      .run(f.assetId, f.variant, f.filePath, f.bytes, keep, now, now)
    if (this.used().total > this.deps.cap() * HIGH_WATER) void this.evictTo(this.deps.cap() * LOW_WATER)
  }

  /** Records a cache hit. Writes are batched so scrolling through a cached album doesn't hammer SQLite. */
  touch(assetId: number, variant: CacheVariant | string): void {
    this.touches.set(`${assetId}|${variant}`, { assetId, variant, at: this.now() })
    if (!this.timer) {
      this.timer = setTimeout(() => this.flush(), TOUCH_FLUSH_MS)
      this.timer.unref?.()
    }
  }

  flush(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    if (!this.touches.size) return
    const list = [...this.touches.values()]
    this.touches.clear()
    const st = getDb().prepare('UPDATE cache_entries SET last_access_at = MAX(last_access_at, ?), access_count = access_count + 1 WHERE asset_id = ? AND variant = ?')
    tx(() => {
      for (const t of list) st.run(t.at, t.assetId, t.variant)
    })
  }

  /** Makes room before a download. Throws E_CACHE_FULL when pinned files leave no space for it. */
  async reserve(bytes: number): Promise<void> {
    const cap = this.deps.cap()
    const { total, pinned } = this.used()
    if (pinned + bytes > cap) throw new CloudError('E_CACHE_FULL', 'Not enough cache space: files kept offline fill the cache. Raise the cache size or release some.')
    if (total + bytes <= cap * HIGH_WATER) return
    await this.evictTo(Math.max(0, cap * LOW_WATER - bytes))
  }

  /** Evicts unpinned entries, least recently used first, until usage is at most `target`. Returns bytes freed. */
  evictTo(target: number): Promise<number> {
    if (this.evicting) return this.evicting.then(() => (this.used().total > target ? this.evictTo(target) : 0))
    this.flush()
    this.evicting = (async () => {
      const d = getDb()
      let total = this.used().total
      let freed = 0
      if (total <= target) return 0
      const rows = d.prepare('SELECT id, asset_id, variant, file_path, bytes, pinned FROM cache_entries WHERE pinned = 0 ORDER BY pinned ASC, last_access_at ASC, id ASC').all() as unknown as EntryRow[]
      for (const r of rows) {
        if (total <= target) break
        if (!(await this.remove(r))) continue
        total -= r.bytes
        freed += r.bytes
      }
      return freed
    })().finally(() => { this.evicting = null })
    return this.evicting
  }

  /** Deletes one cached file and its row. False when the file is open elsewhere (EBUSY on Windows) and was kept. */
  private async remove(r: EntryRow): Promise<boolean> {
    if (!this.inside(r.file_path)) return false
    try {
      await rm(r.file_path, { force: true })
    } catch {
      return false
    }
    await rmdir(dirname(r.file_path)).catch(() => undefined)
    getDb().prepare('DELETE FROM cache_entries WHERE id = ?').run(r.id)
    return true
  }

  /** Remove Download: drops these assets' cached originals now, pinned or not. Returns bytes freed. */
  async drop(assetIds: number[]): Promise<number> {
    if (!assetIds.length) return 0
    const rows = getDb().prepare(`SELECT id, asset_id, variant, file_path, bytes, pinned FROM cache_entries WHERE variant <> 'sidecar' AND asset_id IN (${assetIds.map(() => '?').join(',')})`)
      .all(...assetIds) as unknown as EntryRow[]
    let freed = 0
    for (const r of rows) if (await this.remove(r)) freed += r.bytes
    return freed
  }

  private inside(p: string): boolean {
    if (!this.deps.root()) return false
    const base = resolve(this.cloudDir()).toLowerCase()
    return resolve(p).toLowerCase().startsWith(base)
  }

  pin(assetIds: number[], pinned: boolean): void {
    if (!assetIds.length) return
    getDb().prepare(`UPDATE cache_entries SET pinned = ? WHERE variant <> 'sidecar' AND asset_id IN (${assetIds.map(() => '?').join(',')})`).run(pinned ? 1 : 0, ...assetIds)
    if (!pinned && this.used().total > this.deps.cap() * HIGH_WATER) void this.evictTo(this.deps.cap() * LOW_WATER)
  }

  async setCap(bytes: number): Promise<void> {
    if (this.used().total > bytes * HIGH_WATER) await this.evictTo(bytes * LOW_WATER)
  }

  /** Drops every unpinned cached original. */
  clear(): Promise<number> {
    return this.evictTo(0)
  }

  /**
   * Brings the folder and the table back in agreement after a crash or a manual cleanup: rows whose file is gone are
   * dropped, stray files (including half-written `.part` downloads) are deleted.
   */
  async reconcile(): Promise<{ droppedRows: number; removedFiles: number; removedBytes: number }> {
    if (!this.deps.root()) return { droppedRows: 0, removedFiles: 0, removedBytes: 0 }
    const d = getDb()
    const rows = d.prepare('SELECT id, file_path FROM cache_entries').all() as { id: number; file_path: string }[]
    const known = new Set<string>()
    let droppedRows = 0
    for (const r of rows) {
      if (existsSync(r.file_path)) known.add(resolve(r.file_path).toLowerCase())
      else {
        d.prepare('DELETE FROM cache_entries WHERE id = ?').run(r.id)
        droppedRows++
      }
    }
    let removedFiles = 0
    let removedBytes = 0
    const walk = async (dir: string): Promise<void> => {
      const list = await readdir(dir, { withFileTypes: true }).catch(() => [])
      for (const e of list) {
        const p = join(dir, e.name)
        if (e.isDirectory()) {
          await walk(p)
          if (!(await readdir(p).catch(() => ['x'])).length) await rm(p, { recursive: true, force: true }).catch(() => undefined)
        } else if (!known.has(resolve(p).toLowerCase())) {
          const size = (await stat(p).catch(() => null))?.size ?? 0
          await rm(p, { force: true }).then(() => { removedFiles++; removedBytes += size }, () => undefined)
        }
      }
    }
    await walk(this.cloudDir())
    return { droppedRows, removedFiles, removedBytes }
  }

  async stats(): Promise<CacheStats> {
    this.flush()
    const d = getDb()
    const cap = this.deps.cap()
    const { total, pinned } = this.used()
    const byVariant: Record<string, number> = {}
    for (const r of d.prepare('SELECT variant, SUM(bytes) bytes FROM cache_entries GROUP BY variant').all() as { variant: string; bytes: number }[]) byVariant[r.variant] = r.bytes
    const entries = (d.prepare('SELECT COUNT(*) n FROM cache_entries').get() as { n: number }).n
    const thumbsBytes = await dirSize(join(this.deps.root(), 'thumbs'))
    return { capBytes: cap, usedBytes: total, pinnedBytes: pinned, thumbsBytes, sidecarBytes: byVariant.sidecar ?? 0, entries, byVariant, overPinned: pinned > cap }
  }
}

async function dirSize(dir: string): Promise<number> {
  let n = 0
  const list = await readdir(dir, { withFileTypes: true }).catch(() => [])
  for (const e of list) {
    const p = join(dir, e.name)
    n += e.isDirectory() ? await dirSize(p) : (await stat(p).catch(() => null))?.size ?? 0
  }
  return n
}
