import { app, safeStorage, shell } from 'electron'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { CloudError, toCloudError } from './errors'
import { QuotaGovernor } from './quota'
import { TokenStore } from './tokenStore'
import { authorize, GoogleAuth, loadClient, revokeToken, type OAuthClient } from './google/oauth'
import { GoogleDriveProvider } from './google/driveProvider'
import { SCOPE_FILE, SCOPE_READONLY } from './google/fields'
import { connectionRow, connectionRows, deleteConnection, insertConnection, patchConnection, setPriorities, toConnection } from './connections'
import { getSettings, setCloudSettings } from '../settings'
import type { AccountInfo, CloudProvider } from './provider'
import type { CloudConnection, CloudEvent, DriveFolder, PendingConnection } from '../../shared/cloudContract'

let emitFn: (ev: CloudEvent) => void = () => undefined
let governor: QuotaGovernor | null = null
let tokens: TokenStore | null = null
const providers = new Map<number, CloudProvider>()
const pending = new Map<string, { provider: CloudProvider; auth: GoogleAuth; account: AccountInfo; expires: number }>()

export const emitCloud = (ev: CloudEvent): void => emitFn(ev)

export function initCloud(emit: (ev: CloudEvent) => void): void {
  emitFn = emit
  getGovernor()
}

export function getGovernor(): QuotaGovernor {
  governor ??= new QuotaGovernor(
    {
      ceiling: () => getSettings().cloud.quotaDailyCeiling,
      load: () => ({ used: getSettings().cloud.quotaUsed, day: getSettings().cloud.quotaDay }),
      save: (used, day) => setCloudSettings({ quotaUsed: used, quotaDay: day })
    },
    { onChange: (state) => emitCloud({ type: 'quota-warning', state }) }
  )
  return governor
}

function tokenStore(): TokenStore {
  tokens ??= new TokenStore(join(app.getPath('userData'), 'cloud-tokens'), safeStorage)
  return tokens
}

function oauthClient(): OAuthClient {
  const c = loadClient(app.getPath('userData'))
  if (!c) throw new CloudError('E_NO_CLIENT', `Google sign-in is not configured. Place your Desktop OAuth client file at ${join(app.getPath('userData'), 'google-oauth-client.json')}.`)
  return c
}

const open = (url: string): Promise<void> => shell.openExternal(url)

function markReauth(connectionId: number): void {
  const row = connectionRow(connectionId)
  if (!row || row.status === 'reauth_required') return
  patchConnection(connectionId, { status: 'reauth_required', last_error: 'Access was revoked or expired. Reconnect this account.' })
  providers.delete(connectionId)
  emitCloud({ type: 'connection-status', connectionId, status: 'reauth_required' })
}

/** Test and developer hook: back a connection with any provider implementation. */
export function registerProvider(connectionId: number, p: CloudProvider): void {
  providers.set(connectionId, p)
}

export function providerFor(connectionId: number): CloudProvider {
  const hit = providers.get(connectionId)
  if (hit) return hit
  const row = connectionRow(connectionId)
  if (!row) throw new CloudError('E_NOT_FOUND', 'Unknown cloud connection')
  if (row.status === 'reauth_required') throw new CloudError('E_REAUTH_REQUIRED', 'Reconnect this account')
  const auth = new GoogleAuth(connectionId, tokenStore(), oauthClient(), () => markReauth(connectionId))
  const p = new GoogleDriveProvider(connectionId, auth, getGovernor())
  providers.set(connectionId, p)
  return p
}

const scopesFor = (catalog: boolean): string[] => (catalog ? [SCOPE_READONLY, SCOPE_FILE] : [SCOPE_READONLY])

