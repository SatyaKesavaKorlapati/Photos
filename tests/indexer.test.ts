import { beforeEach, describe, expect, it } from 'vitest'
import type { DatabaseSync } from 'node:sqlite'
import { Indexer } from '../src/main/services/indexer'
import { MockCloudProvider } from '../src/main/cloud/mockProvider'
import { addConnection, addLocal, freshDb, row, rows } from './helpers'

const bytes = (s: string, n = 64) => Buffer.from(s.padEnd(n, '.'))

let d: DatabaseSync
let p: MockCloudProvider
let root: string

async function index(conn = row(d, 'SELECT * FROM cloud_connections WHERE id = 1'), provider = p, mode: 'full' | 'incremental' = 'full') {
  const r = await new Indexer(conn as any, provider, mode).run()
  d.prepare('UPDATE cloud_connections SET changes_page_token = ? WHERE id = ?').run(r.pageToken, conn.id)
  return r
}

beforeEach(() => {
  d = freshDb()
  p = new MockCloudProvider(1)
  root = p.mkdirp('Photos')
  d.prepare('DELETE FROM cloud_connections').run()
  addConnection(d, 1, root)
  addLocal(d, 'IMG_0001.HEIC', 64)
  p.addFile('Photos/2024/IMG_0001.HEIC', bytes('one'), { imageMeta: { time: '2024:05:01 10:00:00' } })
  p.addFile('Photos/2024/IMG_0001.MOV', bytes('one-mov', 200))
  p.addFile('Photos/2024/IMG_0001.AAE', bytes('one-aae', 20))
  p.addFile('Photos/2024/IMG_0002.HEIC', bytes('two'), { imageMeta: { time: '2024:06:02 11:30:00', width: 4032, height: 3024, cameraModel: 'iPhone 15 Pro Max', latitude: 17.4, longitude: 78.5 } })
  p.addFile('Photos/2024/IMG_E0002.HEIC', bytes('two-edit'))
  p.addFile('Photos/2024/IMG_0003.MOV', bytes('three', 500), { videoMeta: { durationMillis: 4200, width: 1920, height: 1080 } })
  p.addFile('Photos/2024/readme.txt', 'x')
  p.addFile('Photos/2024/Doc', 'gdoc', { md5Override: null })
  p.addFile('Photos/.photosapp/thumbs/aa.jpg', 'thumb')
})

describe('Indexer full run', () => {
  it('matches local files, pairs companions, creates cloud-only rows, and downloads nothing', async () => {
    const r = await index()
    expect(r).toMatchObject({ phase: 'done', matched: 1, added: 2, missing: 0 })
    expect(r.apiCalls).toBeLessThanOrEqual(3)
    expect(p.calls.filter((c) => c === 'download' || c === 'range' || c === 'read')).toEqual([])

    const assets = rows(d, 'SELECT name, kind, local_present, cloud_state, subtypes, live_path IS NOT NULL live, edited_path IS NOT NULL edited FROM assets ORDER BY name')
    expect(assets).toEqual([
      { name: 'IMG_0001.HEIC', kind: 'photo', local_present: 1, cloud_state: 'synced', subtypes: '', live: 0, edited: 0 },
      { name: 'IMG_0002.HEIC', kind: 'photo', local_present: 0, cloud_state: 'cloud_only', subtypes: 'edited', live: 0, edited: 1 },
      { name: 'IMG_0003.MOV', kind: 'video', local_present: 0, cloud_state: 'cloud_only', subtypes: '', live: 0, edited: 0 }
    ])
    const one = rows(d, "SELECT role FROM cloud_asset_sources s JOIN assets a ON a.id = s.asset_id WHERE a.name = 'IMG_0001.HEIC' ORDER BY role").map((x) => x.role)
    expect(one).toEqual(['live_video', 'primary', 'sidecar_aae'])

    const two = row(d, "SELECT * FROM assets WHERE name = 'IMG_0002.HEIC'")
    expect(two).toMatchObject({ width: 4032, height: 3024, model: 'iPhone 15 Pro Max', lat: 17.4, lon: 78.5, meta_done: 1, dir: 'Google Drive/My Drive/Photos/2024' })
    expect(two.taken_at).toBe(new Date(2024, 5, 2, 11, 30, 0).getTime())
    expect(row(d, "SELECT duration FROM assets WHERE name = 'IMG_0003.MOV'").duration).toBe(4.2)
    expect(row(d, 'SELECT COUNT(*) n FROM assets WHERE original_path LIKE ? OR name = ?', '%.photosapp%', 'Doc').n).toBe(0)
  })

  it('leaves .photos-hidden out of the library and hides a photo that was moved there', async () => {
    p.addFile('Photos/.photos-hidden/2024/IMG_0099.HEIC', bytes('hid'))
    await index()
    expect(row(d, "SELECT COUNT(*) n FROM assets WHERE name = 'IMG_0099.HEIC'").n).toBe(0)

    const node = [...p.nodes.values()].find((n) => n.name === 'IMG_0003.MOV')!
    node.parentId = p.mkdirp('Photos/.photos-hidden/2024')
    await index()
    expect(row(d, "SELECT hidden, cloud_state FROM assets WHERE name = 'IMG_0003.MOV'")).toEqual({ hidden: 1, cloud_state: 'cloud_only' })
    expect(row(d, "SELECT remote_path FROM cloud_asset_sources s JOIN assets a ON a.id = s.asset_id WHERE a.name = 'IMG_0003.MOV'").remote_path)
      .toBe('.photos-hidden/2024/IMG_0003.MOV')
    expect(row(d, "SELECT COUNT(*) n FROM assets WHERE name = 'IMG_0099.HEIC'").n).toBe(0)
  })

  it('is idempotent and marks vanished cloud-only files missing without deleting them', async () => {
    await index()
    const before = rows(d, 'SELECT id, name FROM assets ORDER BY id')
    await index()
    expect(rows(d, 'SELECT id, name FROM assets ORDER BY id')).toEqual(before)
    expect(row(d, 'SELECT COUNT(*) n FROM cloud_asset_sources').n).toBe(6)

    const node = (name: string) => [...p.nodes.values()].find((n) => n.name === name)!
    const id2 = row(d, "SELECT id FROM assets WHERE name = 'IMG_0002.HEIC'").id
    p.trash(node('IMG_0002.HEIC').id)
    let r = await index()
    expect(r.missing).toBe(0)
    expect(row(d, 'SELECT cloud_state, name, original_path FROM assets WHERE id = ?', id2))
      .toEqual({ cloud_state: 'cloud_only', name: 'IMG_E0002.HEIC', original_path: `cloud://1/${node('IMG_E0002.HEIC').id}` })

    p.trash(node('IMG_E0002.HEIC').id)
    r = await index()
    expect(r.missing).toBe(1)
    expect(row(d, 'SELECT cloud_state, width FROM assets WHERE id = ?', id2)).toEqual({ cloud_state: 'missing', width: 4032 })
  })
})

