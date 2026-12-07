import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { readFile, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { gunzipSync, gzipSync } from 'node:zlib'
import { DatabaseSync } from 'node:sqlite'
import { CloudError } from '../cloud/errors'
import { cloudPath, isCloudPath } from '../cloud/paths'
import type { CloudProvider, RemoteFile } from '../cloud/provider'
import type { ConnectionRow } from '../cloud/connections'
import { getDb, tx } from '../db'
import { md5Buffer } from '../util/checksum'
import type { CloudEvent } from '../../shared/cloudContract'

export const CATALOG_DIR = '.photosapp'
const SCHEMA_VERSION = 1
const PACK_MAGIC = Buffer.from('PAPK1\n')

/**
 * Thumbnails and sidecars travel in packs (256 thumbnail shards, 16 sidecar shards) rather than one Drive file each:
 * a 5,000-photo library is ~270 requests to restore instead of ~10,000, which fits the daily request budget.
 */
export function writePack(entries: Map<string, Buffer>): Buffer {
  const index: Record<string, [number, number]> = {}
  let offset = 0
  const keys = [...entries.keys()].sort()
  for (const k of keys) {
    const n = entries.get(k)!.length
    index[k] = [offset, n]
    offset += n
  }
  const head = Buffer.from(JSON.stringify(index))
  const len = Buffer.alloc(4)
  len.writeUInt32BE(head.length)
  return Buffer.concat([PACK_MAGIC, len, head, ...keys.map((k) => entries.get(k)!)])
}

export function readPack(buf: Buffer): Map<string, Buffer> {
  if (!buf.subarray(0, PACK_MAGIC.length).equals(PACK_MAGIC)) throw new CloudError('E_CHECKSUM_MISMATCH', 'Not a catalog pack')
  const n = buf.readUInt32BE(PACK_MAGIC.length)
  const start = PACK_MAGIC.length + 4
  const index = JSON.parse(buf.subarray(start, start + n).toString('utf8')) as Record<string, [number, number]>
  const base = start + n
  const out = new Map<string, Buffer>()
  for (const [k, [o, l]] of Object.entries(index)) out.set(k, buf.subarray(base + o, base + o + l))
  return out
}

export const thumbShard = (fileId: string): string => createHash('md5').update(fileId).digest('hex').slice(0, 2)
export const sidecarShard = (fileId: string): string => createHash('md5').update(fileId).digest('hex').slice(0, 1)

export interface PackInfo {
  fp: string
  count: number
}

export interface Manifest {
  schemaVersion: number
  machineId: string
  writtenAt: number
  assetCount: number
  libraryDbMd5: string
  libraryDbBytes: number
  thumbs: Record<string, PackInfo>
  sidecars: Record<string, PackInfo>
}

// ---- the portable database ----

const CATALOG_SCHEMA = `
CREATE TABLE assets (
  file_id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL, dir_rel TEXT NOT NULL, remote_path TEXT NOT NULL, size INTEGER NOT NULL, md5 TEXT,
  taken_at INTEGER, tz TEXT, mtime INTEGER, imported_at INTEGER, width INTEGER, height INTEGER, duration REAL,
  make TEXT, model TEXT, lens TEXT, software TEXT, iso INTEGER, fnumber REAL, exposure REAL, focal REAL, focal35 REAL, ev REAL, flash INTEGER,
  lat REAL, lon REAL, alt REAL, subtypes TEXT, live_style TEXT, content_id TEXT, edits TEXT,
  favorite INTEGER NOT NULL DEFAULT 0, hidden INTEGER NOT NULL DEFAULT 0, rotation INTEGER NOT NULL DEFAULT 0,
  title TEXT, caption TEXT, keywords TEXT, ai_caption TEXT, ai_tags TEXT,
  user_edits TEXT, user_edit_at INTEGER, keep_offline INTEGER NOT NULL DEFAULT 0,
  companions TEXT NOT NULL DEFAULT '[]'
);
CREATE TABLE albums (key TEXT PRIMARY KEY, name TEXT NOT NULL, parent_key TEXT, is_folder INTEGER NOT NULL, created_at INTEGER NOT NULL, sort INTEGER NOT NULL);
CREATE TABLE album_assets (album_key TEXT NOT NULL, file_id TEXT NOT NULL, added_at INTEGER NOT NULL, PRIMARY KEY (album_key, file_id));
`

const META_COLS = ['taken_at', 'tz', 'mtime', 'imported_at', 'width', 'height', 'duration', 'make', 'model', 'lens', 'software', 'iso', 'fnumber', 'exposure',
  'focal', 'focal35', 'ev', 'flash', 'lat', 'lon', 'alt', 'subtypes', 'live_style', 'content_id', 'edits'] as const
const USER_COLS = ['favorite', 'hidden', 'rotation', 'title', 'caption', 'keywords', 'ai_caption', 'ai_tags', 'user_edits', 'user_edit_at', 'keep_offline'] as const

interface Companion {
  role: string
  fileId: string
  remotePath: string
  size: number
  md5: string | null
}

type CatalogAsset = Record<(typeof META_COLS)[number] | (typeof USER_COLS)[number], unknown> & {
  file_id: string; name: string; kind: string; dir_rel: string; remote_path: string; size: number; md5: string | null; companions: string
}

const albumKey = (name: string, createdAt: number): string => `${name}|${createdAt}`
const relDir = (remotePath: string): string => remotePath.split('/').slice(0, -1).join('/')

/** Writes this library's portable view for one connection: assets are keyed by their Drive file id in that account. */
export function buildCatalogDb(conn: ConnectionRow, path: string): number {
  const d = getDb()
  const out = new DatabaseSync(path)
  try {
    out.exec(CATALOG_SCHEMA)
    const rows = d.prepare(`SELECT a.*, s.cloud_file_id file_id, s.remote_path, s.remote_size size, s.remote_md5 md5 FROM assets a
      JOIN cloud_asset_sources s ON s.asset_id = a.id AND s.cloud_connection_id = ? AND s.role = 'primary'
      WHERE a.deleted_at IS NULL`).all(conn.id) as Record<string, unknown>[]
    const comp = d.prepare("SELECT role, cloud_file_id fileId, remote_path remotePath, remote_size size, remote_md5 md5 FROM cloud_asset_sources WHERE asset_id = ? AND cloud_connection_id = ? AND role <> 'primary'")
    const cols = ['file_id', 'name', 'kind', 'dir_rel', 'remote_path', 'size', 'md5', ...META_COLS, ...USER_COLS, 'companions']
    const ins = out.prepare(`INSERT OR IGNORE INTO assets (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`)
    out.exec('BEGIN')
    for (const r of rows) {
      const companions = comp.all(r.id as number, conn.id) as unknown as Companion[]
      const v: Record<string, unknown> = { ...r, dir_rel: relDir(r.remote_path as string), companions: JSON.stringify(companions) }
      ins.run(...(cols.map((c) => (v[c] ?? null) as string | number | null)))
    }
    const albums = d.prepare('SELECT id, name, parent_id, is_folder, created_at, sort FROM albums').all() as { id: number; name: string; parent_id: number | null; is_folder: number; created_at: number; sort: number }[]
    const keyOf = new Map(albums.map((a) => [a.id, albumKey(a.name, a.created_at)]))
    const insAlbum = out.prepare('INSERT OR IGNORE INTO albums (key, name, parent_key, is_folder, created_at, sort) VALUES (?, ?, ?, ?, ?, ?)')
    for (const a of albums) insAlbum.run(keyOf.get(a.id)!, a.name, a.parent_id ? keyOf.get(a.parent_id) ?? null : null, a.is_folder, a.created_at, a.sort)
    const members = d.prepare(`SELECT aa.album_id, s.cloud_file_id file_id, aa.added_at FROM album_assets aa
      JOIN cloud_asset_sources s ON s.asset_id = aa.asset_id AND s.cloud_connection_id = ? AND s.role = 'primary'`).all(conn.id) as { album_id: number; file_id: string; added_at: number }[]
    const insMember = out.prepare('INSERT OR IGNORE INTO album_assets (album_key, file_id, added_at) VALUES (?, ?, ?)')
    for (const m of members) if (keyOf.has(m.album_id)) insMember.run(keyOf.get(m.album_id)!, m.file_id, m.added_at)
    out.exec('COMMIT')
    return rows.length
  } finally {
    out.close()
  }
}

export interface ApplyDeps {
  thumbPath(assetId: number): string
  /** Where a sidecar for this Drive file goes so the downloader finds it as already cached. */
  sidecarPath(fileId: string, name: string): string
  onSidecar?(assetId: number, path: string, bytes: number): void
  onKeepOffline?(assetIds: number[]): void
}

export interface ApplyResult {
  added: number
  merged: number
  albumsAdded: number
  membershipsAdded: number
  thumbs: number
  sidecars: number
  assetIds: number[]
}

/**
 * Merges a pulled catalog into this library. Booleans are OR-ed, empty text is filled, the later edit wins, albums are
 * a union by name + creation time. Deletions are never replicated.
 */
export async function applyCatalog(conn: ConnectionRow, catalogPath: string, thumbs: Map<string, Buffer>, sidecars: Map<string, Buffer>, deps: ApplyDeps): Promise<ApplyResult> {
  const d = getDb()
  const src = new DatabaseSync(catalogPath, { readOnly: true })
  const res: ApplyResult = { added: 0, merged: 0, albumsAdded: 0, membershipsAdded: 0, thumbs: 0, sidecars: 0, assetIds: [] }
  const thumbWrites: { id: number; data: Buffer }[] = []
  const sidecarWrites: { id: number; fileId: string; name: string; data: Buffer }[] = []
  const keep: number[] = []
  try {
    const remote = src.prepare('SELECT * FROM assets').all() as unknown as CatalogAsset[]
    const bySource = d.prepare('SELECT asset_id FROM cloud_asset_sources WHERE cloud_connection_id = ? AND cloud_file_id = ?')
    const byMd5 = d.prepare('SELECT asset_id FROM cloud_asset_sources WHERE remote_md5 = ? UNION SELECT id FROM assets WHERE local_md5 = ? LIMIT 1')
    const byNameSize = d.prepare('SELECT id FROM assets WHERE name = ? AND size_original = ? LIMIT 1')
    const insSource = d.prepare(`INSERT OR IGNORE INTO cloud_asset_sources (asset_id, cloud_connection_id, cloud_file_id, remote_path, remote_size, remote_md5, role)
      VALUES (?, ?, ?, ?, ?, ?, ?)`)
    const root = conn.root_folder_path.replace(/^My Drive\/?/, '')
    tx(() => {
      for (const r of remote) {
        const companions = JSON.parse(r.companions || '[]') as Companion[]
        let id = (bySource.get(conn.id, r.file_id) as { asset_id: number } | undefined)?.asset_id
        if (id === undefined && r.md5) id = (byMd5.get(r.md5, r.md5) as { asset_id: number } | undefined)?.asset_id
        if (id === undefined) id = (byNameSize.get(r.name, r.size) as { id: number } | undefined)?.id
        if (id === undefined) {
          id = insertFromCatalog(conn, r, companions, root)
          res.added++
        } else {
          mergeInto(id, r)
          res.merged++
        }
        insSource.run(id, conn.id, r.file_id, r.remote_path, r.size, r.md5, 'primary')
        for (const c of companions) insSource.run(id, conn.id, c.fileId, c.remotePath, c.size, c.md5, c.role)
        res.assetIds.push(id)
        if (r.keep_offline) keep.push(id)
        const t = thumbs.get(r.file_id)
        if (t && !existsSync(deps.thumbPath(id))) thumbWrites.push({ id, data: t })
        for (const c of companions) {
          const s = c.role === 'sidecar_aae' || c.role === 'sidecar' ? sidecars.get(c.fileId) : undefined
          if (s) sidecarWrites.push({ id, fileId: c.fileId, name: c.remotePath.split('/').pop() || c.fileId, data: s })
        }
      }
      const albums = src.prepare('SELECT * FROM albums ORDER BY is_folder DESC').all() as { key: string; name: string; parent_key: string | null; is_folder: number; created_at: number; sort: number }[]
      const localAlbum = d.prepare('SELECT id FROM albums WHERE name = ? AND created_at = ?')
      const ids = new Map<string, number>()
      for (const a of albums) {
        let aid = (localAlbum.get(a.name, a.created_at) as { id: number } | undefined)?.id
        if (aid === undefined) {
          aid = Number(d.prepare('INSERT INTO albums (name, parent_id, is_folder, created_at, sort) VALUES (?, NULL, ?, ?, ?)').run(a.name, a.is_folder, a.created_at, a.sort).lastInsertRowid)
          res.albumsAdded++
        }
        ids.set(a.key, aid)
      }
      for (const a of albums) {
        if (a.parent_key && ids.has(a.parent_key)) d.prepare('UPDATE albums SET parent_id = ? WHERE id = ? AND parent_id IS NULL').run(ids.get(a.parent_key)!, ids.get(a.key)!)
      }
      const member = d.prepare('INSERT OR IGNORE INTO album_assets (album_id, asset_id, added_at) VALUES (?, ?, ?)')
      for (const m of src.prepare('SELECT album_key, file_id, added_at FROM album_assets').all() as { album_key: string; file_id: string; added_at: number }[]) {
        const aid = ids.get(m.album_key)
        const asset = (bySource.get(conn.id, m.file_id) as { asset_id: number } | undefined)?.asset_id
        if (aid !== undefined && asset !== undefined) res.membershipsAdded += Number(member.run(aid, asset, m.added_at).changes)
      }
    })
  } finally {
    src.close()
  }
  for (const t of thumbWrites) {
    const p = deps.thumbPath(t.id)
    mkdirSync(dirname(p), { recursive: true })
    await writeFile(p, t.data)
    d.prepare('UPDATE assets SET thumb_cached = 1, thumb_done = 1 WHERE id = ?').run(t.id)
    res.thumbs++
  }
  for (const s of sidecarWrites) {
    const p = deps.sidecarPath(s.fileId, s.name)
    if (existsSync(p)) continue
    mkdirSync(dirname(p), { recursive: true })
    await writeFile(p, s.data)
    deps.onSidecar?.(s.id, p, s.data.length)
    res.sidecars++
  }
  const offline = keep.filter((id) => !(d.prepare('SELECT local_present FROM assets WHERE id = ?').get(id) as { local_present: number }).local_present)
  if (offline.length) deps.onKeepOffline?.(offline)
  return res
}

function insertFromCatalog(conn: ConnectionRow, r: CatalogAsset, companions: Companion[], root: string): number {
  const role = (k: string) => companions.find((c) => c.role === k)
  const path = (c?: Companion) => (c ? cloudPath(conn.id, c.fileId) : null)
  const sidecars = companions.filter((c) => c.role === 'sidecar').map((c) => cloudPath(conn.id, c.fileId))
  const cols: Record<string, unknown> = {
    group_key: `cloud:${conn.id}:${r.file_id}`,
    dir: ['Google Drive', root, r.dir_rel].filter(Boolean).join('/'),
    name: r.name,
    kind: r.kind,
    original_path: cloudPath(conn.id, r.file_id),
    edited_path: path(role('edited')),
    live_path: path(role('live_video')),
    live_edited_path: path(role('live_edited')),
    aae_path: path(role('sidecar_aae')),
    sidecars: JSON.stringify(sidecars),
    size_original: r.size,
    size_total: r.size + companions.reduce((n, c) => n + c.size, 0),
    meta_done: 1,
    thumb_done: 0,
    local_present: 0,
    cloud_state: 'cloud_only'
  }
  for (const c of [...META_COLS, ...USER_COLS]) cols[c] = r[c] ?? null
  for (const c of ['favorite', 'hidden', 'rotation', 'keep_offline', 'taken_at', 'mtime', 'imported_at']) cols[c] ??= 0
  cols.subtypes ??= ''
  const keys = Object.keys(cols)
  return Number(getDb().prepare(`INSERT INTO assets (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`).run(...(Object.values(cols) as (string | number | null)[])).lastInsertRowid)
}

function mergeInto(id: number, r: CatalogAsset): void {
  const d = getDb()
  d.prepare(`UPDATE assets SET favorite = MAX(favorite, ?), hidden = MAX(hidden, ?), keep_offline = MAX(keep_offline, ?),
      title = COALESCE(title, ?), caption = COALESCE(caption, ?), keywords = COALESCE(keywords, ?), ai_caption = COALESCE(ai_caption, ?), ai_tags = COALESCE(ai_tags, ?),
      rotation = CASE WHEN rotation = 0 THEN ? ELSE rotation END
    WHERE id = ?`)
    .run(r.favorite ? 1 : 0, r.hidden ? 1 : 0, r.keep_offline ? 1 : 0, r.title as string | null, r.caption as string | null, r.keywords as string | null,
      r.ai_caption as string | null, r.ai_tags as string | null, (r.rotation as number) ?? 0, id)
  // The later edit wins. Its rendered output is machine-local, so it is dropped and rebuilt from the recipe.
  if (r.user_edits && Number(r.user_edit_at ?? 0) > 0) {
    d.prepare(`UPDATE assets SET user_edits = ?, user_edit_at = ?, user_render = NULL, user_live_render = NULL
      WHERE id = ? AND COALESCE(user_edit_at, 0) < ?`).run(r.user_edits as string, r.user_edit_at as number, id, r.user_edit_at as number)
  }
}

// ---- sync against Drive ----

export interface CatalogDeps extends ApplyDeps {
  machineId: string
  seen(connectionId: number): number
  setSeen(connectionId: number, writtenAt: number): void
  emit(ev: CloudEvent): void
  now?: () => number
}

export interface SyncResult {
  found: boolean
  pulled: ApplyResult | null
  pushed: boolean
  writtenAt: number | null
}

async function childMap(p: CloudProvider, folderId: string): Promise<Map<string, RemoteFile>> {
  const m = new Map<string, RemoteFile>()
  for (const f of await p.listChildren(folderId)) if (!f.trashed) m.set(f.name, f)
  return m
}

async function put(p: CloudProvider, folderId: string, children: Map<string, RemoteFile>, name: string, data: Buffer, mime: string): Promise<void> {
  const existing = children.get(name)
  const f = existing ? await p.updateFile(existing.fileId, data, mime) : await p.uploadFile(data, folderId, name, mime)
  children.set(name, f)
}

/**
 * One catalog round: pull and merge when another machine wrote since we last looked (or on first contact), then push
 * when this connection writes a catalog. The manifest is replaced last, so readers never see a half-written catalog.
 */
export async function syncCatalog(conn: ConnectionRow, p: CloudProvider, direction: 'push' | 'pull' | 'auto' | 'check', deps: CatalogDeps): Promise<SyncResult> {
  const now = deps.now ?? Date.now
  const emit = (phase: Extract<CloudEvent, { type: 'catalog-sync' }>['phase'], extra: { detail?: string; bytes?: number; totalBytes?: number } = {}) =>
    deps.emit({ type: 'catalog-sync', connectionId: conn.id, phase, ...extra })
  const res: SyncResult = { found: false, pulled: null, pushed: false, writtenAt: null }
  const writer = (direction === 'push' || direction === 'auto') && !!conn.catalog_enabled
  let folder = (await p.findChild(conn.root_folder_id, CATALOG_DIR))?.fileId
  if (!folder) {
    if (!writer) return res
    folder = await p.ensureFolder(conn.root_folder_id, CATALOG_DIR)
  }
  emit('start')
  const children = await childMap(p, folder)
  const mf = children.get('manifest.json')
  const remote = mf ? (JSON.parse((await p.readFile(mf.fileId)).toString('utf8')) as Manifest) : null
  res.found = !!remote
  if (remote && remote.schemaVersion > SCHEMA_VERSION) throw new CloudError('E_UNKNOWN', 'This catalog was written by a newer version of Photos. Update the app to read it.')

  const tmp = mkdtempSync(join(tmpdir(), 'photos-catalog-'))
  try {
    const needPull = !!remote && (direction === 'pull' || (remote.machineId !== deps.machineId && remote.writtenAt > deps.seen(conn.id)))
    if (needPull && remote) {
      emit('restoring', { detail: 'library', bytes: 0, totalBytes: remote.libraryDbBytes })
      const dbFile = children.get('library.db.gz')
      if (!dbFile) throw new CloudError('E_NOT_FOUND', 'The catalog is incomplete (library.db.gz missing)')
      const gz = await p.readFile(dbFile.fileId)
      if (md5Buffer(gz) !== remote.libraryDbMd5) throw new CloudError('E_CHECKSUM_MISMATCH', 'The catalog database did not match its manifest')
      const dbPath = join(tmp, 'library.db')
      await writeFile(dbPath, gunzipSync(gz))
      const wanted = wantedPacks(conn, dbPath, deps)
      const packs = [...wanted.thumbs].map((s) => `thumbs-${s}.pack`).concat([...wanted.sidecars].map((s) => `sidecars-${s}.pack`)).filter((n) => children.has(n))
      const totalBytes = gz.length + packs.reduce((n, k) => n + (children.get(k)!.size || 0), 0)
      let bytes = gz.length
      emit('restoring', { detail: 'thumbnails', bytes, totalBytes })
      const thumbs = new Map<string, Buffer>()
      const sidecars = new Map<string, Buffer>()
      for (const name of packs) {
        const buf = await p.readFile(children.get(name)!.fileId)
        for (const [k, v] of readPack(buf)) (name.startsWith('thumbs-') ? thumbs : sidecars).set(k, v)
        bytes += buf.length
        emit('restoring', { detail: name.startsWith('thumbs-') ? 'thumbnails' : 'sidecars', bytes, totalBytes })
      }
      res.pulled = await applyCatalog(conn, dbPath, thumbs, sidecars, deps)
      deps.setSeen(conn.id, remote.writtenAt)
      emit('merged', { detail: `${res.pulled.added} added, ${res.pulled.merged} merged`, bytes, totalBytes })
    } else if (remote && remote.machineId === deps.machineId) {
      deps.setSeen(conn.id, remote.writtenAt)
    }

    if (writer) {
      const dbPath = join(tmp, 'out.db')
      const assetCount = buildCatalogDb(conn, dbPath)
      const gz = gzipSync(await readFile(dbPath), { level: 9 })
      const thumbs = await buildPacks(conn, 'thumbs', deps, remote?.thumbs ?? {})
      const sidecars = await buildPacks(conn, 'sidecars', deps, remote?.sidecars ?? {})
      for (const [shard, buf] of thumbs.changed) await put(p, folder, children, `thumbs-${shard}.pack`, buf, 'application/octet-stream')
      for (const [shard, buf] of sidecars.changed) await put(p, folder, children, `sidecars-${shard}.pack`, buf, 'application/octet-stream')
      await put(p, folder, children, 'library.db.gz', gz, 'application/gzip')
      const manifest: Manifest = {
        schemaVersion: SCHEMA_VERSION, machineId: deps.machineId, writtenAt: now(), assetCount,
        libraryDbMd5: md5Buffer(gz), libraryDbBytes: gz.length, thumbs: thumbs.info, sidecars: sidecars.info
      }
      for (const [name, f] of children) if (name === 'manifest.json.tmp') await p.deleteFile(f.fileId).catch(() => undefined)
      const tmpFile = await p.uploadFile(Buffer.from(JSON.stringify(manifest, null, 1)), folder, 'manifest.json.tmp', 'application/json')
      if (mf) await p.deleteFile(mf.fileId)
      await p.renameFile(tmpFile.fileId, 'manifest.json')
      deps.setSeen(conn.id, manifest.writtenAt)
      res.pushed = true
      res.writtenAt = manifest.writtenAt
      emit('pushed', { detail: `${assetCount} items`, bytes: gz.length })
    }
    return res
  } catch (e) {
    emit('error', { detail: (e as Error).message })
    throw e
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

/** Packs worth downloading: shards holding a thumbnail or sidecar this machine does not have yet. */
function wantedPacks(conn: ConnectionRow, dbPath: string, deps: ApplyDeps): { thumbs: Set<string>; sidecars: Set<string> } {
  const d = getDb()
  const src = new DatabaseSync(dbPath, { readOnly: true })
  const out = { thumbs: new Set<string>(), sidecars: new Set<string>() }
  try {
    const local = d.prepare('SELECT asset_id FROM cloud_asset_sources WHERE cloud_connection_id = ? AND cloud_file_id = ?')
    for (const r of src.prepare('SELECT file_id, companions FROM assets').all() as { file_id: string; companions: string }[]) {
      const id = (local.get(conn.id, r.file_id) as { asset_id: number } | undefined)?.asset_id
      if (id === undefined || !existsSync(deps.thumbPath(id))) out.thumbs.add(thumbShard(r.file_id))
      for (const c of JSON.parse(r.companions) as Companion[]) {
        if ((c.role === 'sidecar_aae' || c.role === 'sidecar') && !existsSync(deps.sidecarPath(c.fileId, c.remotePath.split('/').pop() || c.fileId))) out.sidecars.add(sidecarShard(c.fileId))
      }
    }
  } finally {
    src.close()
  }
  return out
}

/** Builds only the packs whose contents changed since the remote manifest, judged by a size+name fingerprint. */
async function buildPacks(conn: ConnectionRow, kind: 'thumbs' | 'sidecars', deps: ApplyDeps, remote: Record<string, PackInfo>): Promise<{ changed: Map<string, Buffer>; info: Record<string, PackInfo> }> {
  const d = getDb()
  const shards = new Map<string, { key: string; path: string; size: number }[]>()
  if (kind === 'thumbs') {
    const rows = d.prepare(`SELECT a.id, s.cloud_file_id file_id FROM assets a JOIN cloud_asset_sources s ON s.asset_id = a.id AND s.cloud_connection_id = ? AND s.role = 'primary'
      WHERE a.deleted_at IS NULL`).all(conn.id) as { id: number; file_id: string }[]
    for (const r of rows) {
      const p = deps.thumbPath(r.id)
      const st = await stat(p).catch(() => null)
      if (!st) continue
      const shard = thumbShard(r.file_id)
      shards.set(shard, [...(shards.get(shard) ?? []), { key: r.file_id, path: p, size: st.size }])
    }
  } else {
    const rows = d.prepare(`SELECT a.aae_path, a.sidecars, s.cloud_file_id file_id, s.remote_path, s.role FROM cloud_asset_sources s JOIN assets a ON a.id = s.asset_id
      WHERE s.cloud_connection_id = ? AND s.role IN ('sidecar_aae', 'sidecar')`).all(conn.id) as { aae_path: string | null; sidecars: string; file_id: string; remote_path: string; role: string }[]
    for (const r of rows) {
      const name = r.remote_path.split('/').pop() || r.file_id
      const localCandidates = r.role === 'sidecar_aae' ? [r.aae_path] : (JSON.parse(r.sidecars || '[]') as string[]).filter((x) => x.split(/[\\/]/).pop() === name)
      const local = localCandidates.find((x): x is string => !!x && !isCloudPath(x) && existsSync(x)) ?? deps.sidecarPath(r.file_id, name)
      const st = await stat(local).catch(() => null)
      if (!st) continue
      const shard = sidecarShard(r.file_id)
      shards.set(shard, [...(shards.get(shard) ?? []), { key: r.file_id, path: local, size: st.size }])
    }
  }
  const changed = new Map<string, Buffer>()
  const info: Record<string, PackInfo> = {}
  for (const [shard, list] of shards) {
    list.sort((a, b) => a.key.localeCompare(b.key))
    const fp = createHash('md5').update(list.map((x) => `${x.key}:${x.size}`).join('\n')).digest('hex')
    info[shard] = { fp, count: list.length }
    if (remote[shard]?.fp === fp) continue
    const entries = new Map<string, Buffer>()
    for (const x of list) entries.set(x.key, await readFile(x.path))
    changed.set(shard, writePack(entries))
  }
  return { changed, info }
}

/** A cheap fingerprint of everything the catalog carries, to skip hourly writes when nothing changed. */
export function catalogFingerprint(connectionId: number): string {
  const r = getDb().prepare(`SELECT COUNT(*) n, COALESCE(SUM(a.favorite), 0) fav, COALESCE(SUM(a.hidden), 0) hid, COALESCE(SUM(a.keep_offline), 0) ko,
      COALESCE(MAX(a.user_edit_at), 0) ed, COALESCE(SUM(a.thumb_done), 0) th, COALESCE(SUM(LENGTH(a.title) + LENGTH(a.caption) + LENGTH(a.keywords)), 0) tx,
      COALESCE(SUM(a.rotation), 0) rot,
      (SELECT COUNT(*) FROM albums) al, (SELECT COUNT(*) FROM album_assets) aa
    FROM assets a JOIN cloud_asset_sources s ON s.asset_id = a.id AND s.cloud_connection_id = ? AND s.role = 'primary' WHERE a.deleted_at IS NULL`).get(connectionId)
  return JSON.stringify(r)
}
