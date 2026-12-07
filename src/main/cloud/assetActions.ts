import { existsSync } from 'node:fs'
import { rm, stat } from 'node:fs/promises'
import { getDb } from '../db'
import { md5File } from '../util/checksum'
import { cloudPath, isCloudPath } from './paths'
import { sourcesFor } from './sources'
import type { CacheManager } from '../services/cacheManager'
import type { OperationHandler, OperationQueue } from '../services/operationQueue'
import type { MaterializeOptions } from '../services/downloader'
import type { AssetCloudStatus, CloudEvent, CloudState, OperationKind } from '../../shared/cloudContract'

export interface AssetActionDeps {
  queue(): OperationQueue
  cache(): CacheManager
  materialize(path: string, assetId: number, opts?: MaterializeOptions): Promise<string>
  emit(ev: CloudEvent): void
}

const inList = (ids: number[]): string => ids.map(() => '?').join(',') || 'NULL'

interface FileRow {
  original_path: string
  edited_path: string | null
  live_path: string | null
  live_edited_path: string | null
  aae_path: string | null
  sidecars: string | null
}

/** Every file of an asset that currently lives only in the cloud. */
function cloudFiles(assetId: number): string[] {
  const r = getDb().prepare('SELECT original_path, edited_path, live_path, live_edited_path, aae_path, sidecars FROM assets WHERE id = ?').get(assetId) as FileRow | undefined
  if (!r) return []
  return [r.original_path, r.edited_path, r.live_path, r.live_edited_path, r.aae_path, ...(JSON.parse(r.sidecars || '[]') as string[])]
    .filter((p): p is string => isCloudPath(p))
}

export function assetHandlers(deps: AssetActionDeps): Partial<Record<OperationKind, OperationHandler>> {
  return {
    KEEP_OFFLINE: async (op, ctx) => {
      if (!op.asset_id) return
      for (const p of cloudFiles(op.asset_id)) await deps.materialize(p, op.asset_id, { signal: ctx.signal, operationId: op.id, onProgress: ctx.progress })
      getDb().prepare('UPDATE assets SET keep_offline = 1 WHERE id = ?').run(op.asset_id)
      deps.cache().pin([op.asset_id], true)
      deps.emit({ type: 'asset-state-changed', assetIds: [op.asset_id] })
    },
    VERIFY: async (op, ctx) => {
      if (!op.asset_id) return
      const d = getDb()
      const a = d.prepare('SELECT original_path, local_present, cloud_state, cloud_rejected_md5 FROM assets WHERE id = ?').get(op.asset_id) as
        { original_path: string; local_present: number; cloud_state: CloudState; cloud_rejected_md5: string | null } | undefined
      if (!a || !a.local_present || isCloudPath(a.original_path) || !existsSync(a.original_path)) return
      const md5 = await md5File(a.original_path, ctx.signal)
      const remote = sourcesFor(op.asset_id, ['primary']).map((s) => s.remoteMd5).filter((m): m is string => !!m)
      const state: CloudState = !remote.length ? a.cloud_state
        : remote.includes(md5) ? 'synced'
        : remote.every((m) => m === a.cloud_rejected_md5) ? 'local_only'
        : 'conflict'
      d.prepare('UPDATE assets SET local_md5 = ?, cloud_state = ?, cloud_verified_at = CASE WHEN ? THEN ? ELSE cloud_verified_at END WHERE id = ?')
        .run(md5, state, state === 'synced' ? 1 : 0, Date.now(), op.asset_id)
      deps.emit({ type: 'asset-state-changed', assetIds: [op.asset_id] })
    }
  }
}

/**
 * Keep Offline: cloud-only items are downloaded in full (with their Live Photo movie and sidecars) and pinned, so they
 * survive cache eviction. Items that are still local are just marked so Free Up Space leaves them alone.
 */
export function keepOffline(deps: AssetActionDeps, assetIds: number[], enabled: boolean): { queued: number } {
  const d = getDb()
  if (!assetIds.length) return { queued: 0 }
  if (!enabled) {
    d.prepare(`UPDATE assets SET keep_offline = 0 WHERE id IN (${inList(assetIds)})`).run(...assetIds)
    const pending = d.prepare(`SELECT id FROM cloud_operations WHERE operation = 'KEEP_OFFLINE' AND status IN ('pending', 'in_flight') AND asset_id IN (${inList(assetIds)})`)
      .all(...assetIds) as { id: number }[]
    for (const p of pending) deps.queue().cancel(p.id)
    deps.cache().pin(assetIds, false)
    deps.emit({ type: 'asset-state-changed', assetIds })
    return { queued: 0 }
  }
  const rows = d.prepare(`SELECT id, local_present FROM assets WHERE id IN (${inList(assetIds)})`).all(...assetIds) as { id: number; local_present: number }[]
  const local = rows.filter((r) => r.local_present).map((r) => r.id)
  if (local.length) d.prepare(`UPDATE assets SET keep_offline = 1 WHERE id IN (${inList(local)})`).run(...local)
  const remote = rows.filter((r) => !r.local_present)
  for (const r of remote) deps.queue().enqueue('KEEP_OFFLINE', { assetId: r.id, priority: 10 })
  if (local.length) deps.emit({ type: 'asset-state-changed', assetIds: local })
  return { queued: remote.length }
}