describe('Indexer incremental run', () => {
  it('adds new files, attaches a late Live Photo movie, and handles removals', async () => {
    await index()
    p.calls.length = 0
    p.addFile('Photos/2024/IMG_0004.HEIC', bytes('four'))
    let r = await index(undefined, p, 'incremental')
    expect(r).toMatchObject({ mode: 'incremental', added: 1 })
    expect(p.calls.filter((c) => c === 'list')).toEqual([])

    p.addFile('Photos/2024/IMG_0004.MOV', bytes('four-mov', 100))
    r = await index(undefined, p, 'incremental')
    expect(r.added).toBe(0)
    const four = row(d, "SELECT id, live_path IS NOT NULL live, subtypes FROM assets WHERE name = 'IMG_0004.HEIC'")
    expect(four).toMatchObject({ live: 1, subtypes: 'live' })
    expect(rows(d, 'SELECT role FROM cloud_asset_sources WHERE asset_id = ? ORDER BY role', four.id).map((x) => x.role)).toEqual(['live_video', 'primary'])

    p.addFile('Elsewhere/IMG_7777.HEIC', bytes('outside'))
    const three = [...p.nodes.values()].find((n) => n.name === 'IMG_0003.MOV')!
    p.trash(three.id)
    r = await index(undefined, p, 'incremental')
    expect(r).toMatchObject({ added: 0, missing: 1 })
    expect(row(d, "SELECT COUNT(*) n FROM assets WHERE name = 'IMG_7777.HEIC'").n).toBe(0)
  })
})

describe('multi-account identity', () => {
  it('links the same photo in a second Drive to the existing asset', async () => {
    await index()
    const p2 = new MockCloudProvider(2)
    const root2 = p2.mkdirp('Backup')
    p2.addFile('Backup/IMG_0002.HEIC', bytes('two'))
    const conn2 = addConnection(d, 2, root2)
    const r = await index(conn2 as any, p2)
    expect(r).toMatchObject({ matched: 1, added: 0 })
    expect(row(d, "SELECT COUNT(*) n FROM assets WHERE name = 'IMG_0002.HEIC'").n).toBe(1)
    expect(row(d, "SELECT COUNT(DISTINCT s.cloud_connection_id) n FROM cloud_asset_sources s JOIN assets a ON a.id = s.asset_id WHERE a.name = 'IMG_0002.HEIC'").n).toBe(2)
  })
})
