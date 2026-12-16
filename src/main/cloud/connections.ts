import { getDb, tx } from '../db'
import { cloudPath } from './paths'
import type { CloudConnection, CloudProviderId, CloudSummary, ConnectionStatus } from '../../shared/cloudContract'

export interface ConnectionRow {
  id: number
  provider: CloudProviderId
  account_email: string
  account_id: string
  display_name: string | null
  root_folder_id: string
  root_folder_path: string
  priority: number
  status: ConnectionStatus
  changes_page_token: string | null
  catalog_enabled: number
  catalog_file_id: string | null
  last_indexed_at: number | null
  last_error: string | null
  created_at: number
}

export function toConnection(r: ConnectionRow): CloudConnection {
  const n = getDb().prepare('SELECT COUNT(DISTINCT asset_id) n FROM cloud_asset_sources WHERE cloud_connection_id = ?').get(r.id) as { n: number }
  const bytes = getDb().prepare(`SELECT COALESCE(SUM(size_total), 0) b FROM assets
    WHERE deleted_at IS NULL AND hidden = 0 AND id IN (SELECT DISTINCT asset_id FROM cloud_asset_sources WHERE cloud_connection_id = ?)`).get(r.id) as { b: number }
  return {
    id: r.id,
    provider: r.provider,
    accountEmail: r.account_email,
    displayName: r.display_name,
    rootFolderId: r.root_folder_id,
    rootFolderPath: r.root_folder_path,
    priority: r.priority,
    status: r.status,
    catalogEnabled: !!r.catalog_enabled,
    lastIndexedAt: r.last_indexed_at,
    lastError: r.last_error,
    assetCount: n.n,
    bytes: bytes.b
  }
}

export function cloudSummary(online: boolean): CloudSummary {
  const d = getDb()
  const connections = (d.prepare('SELECT COUNT(*) n FROM cloud_connections').get() as { n: number }).n
  const by = Object.fromEntries((d.prepare(`SELECT cloud_state s, COUNT(*) n FROM assets WHERE deleted_at IS NULL GROUP BY 1`).all() as { s: string; n: number }[]).map((r) => [r.s, r.n]))
  const off = d.prepare('SELECT COALESCE(SUM(offloaded_bytes), 0) b FROM assets WHERE local_present = 0').get() as { b: number }
  return { connections, cloudOnly: by.cloud_only ?? 0, synced: by.synced ?? 0, missing: by.missing ?? 0, conflicts: by.conflict ?? 0, offloadedBytes: off.b, online }
}

export const connectionRows = (): ConnectionRow[] =>
  getDb().prepare('SELECT * FROM cloud_connections ORDER BY priority, id').all() as unknown as ConnectionRow[]

export const connectionRow = (id: number): ConnectionRow | undefined =>
  getDb().prepare('SELECT * FROM cloud_connections WHERE id = ?').get(id) as unknown as ConnectionRow | undefined

export const hasConnections = (): boolean =>
  !!getDb().prepare('SELECT 1 FROM cloud_connections LIMIT 1').get()

