import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
const db = new DatabaseSync(join(process.env.APPDATA, 'Photos', 'Library', 'photos.db'), { readOnly: true })
const id = 5464
const a = db.prepare('SELECT hidden, deleted_at FROM assets WHERE id = ?').get(id)
console.log(JSON.stringify(a))
const sources = db.prepare('SELECT remote_path FROM cloud_asset_sources WHERE asset_id = ?').all(id)
for (const s of sources) console.log(s.remote_path)
