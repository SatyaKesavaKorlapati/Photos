import { getDb } from '../db'
import type { SourceRole } from '../util/livePhoto'

export interface SourceRow {
  connectionId: number
  fileId: string
  role: SourceRole
  remoteSize: number
  remoteMd5: string | null
  remotePath: string
  modifiedAt: number | null
  verifiedAt: number | null
  accountEmail: string
  priority: number
  status: string
}

/**
 * Sources of an asset in fetch order: the lowest priority number among active connections first. Callers fall through
 * to the next entry on E_NOT_FOUND / E_QUOTA_EXCEEDED.
 */
export function sourcesFor(assetId: number, roles?: SourceRole[]): SourceRow[] {
  const rows = getDb().prepare(`SELECT s.cloud_connection_id connectionId, s.cloud_file_id fileId, s.role, s.remote_size remoteSize, s.remote_md5 remoteMd5,
      s.remote_path remotePath, s.remote_modified_at modifiedAt, s.verified_at verifiedAt, c.account_email accountEmail, c.priority, c.status
    FROM cloud_asset_sources s JOIN cloud_connections c ON c.id = s.cloud_connection_id
    WHERE s.asset_id = ? ORDER BY CASE c.status WHEN 'active' THEN 0 ELSE 1 END, c.priority, s.id`).all(assetId) as unknown as SourceRow[]
  return roles ? rows.filter((r) => roles.includes(r.role)) : rows
}

/** The source behind a cloud placeholder path, plus alternates holding the same bytes in other accounts. */
export function sourcesForFile(connectionId: number, fileId: string): SourceRow[] {
  const d = getDb()
  const s = d.prepare('SELECT asset_id, role, remote_md5 FROM cloud_asset_sources WHERE cloud_connection_id = ? AND cloud_file_id = ?').get(connectionId, fileId) as
    { asset_id: number; role: SourceRole; remote_md5: string | null } | undefined
  if (!s) return []
  const all = sourcesFor(s.asset_id)
  const exact = all.filter((r) => r.connectionId === connectionId && r.fileId === fileId)
  const twins = all.filter((r) => !(r.connectionId === connectionId && r.fileId === fileId) && (r.role === s.role || (!!s.remote_md5 && r.remoteMd5 === s.remote_md5)))
  return [...exact, ...twins.filter((r) => r.status === 'active')]
}
