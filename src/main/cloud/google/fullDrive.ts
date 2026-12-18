import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { loadClient, refreshTokens, type OAuthClient } from './oauth'
import type { OAuthTokens } from '../tokenStore'

/**
 * Moves into `.photos-hidden` and `.photos-deleted` use the full Drive sign-in
 * saved for this Photos account, refreshed with the app's own Google client.
 */
const TOKEN_NAME = 'drive-full-token.json'
const folders = new Map<string, Promise<string>>()
let access = ''
let accessUntil = 0
let forceRefresh = false

function dataDir(userData?: string): string {
  return userData || process.env.PHOTOS_USER_DATA || join(process.env.APPDATA ?? '', 'Photos')
}

export function fullDriveTokenPath(userData?: string): string {
  return join(dataDir(userData), TOKEN_NAME)
}

function readGrant(userData?: string): OAuthTokens | null {
  try {
    const j = JSON.parse(readFileSync(fullDriveTokenPath(userData), 'utf8')) as Partial<OAuthTokens> & { expiry?: number }
    if (!j.refresh_token || !j.access_token) return null
    return {
      access_token: j.access_token,
      refresh_token: j.refresh_token,
      expiry_date: j.expiry_date ?? j.expiry ?? 0,
      scope: j.scope ?? 'https://www.googleapis.com/auth/drive'
    }
  } catch {
    return null
  }
}

function writeGrant(t: OAuthTokens, userData?: string): void {
  const path = fullDriveTokenPath(userData)
  let prev: Record<string, unknown> = {}
  try { prev = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown> } catch { /* first save */ }
  writeFileSync(path, JSON.stringify({
    ...prev,
    access_token: t.access_token,
    refresh_token: t.refresh_token,
    expiry: t.expiry_date,
    scope: t.scope
  }))
}

function photosClient(): OAuthClient | null {
  return loadClient(dataDir())
}

async function token(): Promise<string> {
  if (!forceRefresh && access && Date.now() < accessUntil - 60_000) return access
  const saved = readGrant()
  const client = photosClient()
  if (!saved || !client) throw new Error('no full drive grant')
  if (!forceRefresh && Date.now() < saved.expiry_date - 60_000) {
    access = saved.access_token
    accessUntil = saved.expiry_date
    return access
  }
  forceRefresh = false
  const next = await refreshTokens(client, saved)
  writeGrant(next)
  access = next.access_token
  accessUntil = next.expiry_date
  return access
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function api(path: string, opts: { method?: string; body?: unknown } = {}, attempt = 0): Promise<Record<string, unknown>> {
  const res = await fetch(`https://www.googleapis.com/drive/v3/${path}`, {
    method: opts.method ?? 'GET',
    headers: { authorization: `Bearer ${await token()}`, ...(opts.body ? { 'content-type': 'application/json' } : {}) },
    body: opts.body ? JSON.stringify(opts.body) : undefined
  })
  if (res.status === 401 && attempt < 1) {
    await res.text().catch(() => '')
    accessUntil = 0
    forceRefresh = true
    return api(path, opts, attempt + 1)
  }
  if ((res.status === 403 || res.status === 429) && attempt < 6) {
    const text = await res.text()
    if (/rateLimit|RATE_LIMIT|Quota exceeded|userRateLimit/i.test(text)) {
      await sleep(20_000 + attempt * 10_000)
      return api(path, opts, attempt + 1)
    }
    throw new Error(`${res.status}`)
  }
  if (!res.ok) throw new Error(`${res.status}`)
  if (res.status === 204) return {}
  return res.json() as Promise<Record<string, unknown>>
}

export function fullDriveAvailable(): boolean {
  return !!readGrant()
}

/** The saved full-Drive sign-in, for storing on each Photos connection. */
export function fullDriveGrant(userData?: string): OAuthTokens | null {
  return readGrant(userData)
}

export function fullDriveAccount(userData?: string): string | null {
  try {
    const j = JSON.parse(readFileSync(fullDriveTokenPath(userData), 'utf8')) as { email?: string }
    return j.email?.toLowerCase() || null
  } catch {
    return null
  }
}

/** Creates each folder under `rootId`. Returns the last folder id. */
export async function ensureOwnedDir(rootId: string, dir: string): Promise<string | null> {
  if (!fullDriveAvailable()) return null
  let parent = rootId
  let acc = ''
  for (const name of dir.split('/').filter(Boolean)) {
    acc = acc ? `${acc}/${name}` : name
    const key = `${rootId}:${acc}`
    let next = folders.get(key)
    if (!next) {
      const here = parent
      next = (async () => {
        const q = `'${here}' in parents and name = '${name.replace(/'/g, "\\'")}' and mimeType = 'application/vnd.google-apps.folder' and trashed = false`
        const list = await api(`files?q=${encodeURIComponent(q)}&fields=files(id)&pageSize=5&supportsAllDrives=true&includeItemsFromAllDrives=true`)
        const files = list.files as { id: string }[] | undefined
        if (files?.[0]?.id) return files[0].id
        const created = await api('files?supportsAllDrives=true&fields=id', {
          method: 'POST',
          body: { name, mimeType: 'application/vnd.google-apps.folder', parents: [here] }
        })
        return String(created.id)
      })()
      folders.set(key, next)
    }
    parent = await next
  }
  return parent
}

/** Moves a file the app is not allowed to touch. True when it is already in `parentId`. */
export async function moveOwnedFile(fileId: string, parentId: string): Promise<boolean> {
  if (!fullDriveAvailable()) return false
  const meta = await api(`files/${encodeURIComponent(fileId)}?fields=id,parents&supportsAllDrives=true`)
  const parents = meta.parents as string[] | undefined
  const old = parents?.[0]
  if (!old || old === parentId) return true
  await api(`files/${encodeURIComponent(fileId)}?addParents=${encodeURIComponent(parentId)}&removeParents=${encodeURIComponent(old)}&supportsAllDrives=true&fields=id`, { method: 'PATCH' })
  return true
}
