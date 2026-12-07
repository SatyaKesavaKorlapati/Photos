import { describe, expect, it } from 'vitest'
import { GoogleDriveProvider, sizedThumbLink } from '../src/main/cloud/google/driveProvider'
import { GoogleAuth, pkcePair, type OAuthClient } from '../src/main/cloud/google/oauth'
import { QuotaGovernor } from '../src/main/cloud/quota'
import type { OAuthTokens, TokenStore } from '../src/main/cloud/tokenStore'
import { createHash } from 'node:crypto'

const FOLDER = 'application/vnd.google-apps.folder'
const client: OAuthClient = { clientId: 'cid', authUri: 'https://a', tokenUri: 'https://t' }

function memStore(t: OAuthTokens): TokenStore {
  const m = new Map<string, OAuthTokens>([['1', t]])
  return {
    load: async (k: string | number) => m.get(String(k)) ?? null,
    save: async (k: string | number, v: OAuthTokens) => void m.set(String(k), v)
  } as unknown as TokenStore
}

const governor = () => new QuotaGovernor({ ceiling: () => 3000, load: () => ({ used: 0, day: '' }), save: () => undefined })

/** A tiny Drive: `root` holds two year folders, each holding month folders with photos. */
function fakeDrive() {
  const files: { id: string; name: string; parents: string[]; mimeType: string; md5Checksum?: string; size?: string; thumbnailLink?: string }[] = []
  let n = 0
  const add = (name: string, parent: string, folder = false) => {
    const id = `id${++n}`
    files.push({ id, name, parents: [parent], mimeType: folder ? FOLDER : 'image/heic', ...(folder ? {} : { md5Checksum: 'a'.repeat(32), size: '10', thumbnailLink: `https://lh3/t${id}=s220` }) })
    return id
  }
  for (const y of ['2023', '2024']) {
    const yid = add(y, 'root', true)
    for (let m = 1; m <= 12; m++) {
      const mid = add(String(m).padStart(2, '0'), yid, true)
      for (let i = 0; i < 3; i++) add(`IMG_${y}${m}${i}.HEIC`, mid)
    }
  }
  add('.photosapp', 'root', true)
  const calls: { url: URL; auth: string | null }[] = []
  let fail401 = 0
  const http = (async (input: URL | string, init?: RequestInit) => {
    const url = new URL(String(input))
    const auth = (init?.headers as Record<string, string> | undefined)?.authorization ?? null
    calls.push({ url, auth })
    if (url.hostname === 'lh3') return new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]))
    if (fail401 > 0 && auth) { fail401--; return new Response('{}', { status: 401 }) }
    const q = url.searchParams.get('q') ?? ''
    const parents = [...q.matchAll(/'([^']+)' in parents/g)].map((m) => m[1])
    const hits = files.filter((f) => parents.includes(f.parents[0]))
    return Response.json({ files: hits })
  }) as typeof fetch
  return { http, calls, setFail401: (k: number) => { fail401 = k } }
}

describe('GoogleDriveProvider', () => {
  it('lists a Year/Month tree in one call per level and skips .photosapp', async () => {
    const d = fakeDrive()
    const auth = new GoogleAuth(1, memStore({ access_token: 'tok', refresh_token: 'r', expiry_date: Date.now() + 3600_000, scope: '' }), client, () => undefined)
    const g = governor()
    const p = new GoogleDriveProvider(1, auth, g, d.http)
    const all = []
    for await (const page of p.listTree('root')) all.push(...page)
    expect(all).toHaveLength(72)
    expect(all[0].relativePath).toMatch(/^2023\/01\/IMG_/)
    expect(d.calls.length).toBe(3)
    expect(g.state().usedToday).toBe(3)
  })

  it('refreshes once on 401 and repeats the request', async () => {
    const d = fakeDrive()
    let refreshes = 0
    const auth = new GoogleAuth(1, memStore({ access_token: 'old', refresh_token: 'r', expiry_date: Date.now() + 3600_000, scope: '' }), client, () => undefined,
      async (_c, t) => { refreshes++; return { ...t, access_token: 'new', expiry_date: Date.now() + 3600_000 } })
    const p = new GoogleDriveProvider(1, auth, governor(), d.http)
    d.setFail401(1)
    const folders = await p.listFolders(null)
    expect(folders.map((f) => f.name)).toContain('2024')
    expect(refreshes).toBe(1)
    expect(d.calls.at(-1)!.auth).toBe('Bearer new')
  })

  it('collapses concurrent refreshes into one', async () => {
    let refreshes = 0
    const auth = new GoogleAuth(1, memStore({ access_token: 'old', refresh_token: 'r', expiry_date: Date.now() + 60_000, scope: '' }), client, () => undefined,
      async (_c, t) => { refreshes++; await new Promise((r) => setTimeout(r, 20)); return { ...t, access_token: 'new', expiry_date: Date.now() + 3600_000 } })
    const got = await Promise.all(Array.from({ length: 10 }, () => auth.getAccessToken()))
    expect(new Set(got)).toEqual(new Set(['new']))
    expect(refreshes).toBe(1)
  })

  it('fetches thumbnails at 512px without the bearer token', async () => {
    const d = fakeDrive()
    const auth = new GoogleAuth(1, memStore({ access_token: 'tok', refresh_token: 'r', expiry_date: Date.now() + 3600_000, scope: '' }), client, () => undefined)
    const p = new GoogleDriveProvider(1, auth, governor(), d.http)
    const buf = await p.fetchThumbnail({ fileId: 'x', thumbnailLink: 'https://lh3/abc=s220' })
    expect(buf[0]).toBe(0xff)
    expect(d.calls[0].url.toString()).toBe('https://lh3/abc=s512')
    expect(d.calls[0].auth).toBeNull()
    expect(sizedThumbLink('https://x/y=s220-c', 512)).toBe('https://x/y=s512')
  })

  it('builds an S256 PKCE pair', () => {
    const { verifier, challenge } = pkcePair()
    expect(verifier).toMatch(/^[\w-]{86}$/)
    expect(challenge).toBe(createHash('sha256').update(verifier).digest('base64url'))
  })
})
