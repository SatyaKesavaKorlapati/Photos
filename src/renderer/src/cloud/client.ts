import { useEffect, useSyncExternalStore } from 'react'
import { api } from '../api'
import {
  CLOUD,
  type AssetCloudStatus, type CacheStats, type CatalogDirection, type CloudConnection, type CloudErrorCode, type CloudEvent,
  type CloudSummary, type DriveFolder, type IndexProgress, type OffloadPlan, type OffloadPreset, type OffloadResult, type OperationView,
  type PendingConnection, type QuotaState
} from '../../../shared/cloudContract'

export class CloudUiError extends Error {
  constructor(readonly code: CloudErrorCode, message: string) {
    super(message)
  }
}

/** Main-process errors arrive as "Error invoking remote method 'x': Error: CODE|message". */
function parse(e: unknown): CloudUiError {
  const raw = e instanceof Error ? e.message : String(e)
  const m = /(E_[A-Z_]+)\|([\s\S]*)$/.exec(raw)
  return m ? new CloudUiError(m[1] as CloudErrorCode, m[2]) : new CloudUiError('E_UNKNOWN', raw)
}

async function call<T>(channel: string, payload?: unknown): Promise<T> {
  try {
    return (await api.cloud.invoke(channel, payload)) as T
  } catch (e) {
    throw parse(e)
  }
}

export const cloud = {
  connect: (o: { catalog?: boolean; reconnectId?: number } = {}) => call<PendingConnection>(CLOUD.connect, o),
  addFolder: (connectionId: number) => call<PendingConnection>(CLOUD.addFolder, { connectionId }),
  pickFolder: (o: { pendingId?: string; connectionId?: number; parentId?: string | null }) => call<DriveFolder[]>(CLOUD.pickFolder, o),
  finishConnect: (o: { pendingId: string; folderId: string; folderPath: string; catalogEnabled: boolean }) => call<CloudConnection | null>(CLOUD.finishConnect, o),
  listConnections: () => call<CloudConnection[]>(CLOUD.listConnections),
  removeConnection: (id: number) => call<number>(CLOUD.removeConnection, { id }),
  updateConnection: (id: number, patch: { catalogEnabled?: boolean; order?: number[]; status?: 'active' | 'paused' }) => call<CloudConnection | null>(CLOUD.updateConnection, { id, ...patch }),
  startIndex: (connectionId: number, mode: 'full' | 'incremental') => call<{ jobId: string }>(CLOUD.startIndex, { connectionId, mode }),
  getIndexProgress: (jobId: string) => call<IndexProgress | null>(CLOUD.getIndexProgress, { jobId }),
  getAssetStatus: (assetIds: number[]) => call<Record<number, AssetCloudStatus>>(CLOUD.getAssetStatus, { assetIds }),
  prefetchThumbs: (assetIds: number[]) => call<void>(CLOUD.prefetchThumbs, { assetIds }),
  keepOffline: (assetIds: number[], enabled: boolean) => call<{ queued: number }>(CLOUD.keepOffline, { assetIds, enabled }),
  removeDownloads: (assetIds: number[]) => call<{ freedBytes: number }>(CLOUD.removeDownloads, { assetIds }),
  getOffloadCandidates: (preset: OffloadPreset, targetBytes?: number, assetIds?: number[]) => call<OffloadPlan>(CLOUD.getOffloadCandidates, { preset, targetBytes, assetIds }),
  freeUpLocalSpace: (assetIds: number[], confirmToken: string) => call<OffloadResult>(CLOUD.freeUpLocalSpace, { assetIds, confirmToken }),
  getCacheStats: () => call<CacheStats>(CLOUD.getCacheStats),
  setCacheCap: (bytes: number) => call<CacheStats>(CLOUD.setCacheCap, { bytes }),
  clearCache: () => call<CacheStats>(CLOUD.clearCache),
  syncCatalog: (connectionId: number, direction: CatalogDirection) =>
    call<{ found: boolean; pushed: boolean; added: number; merged: number }>(CLOUD.syncCatalog, { connectionId, direction }),
  getQuotaState: () => call<QuotaState>(CLOUD.getQuotaState),
  retryOperation: (operationId: number) => call<void>(CLOUD.retryOperation, { operationId }),
  listOperations: () => call<OperationView[]>(CLOUD.listOperations),
  cancelOperation: (operationId: number) => call<void>(CLOUD.cancelOperation, { operationId }),
  downloadOriginals: (assetIds: number[]) => call<{ queued: number }>(CLOUD.downloadOriginals, { assetIds }),
  resolveConflict: (assetId: number, keep: 'local' | 'cloud') => call<void>(CLOUD.resolveConflict, { assetId, keep }),
  verifyAssets: (assetIds: number[]) => call<{ queued: number }>(CLOUD.verifyAssets, { assetIds }),
  showInDrive: (assetId: number) => call<void>(CLOUD.showInDrive, { assetId }),
  summary: () => call<CloudSummary>(CLOUD.summary)
}

export const onCloudEvent = (fn: (ev: CloudEvent) => void): (() => void) => api.on(CLOUD.event, fn)

// ---- shared cloud state: connections, summary and live index progress ----
interface CloudState {
  connections: CloudConnection[]
  summary: CloudSummary | null
  indexing: Record<number, IndexProgress>
  quota: QuotaState | null
  /** False until the first successful connection list. A failed refresh must not look like "nothing is connected". */
  ready: boolean
}

let state: CloudState = { connections: [], summary: null, indexing: {}, quota: null, ready: false }
const subs = new Set<() => void>()
const set = (patch: Partial<CloudState>): void => {
  state = { ...state, ...patch }
  subs.forEach((f) => f())
}

export async function refreshCloud(): Promise<void> {
  try {
    const connections = await cloud.listConnections()
    set({ connections, ready: true })
  } catch { /* keep the folders already on screen */ }
  try {
    const summary = await cloud.summary()
    set({ summary })
  } catch { /* summary is optional */ }
}

let wired = false
function wire(): void {
  if (wired) return
  wired = true
  refreshCloud()
  onCloudEvent((ev) => {
    if (ev.type === 'index-progress') {
      set({ indexing: { ...state.indexing, [ev.progress.connectionId]: ev.progress } })
      if (ev.progress.phase === 'done' || ev.progress.phase === 'error') refreshCloud()
    } else if (ev.type === 'connection-status' || ev.type === 'catalog-sync') {
      refreshCloud()
    } else if (ev.type === 'quota-warning') {
      set({ quota: ev.state })
    } else if (ev.type === 'online' && state.summary) {
      set({ summary: { ...state.summary, online: ev.online } })
    }
  })
}

export function useCloud<T>(pick: (s: CloudState) => T): T {
  useEffect(wire, [])
  return useSyncExternalStore((cb) => { subs.add(cb); return () => subs.delete(cb) }, () => pick(state))
}

export const cloudSnapshot = (): CloudState => state

export const hasCloud = (): boolean => {
  wire()
  return state.connections.length > 0
}