/** Step 1: browser sign-in. Tokens are held under a pending key until a folder is chosen. */
export async function connect(opts: { catalog?: boolean; reconnectId?: number } = {}): Promise<PendingConnection> {
  tokenStore().assertAvailable()
  const client = oauthClient()
  const reconnect = opts.reconnectId ? connectionRow(opts.reconnectId) : undefined
  const catalog = opts.catalog ?? !!reconnect?.catalog_enabled
  const t = await authorize(client, scopesFor(catalog), open, { loginHint: reconnect?.account_email })
  const pendingId = `pending-${randomUUID()}`
  await tokenStore().save(pendingId, t)
  const auth = new GoogleAuth(pendingId, tokenStore(), client, () => undefined)
  const provider = new GoogleDriveProvider(0, auth, getGovernor())
  let account: AccountInfo
  try {
    account = await provider.getAccount()
  } catch (e) {
    await tokenStore().remove(pendingId)
    throw toCloudError(e)
  }
  if (reconnect) {
    if (reconnect.account_id !== account.accountId) {
      await tokenStore().remove(pendingId)
      throw new CloudError('E_FORBIDDEN', `Signed in as ${account.email}, but this connection belongs to ${reconnect.account_email}.`)
    }
    await tokenStore().move(pendingId, reconnect.id)
    patchConnection(reconnect.id, { status: 'active', last_error: null })
    providers.delete(reconnect.id)
    emitCloud({ type: 'connection-status', connectionId: reconnect.id, status: 'active' })
    return { pendingId: '', accountEmail: account.email, displayName: account.displayName }
  }
  pending.set(pendingId, { provider, auth, account, expires: Date.now() + 30 * 60_000 })
  return { pendingId, accountEmail: account.email, displayName: account.displayName }
}

export async function pickFolder(target: { pendingId?: string; connectionId?: number }, parentId: string | null): Promise<DriveFolder[]> {
  const p = target.pendingId ? pending.get(target.pendingId)?.provider : target.connectionId ? providerFor(target.connectionId) : undefined
  if (!p) throw new CloudError('E_NOT_FOUND', 'Sign-in expired. Connect again.')
  return p.listFolders(parentId)
}

/** Step 2: the chosen folder becomes the connection root. */
export async function finishConnect(a: { pendingId: string; folderId: string; folderPath: string; catalogEnabled: boolean }): Promise<CloudConnection> {
  const p = pending.get(a.pendingId)
  if (!p || p.expires < Date.now()) throw new CloudError('E_NOT_FOUND', 'Sign-in expired. Connect again.')
  const id = insertConnection({
    provider: 'google-drive',
    accountEmail: p.account.email,
    accountId: p.account.accountId,
    displayName: p.account.displayName,
    rootFolderId: a.folderId || 'root',
    rootFolderPath: a.folderPath || 'My Drive',
    catalogEnabled: a.catalogEnabled
  })
  await tokenStore().move(a.pendingId, id)
  pending.delete(a.pendingId)
  providers.delete(id)
  const row = connectionRow(id)!
  emitCloud({ type: 'connection-status', connectionId: id, status: row.status })
  return toConnection(row)
}

export async function cancelPending(pendingId: string): Promise<void> {
  pending.delete(pendingId)
  await tokenStore().remove(pendingId)
}

export const listConnections = (): CloudConnection[] => connectionRows().map(toConnection)

export async function removeConnection(id: number): Promise<number[]> {
  const t = await tokenStore().load(id).catch(() => null)
  if (t) await revokeToken(t.refresh_token)
  await tokenStore().remove(id)
  providers.delete(id)
  return deleteConnection(id)
}

export async function updateConnection(id: number, patch: { catalogEnabled?: boolean; order?: number[]; status?: 'active' | 'paused' }): Promise<CloudConnection | null> {
  if (patch.order) setPriorities(patch.order)
  const row = connectionRow(id)
  if (!row) return null
  if (patch.status) patchConnection(id, { status: patch.status })
  if (patch.catalogEnabled !== undefined) {
    if (patch.catalogEnabled) {
      const scopes = (await tokenStore().load(id))?.scope ?? ''
      if (!scopes.includes(SCOPE_FILE)) {
        patchConnection(id, { catalog_enabled: 1 })
        await connect({ catalog: true, reconnectId: id })
      }
    }
    patchConnection(id, { catalog_enabled: patch.catalogEnabled ? 1 : 0 })
  }
  return toConnection(connectionRow(id)!)
}

export async function shutdownCloud(): Promise<void> {
  governor?.flush()
  for (const id of pending.keys()) await tokenStore().remove(id).catch(() => undefined)
  pending.clear()
}