/** Remove Download: drops cached originals of cloud-only items now (pinned ones are released first). */
export async function removeDownloads(deps: AssetActionDeps, assetIds: number[]): Promise<number> {
  const d = getDb()
  const ids = (d.prepare(`SELECT id FROM assets WHERE id IN (${inList(assetIds)}) AND local_present = 0`).all(...assetIds) as { id: number }[]).map((r) => r.id)
  if (!ids.length) return 0
  d.prepare(`UPDATE assets SET keep_offline = 0 WHERE id IN (${inList(ids)})`).run(...ids)
  const freed = await deps.cache().drop(ids)
  deps.emit({ type: 'asset-state-changed', assetIds: ids })
  return freed
}

/**
 * Settles a conflict (same file, different bytes). Keep Local stops warning about this Drive version. Keep Cloud shows
 * the Drive version instead; the local file is left on disk untouched, because originals are only removed by Free Up Space.
 */
export async function resolveConflict(deps: AssetActionDeps & ConflictDeps, assetId: number, keep: 'local' | 'cloud'): Promise<void> {
  const d = getDb()
  const a = d.prepare('SELECT cloud_state FROM assets WHERE id = ?').get(assetId) as { cloud_state: CloudState } | undefined
  if (!a || a.cloud_state !== 'conflict') return
  const sources = sourcesFor(assetId).filter((s) => s.status === 'active')
  const primary = sources.find((s) => s.role === 'primary')
  if (!primary) return
  if (keep === 'local') {
    d.prepare("UPDATE assets SET cloud_state = 'local_only', cloud_rejected_md5 = ? WHERE id = ?").run(primary.remoteMd5, assetId)
  } else {
    const inConn = (role: string) => sources.find((s) => s.role === role && s.connectionId === primary.connectionId)
    const path = (role: string) => {
      const s = inConn(role)
      return s ? cloudPath(s.connectionId, s.fileId) : null
    }
    d.prepare(`UPDATE assets SET original_path = ?, edited_path = ?, live_path = ?, live_edited_path = ?, aae_path = ?, local_present = 0,
        cloud_state = 'cloud_only', local_md5 = NULL, cloud_rejected_md5 = NULL, thumb_cached = 0, thumb_done = 0 WHERE id = ?`)
      .run(cloudPath(primary.connectionId, primary.fileId), path('edited'), path('live_video'), path('live_edited'), path('sidecar_aae'), assetId)
    await rm(deps.thumbPath(assetId), { force: true }).catch(() => undefined)
    await deps.invalidate(assetId)
  }
  deps.emit({ type: 'asset-state-changed', assetIds: [assetId] })
}

export interface ConflictDeps {
  thumbPath(assetId: number): string
  invalidate(assetId: number): Promise<void>
}

export function verifyAssets(deps: AssetActionDeps, assetIds: number[]): { queued: number } {
  const ids = (getDb().prepare(`SELECT a.id FROM assets a WHERE a.id IN (${inList(assetIds)}) AND a.local_present = 1
    AND EXISTS (SELECT 1 FROM cloud_asset_sources s WHERE s.asset_id = a.id)`).all(...assetIds) as { id: number }[]).map((r) => r.id)
  for (const id of ids) deps.queue().enqueue('VERIFY', { assetId: id, priority: 40 })
  return { queued: ids.length }
}

export async function assetStatus(assetIds: number[], downloading: (id: number) => boolean): Promise<Record<number, AssetCloudStatus>> {
  const d = getDb()
  const out: Record<number, AssetCloudStatus> = {}
  const rows = d.prepare(`SELECT id, original_path, cloud_state, local_present, keep_offline, cloud_verified_at, size_total, size_original, offloaded_bytes
    FROM assets WHERE id IN (${inList(assetIds)})`).all(...assetIds) as {
      id: number; original_path: string; cloud_state: CloudState; local_present: number; keep_offline: number; cloud_verified_at: number | null
      size_total: number | null; size_original: number | null; offloaded_bytes: number | null
    }[]
  for (const r of rows) {
    const st = r.local_present && !isCloudPath(r.original_path) ? await stat(r.original_path).catch(() => null) : null
    out[r.id] = {
      id: r.id,
      state: r.cloud_state,
      localPresent: !!r.local_present,
      keepOffline: !!r.keep_offline,
      downloading: downloading(r.id),
      verifiedAt: r.cloud_verified_at,
      sources: sourcesFor(r.id).map((s) => ({
        connectionId: s.connectionId, accountEmail: s.accountEmail, remotePath: s.remotePath, remoteSize: s.remoteSize, role: s.role,
        hasChecksum: !!s.remoteMd5, modifiedAt: s.modifiedAt, priority: s.priority
      })),
      localSize: st?.size ?? 0,
      localModifiedAt: st ? Math.round(st.mtimeMs) : null,
      offloadedBytes: r.offloaded_bytes
    }
  }
  return out
}
