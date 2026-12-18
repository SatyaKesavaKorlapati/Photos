import { app, net, safeStorage, shell } from 'electron'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { CloudError, toCloudError } from './errors'
import { QuotaGovernor } from './quota'
import { TokenStore } from './tokenStore'
import { authorize, GoogleAuth, loadClient, revokeToken, type OAuthClient } from './google/oauth'
import { GoogleDriveProvider } from './google/driveProvider'
import { fullDriveAccount, fullDriveGrant } from './google/fullDrive'
import { SCOPE_FILE, SCOPE_FULL, SCOPE_READONLY } from './google/fields'
import { connectionRow, connectionRows, deleteConnection, insertConnection, patchConnection, setPriorities, toConnection } from './connections'
import { getSettings, setCloudSettings } from '../settings'
import type { AccountInfo, CloudProvider } from './provider'
import { Indexer } from '../services/indexer'
import { linkLocalCopies } from '../services/localLink'
import { hydrateThumb, initThumbnails, rememberLinks, warmThumbs } from '../services/thumbnails'
import { cachePath, getCacheRoot, getRenderRow, invalidateCache, setCloudRenderHooks } from '../render'
import { cacheFileFor, cachedCopy, initDownloader, materialize } from '../services/downloader'
import { CacheManager } from '../services/cacheManager'
import { OperationQueue, type OperationHandler } from '../services/operationQueue'
import { initOffload } from '../services/offloadService'
import { assetHandlers, keepOffline, type AssetActionDeps } from './assetActions'
import { catalogFingerprint, syncCatalog, type CatalogDeps, type SyncResult } from '../services/catalogSync'
import { getDb } from '../db'
import { serveCloudRange } from '../services/rangeProxy'
import { sourcesFor, sourcesForFile, type SourceRow } from './sources'
import { isCloudPath, parseCloudPath } from './paths'
import type { CacheStats, CloudConnection, CloudEvent, DriveFolder, IndexProgress, OperationKind, PendingConnection } from '../../shared/cloudContract'

let emitFn: (ev: CloudEvent) => void = () => undefined
let governor: QuotaGovernor | null = null
let tokens: TokenStore | null = null
const providers = new Map<number, CloudProvider>()
const pending = new Map<string, { provider: CloudProvider; auth: GoogleAuth; account: AccountInfo; expires: number }>()

export const emitCloud = (ev: CloudEvent): void => emitFn(ev)

export function initCloud(emit: (ev: CloudEvent) => void): void {
  emitFn = emit
  getGovernor()
  initThumbnails({ provider: providerFor, thumbPath: (id) => cachePath('thumbs', id), conserve: () => getGovernor().state().conserveMode })
  const cache = getCache()
  initDownloader({
    provider: providerFor,
    cacheRoot: getCacheRoot,
    emit: emitCloud,
    onCached: (f) => cache.record(f),
    onHit: (id, variant) => cache.touch(id, variant),
    reserve: (bytes) => cache.reserve(bytes),
    onFallback: recordFallback
  })
  setCloudRenderHooks({ thumb: hydrateThumb, materialize: (path, id) => materialize(path, id) })
  initOffload({ provider: providerFor, thumbPath: (id) => cachePath('thumbs', id), emit: emitCloud })
  const q = getQueue()
  void q.recover().finally(() => {
    q.prune()
    q.start()
    setTimeout(() => void cache.reconcile().catch(() => undefined), 10_000).unref()
  })
}

// ---- operation queue ----
let queue: OperationQueue | null = null
let probe: { at: number; ok: boolean } | null = null

/** Network check before each queue batch: the OS view, then one authenticated call, cached for 60 s. */
async function onlineProbe(): Promise<boolean> {
  if (!net.isOnline()) return false
  if (probe && Date.now() - probe.at < 60_000) return probe.ok
  const c = connectionRows().find((r) => r.status === 'active')
  if (!c) return true
  const r = await providerFor(c.id).testConnection().catch(() => ({ ok: false, error: undefined }))
  const ok = r.ok || (!!r.error && r.error.code !== 'E_OFFLINE')
  probe = { at: Date.now(), ok }
  return ok
}

export function getQueue(): OperationQueue {
  queue ??= new OperationQueue({ handlers: operationHandlers(), online: onlineProbe, emit: emitCloud, cacheRoot: getCacheRoot })
  return queue
}

export const actionDeps: AssetActionDeps = { queue: () => getQueue(), cache: () => getCache(), materialize, emit: (ev) => emitCloud(ev) }

export const conflictDeps = { ...actionDeps, thumbPath: (id: number) => cachePath('thumbs', id), invalidate: invalidateCache }