export function insertConnection(c: {
  provider: CloudProviderId
  accountEmail: string
  accountId: string
  displayName: string | null
  rootFolderId: string
  rootFolderPath: string
  catalogEnabled: boolean
}): number {
  const d = getDb()
  const existing = d.prepare('SELECT id FROM cloud_connections WHERE provider = ? AND account_id = ? AND root_folder_id = ?')
    .get(c.provider, c.accountId, c.rootFolderId) as { id: number } | undefined
  if (existing) {
    d.prepare("UPDATE cloud_connections SET status = 'active', last_error = NULL, account_email = ?, display_name = ?, catalog_enabled = ? WHERE id = ?")
      .run(c.accountEmail, c.displayName, c.catalogEnabled ? 1 : 0, existing.id)
    return existing.id
  }
  const max = d.prepare('SELECT COALESCE(MAX(priority), 0) p FROM cloud_connections').get() as { p: number }
  const r = d.prepare(`INSERT INTO cloud_connections (provider, account_email, account_id, display_name, root_folder_id, root_folder_path, priority, catalog_enabled, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(c.provider, c.accountEmail, c.accountId, c.displayName, c.rootFolderId, c.rootFolderPath, max.p + 10, c.catalogEnabled ? 1 : 0, Date.now())
  return Number(r.lastInsertRowid)
}

const PATCHABLE = new Set(['status', 'last_error', 'changes_page_token', 'catalog_enabled', 'catalog_file_id', 'last_indexed_at', 'priority'])

export function patchConnection(id: number, patch: Partial<ConnectionRow>): void {
  const keys = Object.keys(patch).filter((k) => PATCHABLE.has(k))
  if (!keys.length) return
  getDb().prepare(`UPDATE cloud_connections SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`)
    .run(...keys.map((k) => (patch as Record<string, string | number | null>)[k]), id)
}

export function setPriorities(orderedIds: number[]): void {
  tx(() => orderedIds.forEach((id, i) => patchConnection(id, { priority: (i + 1) * 10 })))
}

const cloudPrefix = (id: number): string => `cloud://${id}/%`

/** Clears companion paths that still point at a Drive folder which is gone. */
function clearCloudPaths(id: number, assetId: number): void {
  const like = cloudPrefix(id)
  getDb().prepare(`UPDATE assets SET
      original_path = CASE WHEN original_path LIKE ? THEN '' ELSE original_path END,
      edited_path = CASE WHEN edited_path LIKE ? THEN NULL ELSE edited_path END,
      live_path = CASE WHEN live_path LIKE ? THEN NULL ELSE live_path END,
      live_edited_path = CASE WHEN live_edited_path LIKE ? THEN NULL ELSE live_edited_path END,
      aae_path = CASE WHEN aae_path LIKE ? THEN NULL ELSE aae_path END
    WHERE id = ?`).run(like, like, like, like, like, assetId)
}

/**
 * Drops a connection and every photo that existed only because of that folder.
 * A file that also lives in another folder is given its own row first, so it stays with that folder
 * and the removed folder's photos do not keep showing up inside it.
 */
export function deleteConnection(id: number): number[] {
  return tx(() => {
    const d = getDb()
    rehomeSources(d.prepare(`SELECT s.asset_id, s.cloud_connection_id AS cid, s.cloud_file_id AS fid, s.remote_path, s.remote_size,
        s.role, c.root_folder_path
      FROM cloud_asset_sources s
      JOIN assets a ON a.id = s.asset_id
      JOIN cloud_connections c ON c.id = s.cloud_connection_id
      WHERE s.cloud_connection_id != ? AND a.group_key LIKE ?`).all(id, `cloud:${id}:%`) as unknown as SourceMove[])
    const affected = new Set<number>([
      ...(d.prepare('SELECT DISTINCT asset_id FROM cloud_asset_sources WHERE cloud_connection_id = ?').all(id) as { asset_id: number }[]).map((r) => r.asset_id),
      ...(d.prepare('SELECT id FROM assets WHERE group_key LIKE ?').all(`cloud:${id}:%`) as { id: number }[]).map((r) => r.id)
    ])
    d.prepare('DELETE FROM cloud_operations WHERE cloud_connection_id = ?').run(id)
    d.prepare('DELETE FROM cloud_asset_sources WHERE cloud_connection_id = ?').run(id)
    d.prepare('DELETE FROM cloud_connections WHERE id = ?').run(id)
    const removed: number[] = []
    for (const assetId of affected) {
      const a = d.prepare('SELECT local_present, group_key, original_path FROM assets WHERE id = ?').get(assetId) as
        { local_present: number; group_key: string; original_path: string } | undefined
      if (!a) continue
      const bornHere = a.group_key.startsWith(`cloud:${id}:`)
      const other = d.prepare(`SELECT cloud_connection_id AS cid, cloud_file_id AS fid FROM cloud_asset_sources
        WHERE asset_id = ? AND role = 'primary' LIMIT 1`).get(assetId) as { cid: number; fid: string } | undefined
      if (bornHere || (!other && !a.local_present)) {
        removed.push(assetId)
        continue
      }
      clearCloudPaths(id, assetId)
      if (!other) {
        d.prepare("UPDATE assets SET cloud_state = 'local_only', cloud_verified_at = NULL WHERE id = ?").run(assetId)
      } else if (a.original_path.startsWith(`cloud://${id}/`) || a.original_path === '') {
        d.prepare('UPDATE assets SET original_path = ?, group_key = ? WHERE id = ?')
          .run(cloudPath(other.cid, other.fid), `cloud:${other.cid}:${other.fid}`, assetId)
      }
    }
    if (removed.length) {
      const marks = removed.map(() => '?').join(',')
      d.prepare(`DELETE FROM album_assets WHERE asset_id IN (${marks})`).run(...removed)
      d.prepare(`DELETE FROM assets WHERE id IN (${marks})`).run(...removed)
    }
    return removed
  })
}

interface SourceMove {
  asset_id: number
  cid: number
  fid: string
  remote_path: string
  remote_size: number
  role: string
  root_folder_path: string
}

/** Gives each file its own photo row so it no longer appears inside a different Drive folder. */
function rehomeSources(rows: SourceMove[]): number {
  if (!rows.length) return 0
  const d = getDb()
  const del = d.prepare('DELETE FROM cloud_asset_sources WHERE asset_id = ? AND cloud_connection_id = ? AND cloud_file_id = ?')
  const ins = d.prepare(`INSERT INTO assets (group_key, dir, name, kind, original_path, sidecars, size_original, size_total,
      taken_at, mtime, imported_at, subtypes, quality, tech, meta_done, thumb_done, local_present, cloud_state)
    VALUES (?, ?, ?, ?, ?, '[]', ?, ?, 0, 0, ?, '', '[]', '{}', 1, 0, 0, 'cloud_only')`)
  const link = d.prepare('UPDATE cloud_asset_sources SET asset_id = ? WHERE asset_id = ? AND cloud_connection_id = ? AND cloud_file_id = ?')
  let n = 0
  for (const r of rows) {
    if (r.role !== 'primary') {
      del.run(r.asset_id, r.cid, r.fid)
      continue
    }
    const name = r.remote_path.split('/').pop() || 'photo'
    const kind = /\.(mov|mp4|m4v|avi|mkv)$/i.test(name) ? 'video' : 'photo'
    const relDir = r.remote_path.includes('/') ? r.remote_path.slice(0, r.remote_path.lastIndexOf('/')) : ''
    const dir = ['Google Drive', r.root_folder_path.replace(/^\/+|\/+$/g, ''), relDir].filter(Boolean).join('/')
    const key = `cloud:${r.cid}:${r.fid}`
    const existing = d.prepare('SELECT id FROM assets WHERE group_key = ?').get(key) as { id: number } | undefined
    if (existing && d.prepare('SELECT 1 FROM cloud_asset_sources WHERE asset_id = ? AND cloud_file_id = ?').get(existing.id, r.fid)) {
      del.run(r.asset_id, r.cid, r.fid)
      continue
    }
    const id = existing?.id ?? Number(ins.run(key, dir, name, kind, cloudPath(r.cid, r.fid), r.remote_size, r.remote_size, Date.now()).lastInsertRowid)
    link.run(id, r.asset_id, r.cid, r.fid)
    n++
  }
  return n
}

/**
 * A file from one Drive folder must not stay attached to a photo that belongs to another folder
 * unless the checksum says they are the same bytes. Detached files become their own library row.
 */
export function detachMisfiledSources(): number {
  const d = getDb()
  const rows = d.prepare(`SELECT s.asset_id, s.cloud_connection_id AS cid, s.cloud_file_id AS fid, s.remote_path, s.remote_size,
      s.role, c.root_folder_path
    FROM cloud_asset_sources s
    JOIN assets a ON a.id = s.asset_id
    JOIN cloud_connections c ON c.id = s.cloud_connection_id
    WHERE a.group_key LIKE 'cloud:%'
      AND a.group_key NOT LIKE 'cloud:' || s.cloud_connection_id || ':%'
      AND (s.remote_md5 IS NULL OR a.local_md5 IS NULL OR a.local_md5 = '' OR s.remote_md5 != a.local_md5)`).all() as unknown as SourceMove[]
  if (!rows.length) return 0
  return tx(() => rehomeSources(rows))
}
