import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { Indexer } from '../src/main/services/indexer'
import { MockCloudProvider } from '../src/main/cloud/mockProvider'
import { initDownloader, materialize } from '../src/main/services/downloader'
import { resolveConflict, type AssetActionDeps, type ConflictDeps } from '../src/main/cloud/assetActions'
import { sourcesFor, type SourceRow } from '../src/main/cloud/sources'
import { addConnection, addLocal, freshDb, row } from './helpers'

const dir = mkdtempSync(join(tmpdir(), 'photos-conflict-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

const DATA = Buffer.from('drive-version'.padEnd(64, '.'))

let d: DatabaseSync
let p1: MockCloudProvider
let p2: MockCloudProvider
let localId: number
const invalidated: number[] = []

const deps: AssetActionDeps & ConflictDeps = {
  queue: () => { throw new Error('unused') },
  cache: () => { throw new Error('unused') },
  materialize: async () => '',
  emit: () => undefined,
  thumbPath: (id) => join(dir, `thumb-${id}.jpg`),
  invalidate: async (id) => void invalidated.push(id)
}

async function index(p: MockCloudProvider, connId: number): Promise<void> {
  const conn = row(d, 'SELECT * FROM cloud_connections WHERE id = ?', connId)
  await new Indexer(conn as any, p, 'full').run()
}

beforeEach(async () => {
  d = freshDb()
  d.prepare('DELETE FROM cloud_connections').run()
  invalidated.length = 0
  p1 = new MockCloudProvider(1)
  p1.addFile('Photos/IMG_0500.HEIC', DATA)
  addConnection(d, 1, p1.mkdirp('Photos'))
  localId = addLocal(d, 'IMG_0500.HEIC', 64, { local_md5: 'f'.repeat(32) })
  await index(p1, 1)
})

const state = () => row(d, 'SELECT cloud_state, local_present, original_path, cloud_rejected_md5 FROM assets WHERE id = ?', localId)

describe('conflict handling', () => {
  it('flags a same-named file whose bytes differ from Drive', () => {
    expect(state()).toMatchObject({ cloud_state: 'conflict', local_present: 1, original_path: 'C:/Photos/IMG_0500.HEIC' })
  })

  it('Keep Local persists across re-index until Drive changes again', async () => {
    await resolveConflict(deps, localId, 'local')
    expect(state()).toMatchObject({ cloud_state: 'local_only', original_path: 'C:/Photos/IMG_0500.HEIC' })
    expect(state().cloud_rejected_md5).toMatch(/^[0-9a-f]{32}$/)

    await index(p1, 1)
    expect(state().cloud_state).toBe('local_only')

    const file = [...p1.nodes.values()].find((n) => n.name === 'IMG_0500.HEIC')!
    await p1.updateFile(file.id, Buffer.from('newer-drive-version'.padEnd(64, '.')))
    await index(p1, 1)
    expect(state().cloud_state).toBe('conflict')
  })

  it('Keep Cloud points the item at Drive and leaves the local file alone', async () => {
    await resolveConflict(deps, localId, 'cloud')
    const file = [...p1.nodes.values()].find((n) => n.name === 'IMG_0500.HEIC')!
    expect(state()).toMatchObject({ cloud_state: 'cloud_only', local_present: 0, original_path: `cloud://1/${file.id}`, cloud_rejected_md5: null })
    expect(invalidated).toEqual([localId])

    await index(p1, 1)
    expect(state()).toMatchObject({ cloud_state: 'cloud_only', original_path: `cloud://1/${file.id}` })
  })

  it('ignores items that are not in conflict', async () => {
    await resolveConflict(deps, localId, 'local')
    await resolveConflict(deps, localId, 'cloud')
    expect(state()).toMatchObject({ cloud_state: 'local_only', local_present: 1 })
  })
})

describe('multi-account sources', () => {
  beforeEach(async () => {
    p2 = new MockCloudProvider(2)
    p2.addFile('Backup/IMG_0500.HEIC', DATA)
    addConnection(d, 2, p2.mkdirp('Backup'))
    await index(p2, 2)
  })

  it('orders copies by account priority', () => {
    expect(sourcesFor(localId, ['primary']).map((s) => s.connectionId)).toEqual([1, 2])
    d.prepare('UPDATE cloud_connections SET priority = 1 WHERE id = 2').run()
    expect(sourcesFor(localId, ['primary']).map((s) => s.connectionId)).toEqual([2, 1])
  })

  it('downloads from the next account when the first copy is gone, and records the fallback', async () => {
    await resolveConflict(deps, localId, 'cloud')
    const fell: { from: SourceRow; code: string }[] = []
    initDownloader({
      provider: (id) => (id === 1 ? p1 : p2),
      cacheRoot: () => join(dir, 'cache'),
      emit: () => undefined,
      onFallback: (from, code) => fell.push({ from, code })
    })
    const first = sourcesFor(localId, ['primary'])[0]
    p1.trash(first.fileId)
    const path = await materialize(state().original_path, localId)
    expect(readFileSync(path)).toEqual(DATA)
    expect(p2.calls).toContain('download')
    expect(fell).toMatchObject([{ from: { connectionId: 1 }, code: 'E_NOT_FOUND' }])
  })
})
