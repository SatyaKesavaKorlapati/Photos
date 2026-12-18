import { readFileSync, writeFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'

const tokenPath = join(process.env.APPDATA, 'Photos', 'drive-full-token.json')
const clientPath = join(process.env.APPDATA, 'Photos', 'google-oauth-client.json')
const saved = JSON.parse(readFileSync(tokenPath, 'utf8'))
const cj = JSON.parse(readFileSync(clientPath, 'utf8'))
const c = cj.installed ?? cj.web ?? cj
let access = saved.access_token
let until = saved.expiry ?? 0
async function token() {
  if (access && Date.now() < until - 60000) return access
  const body = new URLSearchParams({ client_id: c.client_id, client_secret: c.client_secret, refresh_token: saved.refresh_token, grant_type: 'refresh_token' })
  const res = await fetch(c.token_uri ?? 'https://oauth2.googleapis.com/token', { method: 'POST', body })
  if (!res.ok) throw new Error('refresh ' + res.status)
  const j = await res.json()
  access = j.access_token
  until = Date.now() + (j.expires_in ?? 3600) * 1000
  saved.access_token = access
  saved.expiry = until
  writeFileSync(tokenPath, JSON.stringify(saved))
  return access
}
async function api(path) {
  const res = await fetch('https://www.googleapis.com/drive/v3/' + path, { headers: { authorization: 'Bearer ' + await token() } })
  if (!res.ok) throw new Error(res.status + ' ' + path.slice(0, 40))
  return res.json()
}
const cache = new Map()
async function folder(id) {
  if (!id) return ''
  if (cache.has(id)) return cache.get(id)
  const f = await api('files/' + encodeURIComponent(id) + '?fields=id,name,parents&supportsAllDrives=true')
  const parent = f.parents?.[0] ? await folder(f.parents[0]) : ''
  const path = parent ? parent + '/' + f.name : f.name
  cache.set(id, path)
  return path
}
const db = new DatabaseSync(join(process.env.APPDATA, 'Photos', 'Library', 'photos.db'), { readOnly: true })
const id = Number(process.argv[2] || 5464)
const asset = db.prepare('SELECT id, name, hidden, deleted_at FROM assets WHERE id = ?').get(id)
console.log('asset ' + asset.id + ' hidden=' + asset.hidden + ' deleted=' + (asset.deleted_at ?? 'no') + ' ' + asset.name)
const sources = db.prepare('SELECT role, cloud_file_id fid, remote_path path FROM cloud_asset_sources WHERE asset_id = ?').all(id)
for (const s of sources) {
  const meta = await api('files/' + encodeURIComponent(s.fid) + '?fields=id,name,parents,trashed&supportsAllDrives=true')
  const parent = meta.parents?.[0] ? await folder(meta.parents[0]) : '(no parent)'
  console.log(s.role + ' db=' + s.path)
  console.log('  drive=' + parent + '/' + meta.name + (meta.trashed ? ' TRASHED' : ''))
}