/** Opens the asset's file in the Drive web UI, from the highest-priority account that has it. */
export async function showInDrive(assetId: number): Promise<void> {
  const s = sourcesFor(assetId, ['primary']).find((x) => x.status === 'active') ?? sourcesFor(assetId, ['primary'])[0]
  if (!s) throw new CloudError('E_NOT_FOUND', 'This item is not in a connected Drive')
  await shell.openExternal(providerFor(s.connectionId).webLink(s.fileId))
}

export function isDownloading(assetId: number): boolean {
  return !!getDb().prepare("SELECT 1 FROM cloud_operations WHERE asset_id = ? AND status = 'in_flight' AND operation IN ('DOWNLOAD_FULL', 'KEEP_OFFLINE')").get(assetId)
}

function operationHandlers(): Partial<Record<OperationKind, OperationHandler>> {
  return {
    ...assetHandlers(actionDeps),
    DOWNLOAD_FULL: async (op, ctx) => {
      if (!op.asset_id) return
      const r = getRenderRow(op.asset_id)
      if (!r) return
      for (const p of [r.original_path, r.live_path]) {
        if (isCloudPath(p)) await materialize(p!, op.asset_id, { signal: ctx.signal, operationId: op.id, onProgress: ctx.progress })
      }
      emitCloud({ type: 'asset-state-changed', assetIds: [op.asset_id] })
    }
  }
}

// ---- portable catalog ----
const catalogRuns = new Map<number, Promise<SyncResult>>()
const lastCatalogRun = new Map<number, number>()

function catalogDeps(): CatalogDeps {
  return {
    machineId: getSettings().cloud.machineId,
    seen: (id) => getSettings().cloud.catalogSeen[String(id)] ?? 0,
    setSeen: (id, at) => setCloudSettings({ catalogSeen: { ...getSettings().cloud.catalogSeen, [String(id)]: at } }),
    emit: emitCloud,
    thumbPath: (id) => cachePath('thumbs', id),
    sidecarPath: (fileId, name) => cacheFileFor(getCacheRoot(), fileId, name),
    onSidecar: (assetId, filePath, bytes) => getCache().record({ assetId, variant: 'sidecar', filePath, bytes }),
    onKeepOffline: (ids) => void keepOffline(actionDeps, ids, true)
  }
}

/** Runs one catalog round for a connection; concurrent requests share it. */
export function runCatalog(connectionId: number, direction: 'push' | 'pull' | 'auto' | 'check'): Promise<SyncResult> {
  const busy = catalogRuns.get(connectionId)
  if (busy) return busy
  const row = connectionRow(connectionId)
  if (!row) return Promise.reject(new CloudError('E_NOT_FOUND', 'Unknown cloud connection'))
  const job = syncCatalog(row, providerFor(connectionId), direction, catalogDeps())
    .then((r) => {
      lastCatalogRun.set(connectionId, Date.now())
      if (r.pushed) setCloudSettings({ catalogFp: { ...getSettings().cloud.catalogFp, [String(connectionId)]: catalogFingerprint(connectionId) } })
      if (r.pulled && (r.pulled.added || r.pulled.merged)) {
        emitCloud({ type: 'asset-state-changed', assetIds: r.pulled.assetIds.slice(0, 5000) })
        hooks.libraryChanged()
      }
      return r
    })
    .catch((e) => {
      const ce = toCloudError(e)
      if (ce.code === 'E_REAUTH_REQUIRED') markReauth(connectionId)
      throw ce
    })
    .finally(() => catalogRuns.delete(connectionId))
  catalogRuns.set(connectionId, job)
  return job
}

const catalogDirty = (id: number): boolean => getSettings().cloud.catalogFp[String(id)] !== catalogFingerprint(id)

/** Hourly: write when this library changed, otherwise only look for another machine's newer catalog. */
function catalogTick(): void {
  for (const c of connectionRows()) {
    if (c.status !== 'active' || catalogRuns.has(c.id)) continue
    if (Date.now() - (lastCatalogRun.get(c.id) ?? 0) < 60 * 60_000) continue
    void runCatalog(c.id, c.catalog_enabled && catalogDirty(c.id) ? 'auto' : 'check').catch(() => undefined)
  }
}

/** On a clean exit: write catalogs that have unsaved changes, giving up after `timeoutMs`. */
export async function flushCatalogs(timeoutMs: number): Promise<void> {
  const dirty = connectionRows().filter((c) => c.status === 'active' && c.catalog_enabled && catalogDirty(c.id))
  if (!dirty.length) return
  await Promise.race([
    Promise.allSettled(dirty.map((c) => runCatalog(c.id, 'auto'))),
    new Promise((r) => setTimeout(r, timeoutMs))
  ])
}

export const needsCatalogFlush = (): boolean => connectionRows().some((c) => c.status === 'active' && c.catalog_enabled && catalogDirty(c.id))

