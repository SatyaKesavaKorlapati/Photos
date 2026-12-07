import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { CacheManager } from '../src/main/services/cacheManager'
import { cacheFileFor, initDownloader, materialize } from '../src/main/services/downloader'
import { Indexer } from '../src/main/services/indexer'
import { MockCloudProvider } from '../src/main/cloud/mockProvider'
import { addConnection, addLocal, freshDb, row, rows } from './helpers'

const dir = mkdtempSync(join(tmpdir(), 'photos-cache-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

let d: DatabaseSync
let root: string
let clock: number
let cap: number
let cm: CacheManager

/** A cached original of `bytes` bytes for a new asset, last used at `at`. */
function put(name: string, bytes: number, at: number, pinned = false): { id: number; path: string } {
  const id = addLocal(d, name, bytes, { local_present: 0, keep_offline: pinned ? 1 : 0 })
  const path = cacheFileFor(root, `f${id}`, name)
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, Buffer.alloc(bytes))
  clock = at
  cm.record({ assetId: id, variant: 'full', filePath: path, bytes })
  return { id, path }
}

beforeEach(() => {
  d = freshDb()
  root = mkdtempSync(join(dir, 'root-'))
  clock = 0
  cap = 1000
  cm = new CacheManager({ root: () => root, cap: () => cap, now: () => clock })
})

describe('cache manager', () => {
  it('evicts least recently used first, down to the low-water mark, and never pinned files', async () => {
    const a = put('a.heic', 300, 1, true)
    const b = put('b.heic', 150, 2)
    const c = put('c.heic', 150, 3)
    const e = put('e.heic', 150, 4)
    await cm.reserve(100)
    expect(cm.used().total).toBe(750)
    await cm.reserve(200)
    expect([a, b, c, e].map((x) => existsSync(x.path))).toEqual([true, false, false, true])
    expect(cm.used()).toEqual({ total: 450, pinned: 300 })
    await cm.reserve(500)
    expect(existsSync(e.path)).toBe(false)
    expect(existsSync(a.path)).toBe(true)
  })

  it('a batched touch moves an entry to the back of the line', async () => {
    const a = put('a.heic', 300, 1)
    const b = put('b.heic', 300, 2)
    clock = 10
    cm.touch(a.id, 'full')
    expect(row(d, 'SELECT last_access_at FROM cache_entries WHERE asset_id = ?', a.id).last_access_at).toBe(1)
    await cm.reserve(350)
    expect(existsSync(a.path)).toBe(true)
    expect(existsSync(b.path)).toBe(false)
  })

  it('refuses a download that pinned files leave no room for', async () => {
    put('a.heic', 800, 1, true)
    await expect(cm.reserve(300)).rejects.toMatchObject({ code: 'E_CACHE_FULL' })
    expect((await cm.stats()).overPinned).toBe(false)
    cap = 700
    expect((await cm.stats()).overPinned).toBe(true)
  })

  it('evicts when the cap is lowered and keeps pinned entries on clear', async () => {
    put('a.heic', 300, 1, true)
    put('b.heic', 300, 2)
    put('c.heic', 300, 3)
    cap = 600
    await cm.setCap(600)
    expect(cm.used().total).toBeLessThanOrEqual(420)
    await cm.clear()
    expect(rows(d, 'SELECT pinned FROM cache_entries')).toEqual([{ pinned: 1 }])
  })

  it('reconciles rows without files and files without rows', async () => {
    const a = put('a.heic', 100, 1)
    const b = put('b.heic', 100, 2)
    rmSync(a.path)
    const stray = cacheFileFor(root, 'zz', 'IMG_9.MOV')
    mkdirSync(join(stray, '..'), { recursive: true })
    writeFileSync(`${stray}.part`, Buffer.alloc(50))
    writeFileSync(stray, Buffer.alloc(70))
    const r = await cm.reconcile()
    expect(r).toEqual({ droppedRows: 1, removedFiles: 2, removedBytes: 120 })
    expect(rows(d, 'SELECT asset_id FROM cache_entries')).toEqual([{ asset_id: b.id }])
    expect(existsSync(b.path)).toBe(true)
    expect(existsSync(join(stray, '..'))).toBe(false)
  })

  it('accounts for downloads made by the downloader', async () => {
    const p = new MockCloudProvider(1)
    const rootId = p.mkdirp('Photos')
    p.addFile('Photos/IMG_0300.HEIC', Buffer.alloc(400, 7))
    await new Indexer(addConnection(d, 1, rootId), p, 'full').run()
    initDownloader({ provider: () => p, cacheRoot: () => root, emit: () => undefined, onCached: (f) => cm.record(f), onHit: (id, v) => cm.touch(id, v), reserve: (n) => cm.reserve(n) })
    const a = row(d, 'SELECT id, original_path FROM assets')
    const path = await materialize(a.original_path, a.id)
    expect(row(d, 'SELECT variant, bytes, file_path FROM cache_entries')).toEqual({ variant: 'full', bytes: 400, file_path: path })
    cap = 300
    await expect(materialize(a.original_path, a.id)).resolves.toBe(path)
  })
})
