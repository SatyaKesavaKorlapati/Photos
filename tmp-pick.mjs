import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
const db = new DatabaseSync(join(process.env.APPDATA, 'Photos', 'Library', 'photos.db'), { readOnly: true })
const rows = db.prepare(`SELECT a.id, a.name, a.taken_at, a.dir, s.cloud_file_id fid, s.remote_path path, s.cloud_connection_id cid
  FROM assets a JOIN cloud_asset_sources s ON s.asset_id = a.id AND s.role = 'primary'
  WHERE a.deleted_at IS NULL AND a.hidden = 0 AND a.name LIKE '20240611%'
  ORDER BY a.taken_at ASC LIMIT 10`).all()
for (const r of rows) console.log(r.id + ' ' + new Date(r.taken_at).toISOString() + ' ' + r.name + ' | ' + r.path + ' | ' + r.fid + ' c' + r.cid)
