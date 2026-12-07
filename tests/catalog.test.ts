import { afterAll, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import sharp from 'sharp'
import type { DatabaseSync } from 'node:sqlite'
import { useDb } from '../src/main/db'
import { Indexer } from '../src/main/services/indexer'
import { MockCloudProvider } from '../src/main/cloud/mockProvider'
import { readPack, syncCatalog, writePack, type CatalogDeps, type Manifest } from '../src/main/services/catalogSync'
import { cacheFileFor } from '../src/main/services/downloader'
import type { ConnectionRow } from '../src/main/cloud/connections'
import { addConnection, addLocal, freshDb, row, rows } from './helpers'

const dir = mkdtempSync(join(tmpdir(), 'photos-catalog-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

const HEIC = Buffer.alloc(3000, 1)
const HEIC2 = Buffer.alloc(3100, 2)
const AAE = Buffer.from('<plist>edit</plist>')

interface Machine {
  db: DatabaseSync
  conn: ConnectionRow
  root: string
  seen: Record<number, number>
  deps: CatalogDeps
}

function machine(id: string, p: MockCloudProvider, rootId: string, catalog: boolean): Machine {
  const db = freshDb()
  const conn = addConnection(db, 1, rootId)
  db.prepare('UPDATE cloud_connections SET catalog_enabled = ? WHERE id = 1').run(catalog ? 1 : 0)
  const root = mkdtempSync(join(dir, `${id}-`))
  const seen: Record<number, number> = {}
  const m: Machine = {
    db, conn: { ...conn, catalog_enabled: catalog ? 1 : 0 }, root, seen,
    deps: {
      machineId: id,
      seen: (c) => seen[c] ?? 0,
      setSeen: (c, at) => { seen[c] = at },
      emit: () => undefined,
      thumbPath: (aid) => join(root, 'thumbs', `${aid}.jpg`),
      sidecarPath: (fileId, name) => cacheFileFor(root, fileId, name)
    }
  }
  return m
}

const use = (m: Machine) => useDb(m.db)
const thumbJpeg = () => sharp({ create: { width: 64, height: 48, channels: 3, background: '#357' } }).jpeg().toBuffer()

describe('portable catalog', () => {
  it('packs round-trip', () => {
    const m = new Map([['b', Buffer.from('two')], ['a', Buffer.from('one')], ['c', Buffer.alloc(0)]])
    const back = readPack(writePack(m))
    expect([...back.keys()].sort()).toEqual(['a', 'b', 'c'])
    expect(back.get('a')!.toString()).toBe('one')
    expect(back.get('b')!.toString()).toBe('two')
    expect(() => readPack(Buffer.from('nope'))).toThrow()
  })

  it('restores a new computer from the catalog, merges two writers, and never replicates deletions', async () => {
    const p = new MockCloudProvider(1)
    const rootId = p.mkdirp('Photos')
    const heicId = p.addFile('Photos/2024/IMG_1.HEIC', HEIC)
    const aaeId = p.addFile('Photos/2024/IMG_1.AAE', AAE)
    p.addFile('Photos/2024/IMG_2.HEIC', HEIC2)

    // Machine A: the original library, with local files, a favorite, an album and thumbnails.
    const a = machine('machine-a', p, rootId, true)
    use(a)
    const libDir = mkdtempSync(join(dir, 'lib-'))
    writeFileSync(join(libDir, 'IMG_1.HEIC'), HEIC)
    writeFileSync(join(libDir, 'IMG_1.AAE'), AAE)
    writeFileSync(join(libDir, 'IMG_2.HEIC'), HEIC2)
    const a1 = addLocal(a.db, 'IMG_1.HEIC', HEIC.length, { original_path: join(libDir, 'IMG_1.HEIC'), aae_path: join(libDir, 'IMG_1.AAE'), favorite: 1, title: 'Beach', edits: '{"crop":1}' })
    const a2 = addLocal(a.db, 'IMG_2.HEIC', HEIC2.length, { original_path: join(libDir, 'IMG_2.HEIC') })
    await new Indexer(a.conn, p, 'full').run()
    const album = Number(a.db.prepare("INSERT INTO albums (name, is_folder, created_at, sort) VALUES ('Trip', 0, 1000, 0)").run().lastInsertRowid)
    a.db.prepare('INSERT INTO album_assets (album_id, asset_id, added_at) VALUES (?, ?, 1)').run(album, a1)
    for (const id of [a1, a2]) {
      mkdirSync(join(a.root, 'thumbs'), { recursive: true })
      writeFileSync(a.deps.thumbPath(id), await thumbJpeg())
    }
    const pushed = await syncCatalog(a.conn, p, 'auto', a.deps)
    expect(pushed).toMatchObject({ pushed: true, pulled: null })
    const folder = (await p.findChild(rootId, '.photosapp'))!.fileId
    const names = (await p.listChildren(folder)).map((f) => f.name).sort()
    expect(names).toContain('manifest.json')
    expect(names).toContain('library.db.gz')
    expect(names).not.toContain('manifest.json.tmp')
    expect(names.filter((n) => n.startsWith('thumbs-'))).toHaveLength(2)
    expect(names.filter((n) => n.startsWith('sidecars-'))).toHaveLength(1)
    const manifest = JSON.parse((await p.readFile((await p.findChild(folder, 'manifest.json'))!.fileId)).toString()) as Manifest
    expect(manifest).toMatchObject({ schemaVersion: 1, machineId: 'machine-a', assetCount: 2 })

    // A second push with nothing changed re-uploads only the database and manifest.
    const uploadsBefore = p.calls.filter((c) => c === 'update' || c === 'upload').length
    await syncCatalog(a.conn, p, 'auto', a.deps)
    expect(p.calls.filter((c) => c === 'update' || c === 'upload').length - uploadsBefore).toBe(2)

    // Machine B: a new laptop. Pull first, then the Drive walk must not duplicate anything.
    const b = machine('machine-b', p, rootId, true)
    use(b)
    const restored = await syncCatalog(b.conn, p, 'pull', b.deps)
    expect(restored.pulled).toMatchObject({ added: 2, merged: 0, albumsAdded: 1, membershipsAdded: 1, thumbs: 2, sidecars: 1 })
    const b1 = row(b.db, 'SELECT id, favorite, title, edits, local_present, cloud_state, original_path, aae_path, thumb_cached FROM assets WHERE name = ?', 'IMG_1.HEIC')
    expect(b1).toMatchObject({ favorite: 1, title: 'Beach', edits: '{"crop":1}', local_present: 0, cloud_state: 'cloud_only', original_path: `cloud://1/${heicId}`, aae_path: `cloud://1/${aaeId}`, thumb_cached: 1 })
    expect(readFileSync(b.deps.sidecarPath(aaeId, 'IMG_1.AAE'))).toEqual(AAE)
    expect(existsSync(b.deps.thumbPath(b1.id))).toBe(true)
    expect(rows(b.db, 'SELECT a.name FROM album_assets aa JOIN albums al ON al.id = aa.album_id JOIN assets a ON a.id = aa.asset_id')).toEqual([{ name: 'IMG_1.HEIC' }])
    await new Indexer(b.conn, p, 'full').run()
    expect(row(b.db, 'SELECT COUNT(*) n FROM assets').n).toBe(2)

    // B favorites IMG_2, deletes the Trip album and adds its own; then writes.
    const b2 = row(b.db, 'SELECT id FROM assets WHERE name = ?', 'IMG_2.HEIC').id
    b.db.prepare('UPDATE assets SET favorite = 1 WHERE id = ?').run(b2)
    b.db.prepare('DELETE FROM album_assets').run()
    b.db.prepare('DELETE FROM albums').run()
    const bAlbum = Number(b.db.prepare("INSERT INTO albums (name, is_folder, created_at, sort) VALUES ('Picks', 0, 2000, 0)").run().lastInsertRowid)
    b.db.prepare('INSERT INTO album_assets (album_id, asset_id, added_at) VALUES (?, ?, 1)').run(bAlbum, b2)
    await new Promise((r) => setTimeout(r, 2))
    expect((await syncCatalog(b.conn, p, 'auto', b.deps)).pushed).toBe(true)

    // A syncs: B's favorite and album arrive; A's Trip album survives B's deletion.
    use(a)
    a.db.prepare("UPDATE assets SET caption = 'local caption' WHERE id = ?").run(a1)
    const merged = await syncCatalog(a.conn, p, 'auto', a.deps)
    expect(merged.pulled).toMatchObject({ added: 0, merged: 2, albumsAdded: 1 })
    expect(merged.pushed).toBe(true)
    expect(row(a.db, 'SELECT favorite FROM assets WHERE id = ?', a2).favorite).toBe(1)
    expect(rows(a.db, 'SELECT name FROM albums ORDER BY name')).toEqual([{ name: 'Picks' }, { name: 'Trip' }])
    expect(row(a.db, 'SELECT caption FROM assets WHERE id = ?', a1).caption).toBe('local caption')
    expect(existsSync(join(libDir, 'IMG_1.HEIC'))).toBe(true)
    expect(row(a.db, 'SELECT local_present FROM assets WHERE id = ?', a1).local_present).toBe(1)
  })

  it('takes the later edit and drops its machine-local render', async () => {
    const p = new MockCloudProvider(1)
    const rootId = p.mkdirp('Photos')
    p.addFile('Photos/IMG_5.HEIC', HEIC)
    const a = machine('a', p, rootId, true)
    use(a)
    await new Indexer(a.conn, p, 'full').run()
    a.db.prepare("UPDATE assets SET user_edits = '{\"v\":\"new\"}', user_edit_at = 200").run()
    await syncCatalog(a.conn, p, 'auto', a.deps)
    const b = machine('b', p, rootId, false)
    use(b)
    await new Indexer(b.conn, p, 'full').run()
    b.db.prepare("UPDATE assets SET user_edits = '{\"v\":\"old\"}', user_edit_at = 100, user_render = 'C:/renders/x.png'").run()
    await syncCatalog(b.conn, p, 'check', b.deps)
    expect(row(b.db, 'SELECT user_edits, user_edit_at, user_render FROM assets')).toEqual({ user_edits: '{"v":"new"}', user_edit_at: 200, user_render: null })
    const folderFiles = (await p.listChildren((await p.findChild(rootId, '.photosapp'))!.fileId)).length
    expect((await syncCatalog(b.conn, p, 'auto', b.deps)).pushed).toBe(false)
    expect((await p.listChildren((await p.findChild(rootId, '.photosapp'))!.fileId)).length).toBe(folderFiles)
    expect(dirname(b.deps.thumbPath(1))).toContain(b.root)
  })
})
