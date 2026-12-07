import { createHash, randomBytes } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { CloudError, fromHttp, toCloudError } from '../errors'
import type { OAuthTokens, TokenStore } from '../tokenStore'

export interface OAuthClient {
  clientId: string
  /** Google issues a non-confidential secret to Desktop clients and requires it alongside PKCE. */
  clientSecret?: string
  authUri: string
  tokenUri: string
}

export const CLIENT_FILE = 'google-oauth-client.json'

/** The client config lives outside the repo: `userData/google-oauth-client.json` or `PHOTOS_GOOGLE_CLIENT`. */
export function loadClient(userData: string): OAuthClient | null {
  const path = process.env.PHOTOS_GOOGLE_CLIENT ?? join(userData, CLIENT_FILE)
  if (!existsSync(path)) return null
  try {
    const j = JSON.parse(readFileSync(path, 'utf8')) as Record<string, Record<string, string>>
    const c = j.installed ?? j.web ?? (j as unknown as Record<string, string>)
    if (!c.client_id) return null
    return {
      clientId: c.client_id,
      clientSecret: c.client_secret,
      authUri: c.auth_uri ?? 'https://accounts.google.com/o/oauth2/v2/auth',
      tokenUri: c.token_uri ?? 'https://oauth2.googleapis.com/token'
    }
  } catch {
    return null
  }
}

const b64url = (b: Buffer): string => b.toString('base64url')

export function pkcePair(): { verifier: string; challenge: string } {
  const verifier = b64url(randomBytes(64))
  return { verifier, challenge: b64url(createHash('sha256').update(verifier).digest()) }
}

const DONE_PAGE = `<!doctype html><meta charset="utf-8"><title>Photos</title>
<body style="font:15px -apple-system,Segoe UI,sans-serif;display:grid;place-items:center;height:90vh;color:#222">
<div style="text-align:center"><h2>%TITLE%</h2><p>You can close this tab and return to Photos.</p></div></body>`

async function postForm(url: string, form: Record<string, string>): Promise<Record<string, unknown>> {
  let res: Response
  try {
    res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(form) })
  } catch (e) {
    throw toCloudError(e)
  }
  const text = await res.text()
  if (!res.ok) throw fromHttp(res.status, text)
  return JSON.parse(text) as Record<string, unknown>
}

/**
 * Desktop loopback flow: the system browser signs in, Google redirects to a one-shot server on 127.0.0.1, and the
 * code is exchanged with the PKCE verifier. The server is closed as soon as the redirect arrives.
 */
