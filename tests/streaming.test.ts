import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { Indexer } from '../src/main/services/indexer'
import { MockCloudProvider } from '../src/main/cloud/mockProvider'
import { parseRange, serveCloudRange } from '../src/main/services/rangeProxy'
import { cachedCopy, initDownloader, materialize } from '../src/main/services/downloader'
import { sourcesForFile } from '../src/main/cloud/sources'
import { parseCloudPath } from '../src/main/cloud/paths'
import { GoogleDriveProvider } from '../src/main/cloud/google/driveProvider'
import { GoogleAuth, type OAuthClient } from '../src/main/cloud/google/oauth'
import { QuotaGovernor } from '../src/main/cloud/quota'
import type { OAuthTokens, TokenStore } from '../src/main/cloud/tokenStore'
import type { CloudEvent } from '../src/shared/cloudContract'
import { addConnection, freshDb, row } from './helpers'

const dir = mkdtempSync(join(tmpdir(), 'photos-stream-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

const VIDEO = Buffer.from(Array.from({ length: 2000 }, (_, i) => i % 251))

let d: DatabaseSync
let p1: MockCloudProvider
let p2: MockCloudProvider
let events: CloudEvent[]
let cacheRoot: string

async function index(p: MockCloudProvider, connId: number): Promise<void> {
  const root = p.mkdirp('Photos')
  p.addFile('Photos/IMG_0200.MOV', VIDEO, { mimeType: 'video/quicktime' })
  await new Indexer(addConnection(d, connId, root), p, 'full').run()
}

const asset = () => row(d, 'SELECT id, original_path FROM assets')
const sources = (path: string) => {
  const ref = parseCloudPath(path)!
  return sourcesForFile(ref.connectionId, ref.fileId)
}
const providers = (id: number) => (id === 1 ? p1 : p2)
const body = async (r: Response) => Buffer.from(await r.arrayBuffer())

beforeEach(async () => {
  d = freshDb()
  p1 = new MockCloudProvider(1)
  p2 = new MockCloudProvider(2)
  await index(p1, 1)
  events = []
  cacheRoot = mkdtempSync(join(dir, 'cache-'))
  initDownloader({ provider: providers, cacheRoot: () => cacheRoot, emit: (e) => events.push(e) })
})

describe('range proxy', () => {
  it('parses open, closed, suffix and unsatisfiable ranges', () => {
    expect(parseRange('bytes=0-', 100)).toEqual({ start: 0, end: null, open: true })
    expect(parseRange('bytes=10-19', 100)).toEqual({ start: 10, end: 19, open: false })
    expect(parseRange('bytes=-10', 100)).toEqual({ start: 90, end: 99, open: false })
    expect(parseRange('bytes=100-', 100)).toBeNull()
  })

  it('answers a Range request with 206 and the exact bytes', async () => {
    const a = asset()
    const res = await serveCloudRange(new Request('media://video/1', { headers: { range: 'bytes=1500-' } }), a.id, sources(a.original_path), { provider: providers })
    expect(res.status).toBe(206)
    expect(res.headers.get('content-range')).toBe('bytes 1500-1999/2000')
    expect(res.headers.get('accept-ranges')).toBe('bytes')
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(res.headers.get('content-type')).toBe('video/mp4')
    expect(await body(res)).toEqual(VIDEO.subarray(1500))
  })

  it('slices a 200 response when Drive ignores Range', async () => {
    const a = asset()
    p1.faults.ignoreRange = true
    const res = await serveCloudRange(new Request('media://video/1', { headers: { range: 'bytes=500-999' } }), a.id, sources(a.original_path), { provider: providers })
    expect(res.status).toBe(206)
    expect(res.headers.get('content-range')).toBe('bytes 500-999/2000')
    expect(res.headers.get('content-length')).toBe('500')
    expect(await body(res)).toEqual(VIDEO.subarray(500, 1000))
  })

  it('returns 200 without a Range header and 416 past the end', async () => {
    const a = asset()
    const full = await serveCloudRange(new Request('media://video/1'), a.id, sources(a.original_path), { provider: providers })
    expect(full.status).toBe(200)
    expect((await body(full)).length).toBe(2000)
    const bad = await serveCloudRange(new Request('media://video/1', { headers: { range: 'bytes=5000-' } }), a.id, sources(a.original_path), { provider: providers })
    expect(bad.status).toBe(416)
    expect(bad.headers.get('content-range')).toBe('bytes */2000')
  })

  it('falls through to another account when the first copy is gone', async () => {
    await index(p2, 2)
    const a = asset()
    const list = sources(a.original_path)
    expect(list.map((s) => s.connectionId)).toEqual([1, 2])
    p1.trash(list[0].fileId)
    const res = await serveCloudRange(new Request('media://video/1', { headers: { range: 'bytes=0-9' } }), a.id, list, { provider: providers })
    expect(res.status).toBe(206)
    expect(await body(res)).toEqual(VIDEO.subarray(0, 10))
    expect(p2.calls).toContain('range')
  })

  it('retries a 401 mid-playback once, at the same offset, with a fresh token', async () => {
    const seen: { range: string | null; auth: string | null }[] = []
    let fail = 1
    const http = (async (_u: URL | string, init?: RequestInit) => {
      const h = init?.headers as Record<string, string>
      seen.push({ range: h.range ?? null, auth: h.authorization ?? null })
      if (fail-- > 0) return new Response('{}', { status: 401 })
      return new Response(VIDEO.subarray(700, 800), { status: 206, headers: { 'content-range': 'bytes 700-799/2000', 'content-length': '100', 'content-type': 'video/quicktime' } })
    }) as typeof fetch
    const client: OAuthClient = { clientId: 'cid', authUri: 'https://a', tokenUri: 'https://t' }
    const tokens = new Map<string, OAuthTokens>([['1', { access_token: 'old', refresh_token: 'r', expiry_date: Date.now() + 3600_000, scope: '' }]])
    const store = { load: async (k: number) => tokens.get(String(k)) ?? null, save: async (k: number, v: OAuthTokens) => void tokens.set(String(k), v) } as unknown as TokenStore
    const auth = new GoogleAuth(1, store, client, () => undefined, async (_c, t) => ({ ...t, access_token: 'new', expiry_date: Date.now() + 3600_000 }))
    const gov = new QuotaGovernor({ ceiling: () => 3000, load: () => ({ used: 0, day: '' }), save: () => undefined })
    const drive = new GoogleDriveProvider(1, auth, gov, http)
    const r = await drive.streamRange('f', 700, 799)
    expect(seen).toEqual([{ range: 'bytes=700-799', auth: 'Bearer old' }, { range: 'bytes=700-799', auth: 'Bearer new' }])
    expect(r.status).toBe(206)
    expect(r.totalSize).toBe(2000)
    expect(Buffer.from(await new Response(r.stream).arrayBuffer())).toEqual(VIDEO.subarray(700, 800))
  })
})

describe('materialize', () => {
  it('downloads once for concurrent callers, verifies the checksum and caches under the Drive name', async () => {
    const a = asset()
    const [x, y] = await Promise.all([materialize(a.original_path, a.id), materialize(a.original_path, a.id)])
    expect(x).toBe(y)
    expect(x.endsWith('IMG_0200.MOV')).toBe(true)
    expect(readFileSync(x)).toEqual(VIDEO)
    expect(p1.calls.filter((c) => c === 'download')).toHaveLength(1)
    expect(cachedCopy(a.original_path)).toBe(x)
    expect(events.at(-1)).toMatchObject({ type: 'transfer-progress', status: 'done', received: 2000 })
    await materialize(a.original_path, a.id)
    expect(p1.calls.filter((c) => c === 'download')).toHaveLength(1)
  })

  it('rejects a checksum mismatch and leaves nothing behind', async () => {
    const a = asset()
    d.prepare('UPDATE cloud_asset_sources SET remote_md5 = ?').run('0'.repeat(32))
    await expect(materialize(a.original_path, a.id)).rejects.toMatchObject({ code: 'E_CHECKSUM_MISMATCH' })
    expect(cachedCopy(a.original_path)).toBeNull()
    const files = readdirSync(cacheRoot, { recursive: true }).map(String).filter((f) => /\.(MOV|part)$/.test(f))
    expect(files).toEqual([])
  })

  it('removes the partial file when the connection drops', async () => {
    const a = asset()
    p1.faults.dropAfterBytes = 700
    await expect(materialize(a.original_path, a.id)).rejects.toMatchObject({ code: 'E_OFFLINE' })
    expect(cachedCopy(a.original_path)).toBeNull()
    expect(existsSync(join(cacheRoot, 'cloud'))).toBe(true)
    expect(readdirSync(cacheRoot, { recursive: true }).map(String).some((f) => f.endsWith('.part'))).toBe(false)
    expect(events.at(-1)).toMatchObject({ status: 'failed' })
  })
})
