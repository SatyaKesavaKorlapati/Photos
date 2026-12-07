import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import type { DatabaseSync } from 'node:sqlite'
import { Indexer } from '../src/main/services/indexer'
import { MockCloudProvider } from '../src/main/cloud/mockProvider'
import { freeUpLocalSpace, initOffload, offloadCandidates } from '../src/main/services/offloadService'
import { CacheManager } from '../src/main/services/cacheManager'
import { initDownloader, materialize } from '../src/main/services/downloader'
import { OperationQueue } from '../src/main/services/operationQueue'
import { assetHandlers, keepOffline, removeDownloads } from '../src/main/cloud/assetActions'
import { addConnection, addLocal, freshDb, row, rows } from './helpers'

const dir = mkdtempSync(join(tmpdir(), 'photos-offload-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

const HEIC = Buffer.alloc(3000, 1)
const MOV = Buffer.alloc(5000, 2)

let d: DatabaseSync
let p: MockCloudProvider
let local: string
let thumbs: string
let clock: number
let heicId: string
let movId: string
let assetId: number

async function thumb(id: number): Promise<void> {
  const noise = Buffer.from(Array.from({ length: 160 * 120 * 3 }, (_, i) => (i * 7919) % 256))
  writeFileSync(join(thumbs, `${id}.jpg`), await sharp(noise, { raw: { width: 160, height: 120, channels: 3 } }).jpeg().toBuffer())
}

beforeEach(async () => {
  d = freshDb()
  clock = Date.now()
  local = mkdtempSync(join(dir, 'lib-'))
  thumbs = mkdtempSync(join(dir, 'thumbs-'))
  writeFileSync(join(local, 'IMG_1.HEIC'), HEIC)
  writeFileSync(join(local, 'IMG_1.MOV'), MOV)
  assetId = addLocal(d, 'IMG_1.HEIC', HEIC.length, { original_path: join(local, 'IMG_1.HEIC'), live_path: join(local, 'IMG_1.MOV'), size_total: HEIC.length + MOV.length, taken_at: clock - 2 * 365 * 86_400_000 })
  p = new MockCloudProvider(1)
  const root = p.mkdirp('Photos')
  heicId = p.addFile('Photos/IMG_1.HEIC', HEIC)
  movId = p.addFile('Photos/IMG_1.MOV', MOV)
  await new Indexer(addConnection(d, 1, root), p, 'full').run()
  await thumb(assetId)
  initOffload({ provider: () => p, thumbPath: (id) => join(thumbs, `${id}.jpg`), emit: () => undefined, now: () => clock })
})

const files = () => readdirSync(local).sort()
const plan = () => offloadCandidates('all-verified')

describe('free up local space', () => {
  it('removes the original and its Live Photo movie only after all four gates pass', async () => {
    expect(row(d, 'SELECT cloud_state FROM assets WHERE id = ?', assetId).cloud_state).toBe('synced')
    const pl = plan()
    expect(pl.candidates.map((c) => c.id)).toEqual([assetId])
    const r = await freeUpLocalSpace([assetId], pl.confirmToken)
    expect(r).toEqual({ offloaded: 1, freedBytes: HEIC.length + MOV.length, skipped: [] })
    expect(files()).toEqual([])
    expect(row(d, 'SELECT local_present, cloud_state, original_path, live_path, offloaded_bytes FROM assets WHERE id = ?', assetId)).toEqual({
      local_present: 0, cloud_state: 'cloud_only', original_path: `cloud://1/${heicId}`, live_path: `cloud://1/${movId}`, offloaded_bytes: 8000
    })
    expect(p.calls.filter((c) => c === 'get')).toHaveLength(2)
  })

  it('refuses without a fresh token for exactly the reviewed items', async () => {
    await expect(freeUpLocalSpace([assetId], 'made-up')).rejects.toThrow(/expired/)
    const pl = plan()
    await expect(freeUpLocalSpace([assetId, 999], pl.confirmToken)).rejects.toThrow(/not part/)
    await expect(freeUpLocalSpace([assetId], pl.confirmToken)).rejects.toThrow(/expired/)
    const late = plan()
    clock += 5 * 60_000 + 1
    await expect(freeUpLocalSpace([assetId], late.confirmToken)).rejects.toThrow(/expired/)
    expect(files()).toEqual(['IMG_1.HEIC', 'IMG_1.MOV'])
  })

  const skipped = async (code: string, reason: RegExp) => {
    const r = await freeUpLocalSpace([assetId], plan().confirmToken)
    expect(r.offloaded).toBe(0)
    expect(r.skipped).toEqual([expect.objectContaining({ id: assetId, code, reason: expect.stringMatching(reason) })])
    expect(files()).toEqual(['IMG_1.HEIC', 'IMG_1.MOV'])
    expect(row(d, 'SELECT local_present FROM assets WHERE id = ?', assetId).local_present).toBe(1)
    expect(rows(d, "SELECT status, last_error_code FROM cloud_operations WHERE operation = 'FREE_LOCAL'")).toEqual([{ status: 'failed', last_error_code: code }])
  }

  it('gate 1: keeps the item when the Drive copy was trashed', async () => {
    p.trash(movId)
    await skipped('E_GATE', /not found/)
  })

  it('gate 2: keeps the item when sizes differ', async () => {
    writeFileSync(join(local, 'IMG_1.HEIC'), Buffer.alloc(HEIC.length + 1, 1))
    await skipped('E_GATE', /size differs/)
  })

  it('gate 3: keeps the item when Drive has no checksum', async () => {
    const pl = plan()
    p.nodes.get(heicId)!.md5Override = null
    const r = await freeUpLocalSpace([assetId], pl.confirmToken)
    expect(r.skipped[0]).toMatchObject({ code: 'E_NO_CHECKSUM' })
    expect(files()).toEqual(['IMG_1.HEIC', 'IMG_1.MOV'])
  })

  it('gate 3: keeps the item when contents differ at the same size', async () => {
    writeFileSync(join(local, 'IMG_1.MOV'), Buffer.alloc(MOV.length, 9))
    await skipped('E_CHECKSUM_MISMATCH', /contents differ/)
  })

  it('gate 4: keeps the item without a decodable thumbnail', async () => {
    rmSync(join(thumbs, `${assetId}.jpg`))
    await skipped('E_GATE', /thumbnail/)
    writeFileSync(join(thumbs, `${assetId}.jpg`), Buffer.alloc(4096, 0))
    d.prepare('DELETE FROM cloud_operations').run()
    await skipped('E_GATE', /unreadable/)
  })

  it('keeps the item when a paired file has no copy in Drive', async () => {
    writeFileSync(join(local, 'IMG_1.AAE'), '<plist/>')
    d.prepare('UPDATE assets SET aae_path = ? WHERE id = ?').run(join(local, 'IMG_1.AAE'), assetId)
    const r = await freeUpLocalSpace([assetId], plan().confirmToken)
    expect(r.skipped[0].reason).toMatch(/IMG_1\.AAE: no copy/)
    expect(files()).toEqual(['IMG_1.AAE', 'IMG_1.HEIC', 'IMG_1.MOV'])
  })

  it('never offers items kept offline, conflicted, trashed or without a cloud checksum', () => {
    for (const [col, val] of [['keep_offline', 1], ['cloud_state', 'conflict'], ['deleted_at', 1]] as const) {
      d.prepare(`UPDATE assets SET ${col} = ? WHERE id = ?`).run(val, assetId)
      expect(plan().candidates).toEqual([])
      d.prepare("UPDATE assets SET keep_offline = 0, cloud_state = 'synced', deleted_at = NULL WHERE id = ?").run(assetId)
    }
    d.prepare('UPDATE cloud_asset_sources SET remote_md5 = NULL').run()
    expect(plan().candidates).toEqual([])
  })

  it('Keep Offline brings an offloaded item back as pinned cache; Remove Download frees it again', async () => {
    await freeUpLocalSpace([assetId], plan().confirmToken)
    const cacheRoot = mkdtempSync(join(dir, 'cache-'))
    const cache = new CacheManager({ root: () => cacheRoot, cap: () => 2 ** 30 })
    initDownloader({ provider: () => p, cacheRoot: () => cacheRoot, emit: () => undefined, onCached: (f) => cache.record(f), reserve: (n) => cache.reserve(n) })
    let queue: OperationQueue | null = null
    const deps = { queue: () => queue!, cache: () => cache, materialize, emit: () => undefined }
    queue = new OperationQueue({ handlers: assetHandlers(deps), online: async () => true, emit: () => undefined })
    expect(keepOffline(deps, [assetId], true)).toEqual({ queued: 1 })
    await queue.tick()
    await new Promise((r) => setTimeout(r, 20))
    expect(row(d, 'SELECT keep_offline FROM assets WHERE id = ?', assetId).keep_offline).toBe(1)
    expect(rows(d, 'SELECT variant, pinned FROM cache_entries ORDER BY variant')).toEqual([{ variant: 'full', pinned: 1 }, { variant: 'live', pinned: 1 }])
    expect(await cache.evictTo(0)).toBe(0)
    expect(await removeDownloads(deps, [assetId])).toBe(HEIC.length + MOV.length)
    expect(rows(d, 'SELECT id FROM cache_entries')).toEqual([])
    expect(row(d, 'SELECT keep_offline FROM assets WHERE id = ?', assetId).keep_offline).toBe(0)
  })

  it('presets: largest videos stops at the target; older-than-a-year uses the capture date', () => {
    const v = (n: number, size: number) => {
      const f = join(local, `V${n}.MOV`)
      mkdirSync(local, { recursive: true })
      const id = addLocal(d, `V${n}.MOV`, size, { kind: 'video', original_path: f, size_total: size, cloud_state: 'synced', taken_at: clock })
      d.prepare(`INSERT INTO cloud_asset_sources (asset_id, cloud_connection_id, cloud_file_id, remote_path, remote_size, remote_md5, role) VALUES (?, 1, ?, ?, ?, 'x', 'primary')`).run(id, `v${n}`, `V${n}.MOV`, size)
      return id
    }
    const big = v(1, 900)
    const mid = v(2, 500)
    v(3, 100)
    expect(offloadCandidates('largest-videos', 1000).candidates.map((c) => c.id)).toEqual([big, mid])
    expect(offloadCandidates('older-than-year').candidates.map((c) => c.id)).toEqual([assetId])
  })
})