/** Queues full-resolution downloads so the items open instantly and offline. */
export function downloadOriginals(assetIds: number[]): number {
  const ids = (getDb().prepare(`SELECT id FROM assets WHERE id IN (${assetIds.map(() => '?').join(',') || 'NULL'}) AND local_present = 0`).all(...assetIds) as { id: number }[]).map((r) => r.id)
  for (const id of ids) getQueue().enqueue('DOWNLOAD_FULL', { assetId: id, priority: 30 })
  return ids.length
}

let cache: CacheManager | null = null
export function getCache(): CacheManager {
  cache ??= new CacheManager({ root: getCacheRoot, cap: () => getSettings().cloud.cacheCapBytes })
  return cache
}

const CACHE_CAP_RANGE = [2 * 2 ** 30, 50 * 2 ** 30]
export async function setCacheCap(bytes: number): Promise<CacheStats> {
  const cap = Math.min(CACHE_CAP_RANGE[1], Math.max(CACHE_CAP_RANGE[0], Math.round(bytes) || CACHE_CAP_RANGE[0]))
  setCloudSettings({ cacheCapBytes: cap })
  await getCache().setCap(cap)
  return getCache().stats()
}

/** Streams a cloud video: a cached copy when there is one, else an HTTP range proxy to Drive. */
export async function cloudVideoResponse(req: Request, assetId: number, path: string): Promise<Response | string> {
  const local = cachedCopy(path, assetId)
  if (local) return local
  const ref = parseCloudPath(path)
  if (!ref) throw new CloudError('E_NOT_FOUND', 'Not a cloud file')
  return serveCloudRange(req, assetId, sourcesForFile(ref.connectionId, ref.fileId), { provider: providerFor, onFallback: recordFallback })
}

const fallbacks = new Map<number, number>()
/** A copy in one account was gone or over quota and another account served it. Counted per failing account. */
function recordFallback(from: SourceRow, code: string): void {
  fallbacks.set(from.connectionId, (fallbacks.get(from.connectionId) ?? 0) + 1)
  console.warn(`[cloud] ${from.accountEmail} could not serve ${from.remotePath} (${code}); trying the next account`)
}
export async function openCloudFile(path: string): Promise<void> {
  const ref = parseCloudPath(path)
  if (!ref) return
  const local = cachedCopy(path)
  if (local) {
    shell.showItemInFolder(local)
    return
  }
  await shell.openExternal(providerFor(ref.connectionId).webLink(ref.fileId))
}

export function getGovernor(): QuotaGovernor {
  governor ??= new QuotaGovernor({ onChange: (state) => emitCloud({ type: 'quota-warning', state }) })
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

const scopesFor = (catalog: boolean): string[] => (catalog ? [SCOPE_FULL] : [SCOPE_READONLY])

/** Keeps the full Drive sign-in on every connection for this Google account. */
export async function adoptFullDriveGrant(): Promise<void> {
  const userData = app.getPath('userData')
  const grant = fullDriveGrant(userData)
  const email = fullDriveAccount(userData)
  if (!grant || !email) return
  const emails = new Set(
    connectionRows()
      .filter((r) => r.account_email.toLowerCase() === email)
      .map((r) => r.id)
  )
  for (const id of emails) {
    await tokenStore().save(id, grant)
    providers.delete(id)
  }
}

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

/** Another folder on an account that is already signed in. Reuses that account's token; no second browser login. */
export async function addFolder(connectionId: number): Promise<PendingConnection> {
  const row = connectionRow(connectionId)
  if (!row) throw new CloudError('E_NOT_FOUND', 'Unknown cloud connection')
  if (row.status === 'reauth_required') throw new CloudError('E_REAUTH_REQUIRED', 'Reconnect this account before adding a folder.')
  const t = await tokenStore().load(connectionId)
  if (!t) throw new CloudError('E_REAUTH_REQUIRED', 'Reconnect this account before adding a folder.')
  const pendingId = `pending-${randomUUID()}`
  await tokenStore().save(pendingId, t)
  const auth = new GoogleAuth(pendingId, tokenStore(), oauthClient(), () => undefined)
  const provider = new GoogleDriveProvider(0, auth, getGovernor())
  let account: AccountInfo
  try {
    account = await provider.getAccount()
  } catch (e) {
    await tokenStore().remove(pendingId)
    throw toCloudError(e)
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
  running.get(id)?.abort.abort()
  const t = await tokenStore().load(id).catch(() => null)
  // A second folder on the same account keeps a copy of this refresh token. Revoking it would sign that folder out too.
  let shared = false
  if (t) {
    for (const row of connectionRows()) {
      if (row.id === id) continue
      const other = await tokenStore().load(row.id).catch(() => null)
      if (other?.refresh_token && other.refresh_token === t.refresh_token) { shared = true; break }
    }
  }
  if (t && !shared) await revokeToken(t.refresh_token)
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
      if (!scopes.includes(SCOPE_FILE) && !scopes.includes(SCOPE_FULL)) {
        patchConnection(id, { catalog_enabled: 1 })
        await connect({ catalog: true, reconnectId: id })
      }
    }
    patchConnection(id, { catalog_enabled: patch.catalogEnabled ? 1 : 0 })
  }
  return toConnection(connectionRow(id)!)
}

