import { DatabaseSync } from 'node:sqlite'
import { initSchema, useDb } from '../src/main/db'
import type { ConnectionRow } from '../src/main/cloud/connections'

export function freshDb(): DatabaseSync {
  const d = new DatabaseSync(':memory:')
  initSchema(d, null)
  useDb(d)
  return d
}

export function addLocal(d: DatabaseSync, name: string, size: number, extra: Record<string, unknown> = {}): number {
  const cols = { group_key: `local|${name}|${Math.random()}`, dir: 'C:/Photos', name, kind: 'photo', original_path: `C:/Photos/${name}`, size_original: size, size_total: size, meta_done: 1, thumb_done: 1, ...extra }
  const keys = Object.keys(cols)
  const r = d.prepare(`INSERT INTO assets (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`).run(...(Object.values(cols) as (string | number | null)[]))
  return Number(r.lastInsertRowid)
}

export function addConnection(d: DatabaseSync, id: number, rootId = 'root', email = `a${id}@example.com`): ConnectionRow {
  d.prepare(`INSERT INTO cloud_connections (id, provider, account_email, account_id, root_folder_id, root_folder_path, priority, created_at)
    VALUES (?, 'google-drive', ?, ?, ?, 'My Drive/Photos', ?, 0)`).run(id, email, `acct${id}`, rootId, id * 10)
  return d.prepare('SELECT * FROM cloud_connections WHERE id = ?').get(id) as unknown as ConnectionRow
}

export const row = (d: DatabaseSync, sql: string, ...p: (string | number)[]): Record<string, any> => ({ ...(d.prepare(sql).get(...p) as object) })
export const rows = (d: DatabaseSync, sql: string, ...p: (string | number)[]): Record<string, any>[] => (d.prepare(sql).all(...p) as object[]).map((r) => ({ ...r }))
