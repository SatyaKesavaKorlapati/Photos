import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import type { DatabaseSync } from 'node:sqlite'
import { Indexer } from '../src/main/services/indexer'
import { MockCloudProvider } from '../src/main/cloud/mockProvider'
import { hydrateThumb, initThumbnails, rememberLinks, thumbStats } from '../src/main/services/thumbnails'
import { addConnection, freshDb, row } from './helpers'

const dir = mkdtempSync(join(tmpdir(), 'photos-thumbs-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

let d: DatabaseSync
let p: MockCloudProvider

beforeEach(async () => {
  d = freshDb()
  p = new MockCloudProvider(1)
  p.thumbBytes = await sharp({ create: { width: 220, height: 165, channels: 3, background: '#4a7' } }).jpeg().toBuffer()
  const root = p.mkdirp('Photos')
  p.addFile('Photos/IMG_0100.HEIC', 'heic'.repeat(100))
  const conn = addConnection(d, 1, root)
  await new Indexer(conn, p, 'full', { onFiles: rememberLinks }).run()
  initThumbnails({ provider: () => p, thumbPath: (id) => join(dir, `${id}-${Math.random()}.jpg`), conserve: () => false })
})

describe('cloud thumbnails', () => {
  it('refreshes an expired link once and caches the JPEG', async () => {
    const id = row(d, 'SELECT id FROM assets').id
    p.faults.expireThumbs = 1
    const before = thumbStats().refreshes
    const out = await hydrateThumb(id)
    expect(existsSync(out)).toBe(true)
    expect(readFileSync(out).subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]))
    expect(thumbStats().refreshes - before).toBe(1)
    expect(row(d, 'SELECT thumb_cached, thumb_done FROM assets WHERE id = ?', id)).toEqual({ thumb_cached: 1, thumb_done: 1 })
    expect(p.calls.filter((c) => c === 'download' || c === 'range')).toEqual([])
  })

  it('leaves thumb_cached at 0 and reports the code when offline', async () => {
    const id = row(d, 'SELECT id FROM assets').id
    p.faults.expireThumbs = 1
    p.faults.offline = 5
    await expect(hydrateThumb(id)).rejects.toMatchObject({ code: 'E_OFFLINE' })
    expect(row(d, 'SELECT thumb_cached FROM assets WHERE id = ?', id).thumb_cached).toBe(0)
  })
})