// ---- indexing ----
const jobs = new Map<string, IndexProgress>()
const running = new Map<number, { jobId: string; abort: AbortController }>()
let hooks: { libraryChanged(): void; appActive(): boolean } = { libraryChanged: () => undefined, appActive: () => true }

export function setCloudHooks(h: Partial<typeof hooks>): void {
  hooks = { ...hooks, ...h }
}

export function startIndex(connectionId: number, mode: 'full' | 'incremental'): { jobId: string } {
  const busy = running.get(connectionId)
  if (busy) return { jobId: busy.jobId }
  const row = connectionRow(connectionId)
  if (!row) throw new CloudError('E_NOT_FOUND', 'Unknown cloud connection')
  const provider = providerFor(connectionId)
  const abort = new AbortController()
  const ix = new Indexer(row, provider, mode, {
    signal: abort.signal,
    onProgress: (p) => {
      jobs.set(p.jobId, p)
      emitCloud({ type: 'index-progress', progress: p })
    },
    onBatch: (ids) => {
      if (ids.length) emitCloud({ type: 'asset-state-changed', assetIds: ids })
      hooks.libraryChanged()
    },
    onFiles: rememberLinks
  })
  const jobId = ix.progress.jobId
  jobs.set(jobId, { ...ix.progress })
  running.set(connectionId, { jobId, abort })
  // First contact on this computer: an existing .photosapp catalog makes the library browsable before the Drive walk.
  const restore = mode === 'full' && !row.last_indexed_at
    ? runCatalog(connectionId, 'pull').then(() => undefined, () => undefined)
    : Promise.resolve()
  restore.then(() => ix.run())
    .then(async (r) => {
      patchConnection(connectionId, { changes_page_token: r.pageToken, last_indexed_at: Date.now(), last_error: null, ...(row.status === 'error' ? { status: 'active' } : {}) })
      await linkLocalCopies().catch(() => 0)
      hooks.libraryChanged()
      afterIndex?.(connectionId, ix.touchedIds())
      warmThumbs().then((n) => n && hooks.libraryChanged()).catch(() => undefined)
    })
    .catch((e: CloudError) => {
      if (e.code === 'E_REAUTH_REQUIRED') markReauth(connectionId)
      else if (e.code !== 'E_INTERRUPTED' && e.code !== 'E_OFFLINE' && e.code !== 'E_QUOTA_EXCEEDED') {
        patchConnection(connectionId, { status: 'error', last_error: e.message })
        emitCloud({ type: 'connection-status', connectionId, status: 'error', error: e.message })
      }
    })
    .finally(() => running.delete(connectionId))
  return { jobId }
}

let afterIndex: ((connectionId: number, assetIds: number[]) => void) | null = null
export const onIndexed = (fn: typeof afterIndex): void => { afterIndex = fn }

export const indexProgress = (jobId: string): IndexProgress | null => jobs.get(jobId) ?? null

let pollTimer: NodeJS.Timeout | null = null
let hiddenSince: number | null = null

/** Incremental sync every `pollMinutes` while the app is in use; hourly in conserve mode; paused after 30 min hidden. */
export function startPolling(): void {
  if (pollTimer) return
  pollTimer = setInterval(() => {
    const active = hooks.appActive()
    if (active) hiddenSince = null
    else hiddenSince ??= Date.now()
    if (hiddenSince && Date.now() - hiddenSince > 30 * 60_000) return
    const q = getGovernor().state()
    if (q.blocked) return
    const every = (q.conserveMode ? 60 : getSettings().cloud.pollMinutes) * 60_000
    for (const c of connectionRows()) {
      if (c.status !== 'active' || running.has(c.id)) continue
      if (Date.now() - (c.last_indexed_at ?? 0) < every) continue
      try {
        startIndex(c.id, c.changes_page_token ? 'incremental' : 'full')
      } catch { /* surfaced through connection status */ }
    }
    catalogTick()
  }, 60_000)
  pollTimer.unref?.()
}

export async function shutdownCloud(): Promise<void> {
  if (pollTimer) clearInterval(pollTimer)
  for (const r of running.values()) r.abort.abort()
  cache?.flush()
  queue?.stop()
  for (const id of pending.keys()) await tokenStore().remove(id).catch(() => undefined)
  pending.clear()
}
