import { getDb, tx } from '../db'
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

/**
 * Drops a connection and its source rows. Cloud-only assets left without any source leave the library (they have no
 * local file); synced assets fall back to local-only. Returns the ids of removed assets.
 */
export function deleteConnection(id: number): number[] {
  return tx(() => {
    const d = getDb()
    const affected = (d.prepare('SELECT DISTINCT asset_id FROM cloud_asset_sources WHERE cloud_connection_id = ?').all(id) as { asset_id: number }[]).map((r) => r.asset_id)
    d.prepare('DELETE FROM cloud_operations WHERE cloud_connection_id = ?').run(id)
    d.prepare('DELETE FROM cloud_connections WHERE id = ?').run(id)
    const orphaned: number[] = []
    for (const assetId of affected) {
      if (d.prepare('SELECT 1 FROM cloud_asset_sources WHERE asset_id = ?').get(assetId)) continue
      const a = d.prepare('SELECT local_present FROM assets WHERE id = ?').get(assetId) as { local_present: number } | undefined
      if (!a) continue
      if (a.local_present) d.prepare("UPDATE assets SET cloud_state = 'local_only', cloud_verified_at = NULL WHERE id = ?").run(assetId)
      else orphaned.push(assetId)
    }
    if (orphaned.length) d.prepare(`DELETE FROM assets WHERE id IN (${orphaned.map(() => '?').join(',')})`).run(...orphaned)
    return orphaned
  })
}