export async function authorize(
  client: OAuthClient,
  scopes: string[],
  openExternal: (url: string) => Promise<void>,
  opts: { signal?: AbortSignal; timeoutMs?: number; loginHint?: string } = {}
): Promise<OAuthTokens> {
  const { verifier, challenge } = pkcePair()
  const state = b64url(randomBytes(16))
  let server: Server | null = null
  const close = (): void => { server?.close(); server?.closeAllConnections?.(); server = null }

  try {
    const { code, redirectUri } = await new Promise<{ code: string; redirectUri: string }>((resolve, reject) => {
      let redirectUri = ''
      const timer = setTimeout(() => reject(new CloudError('E_INTERRUPTED', 'Sign-in timed out')), opts.timeoutMs ?? 5 * 60_000)
      opts.signal?.addEventListener('abort', () => { clearTimeout(timer); reject(new CloudError('E_INTERRUPTED', 'Sign-in cancelled')) }, { once: true })
      server = createServer((req, res) => {
        const u = new URL(req.url ?? '/', redirectUri)
        if (u.pathname !== '/') { res.writeHead(404).end(); return }
        const err = u.searchParams.get('error')
        const ok = !err && u.searchParams.get('state') === state && !!u.searchParams.get('code')
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', connection: 'close' })
        res.end(DONE_PAGE.replace('%TITLE%', ok ? 'Google Drive connected' : 'Sign-in was not completed'))
        clearTimeout(timer)
        if (ok) resolve({ code: u.searchParams.get('code')!, redirectUri })
        else reject(new CloudError(err === 'access_denied' ? 'E_FORBIDDEN' : 'E_INTERRUPTED', err ?? 'Sign-in state mismatch'))
      })
      server.on('error', (e) => { clearTimeout(timer); reject(toCloudError(e)) })
      server.listen(0, '127.0.0.1', () => {
        const addr = server!.address()
        if (!addr || typeof addr === 'string') return reject(new CloudError('E_UNKNOWN', 'loopback server failed'))
        redirectUri = `http://127.0.0.1:${addr.port}`
        const url = new URL(client.authUri)
        url.search = new URLSearchParams({
          client_id: client.clientId,
          redirect_uri: redirectUri,
          response_type: 'code',
          scope: scopes.join(' '),
          code_challenge: challenge,
          code_challenge_method: 'S256',
          state,
          access_type: 'offline',
          prompt: 'consent select_account',
          ...(opts.loginHint ? { login_hint: opts.loginHint } : {})
        }).toString()
        openExternal(url.toString()).catch((e) => { clearTimeout(timer); reject(toCloudError(e)) })
      })
    })
    close()
    const j = await postForm(client.tokenUri, {
      code,
      client_id: client.clientId,
      ...(client.clientSecret ? { client_secret: client.clientSecret } : {}),
      code_verifier: verifier,
      grant_type: 'authorization_code',
      redirect_uri: redirectUri
    })
    if (!j.refresh_token) throw new CloudError('E_UNKNOWN', 'Google did not return a refresh token')
    return {
      access_token: String(j.access_token),
      refresh_token: String(j.refresh_token),
      expiry_date: Date.now() + Number(j.expires_in ?? 3600) * 1000,
      scope: String(j.scope ?? scopes.join(' '))
    }
  } finally {
    close()
  }
}

export async function refreshTokens(client: OAuthClient, t: OAuthTokens): Promise<OAuthTokens> {
  const j = await postForm(client.tokenUri, {
    client_id: client.clientId,
    ...(client.clientSecret ? { client_secret: client.clientSecret } : {}),
    refresh_token: t.refresh_token,
    grant_type: 'refresh_token'
  })
  return {
    access_token: String(j.access_token),
    refresh_token: j.refresh_token ? String(j.refresh_token) : t.refresh_token,
    expiry_date: Date.now() + Number(j.expires_in ?? 3600) * 1000,
    scope: String(j.scope ?? t.scope)
  }
}

export async function revokeToken(token: string): Promise<void> {
  await fetch(`https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(token)}`, { method: 'POST' }).catch(() => undefined)
}

const refreshing = new Map<string, Promise<string>>()
const REFRESH_MARGIN = 5 * 60_000

/** Hands out access tokens for one account, refreshing early and at most once at a time. */
export class GoogleAuth {
  constructor(
    public key: string | number,
    private readonly store: TokenStore,
    private readonly client: OAuthClient,
    private readonly onReauth: () => void,
    private readonly refresh: typeof refreshTokens = refreshTokens
  ) {}

  async getAccessToken(force = false): Promise<string> {
    const k = String(this.key)
    const inflight = refreshing.get(k)
    if (inflight) return inflight
    const t = await this.store.load(this.key)
    if (!t) {
      this.onReauth()
      throw new CloudError('E_REAUTH_REQUIRED', 'No saved sign-in for this account')
    }
    if (!force && t.expiry_date - Date.now() > REFRESH_MARGIN) return t.access_token
    const joined = refreshing.get(k)
    if (joined) return joined
    const p = (async () => {
      try {
        const next = await this.refresh(this.client, t)
        await this.store.save(this.key, next)
        return next.access_token
      } catch (e) {
        const ce = toCloudError(e)
        if (ce.code === 'E_REAUTH_REQUIRED') this.onReauth()
        throw ce
      } finally {
        refreshing.delete(k)
      }
    })()
    refreshing.set(k, p)
    return p
  }

  async scopes(): Promise<string> {
    return (await this.store.load(this.key))?.scope ?? ''
  }
}
