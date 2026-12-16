import { ipcMain, net } from 'electron'
import { CLOUD, type CatalogDirection, type OffloadPreset } from '../../shared/cloudContract'
import { freeUpLocalSpace, offloadCandidates } from '../services/offloadService'
import { assetStatus, keepOffline, removeDownloads, resolveConflict, verifyAssets } from '../cloud/assetActions'
import { toCloudError } from '../cloud/errors'
import { cloudSummary } from '../cloud/connections'
import * as svc from '../cloud/service'
import { prefetchThumbs } from '../services/thumbnails'

type Handler = (payload: any) => unknown

/** Errors cross the IPC boundary as `CODE|message` so the renderer can map the code to an action. */
function handle(channel: string, fn: Handler): void {
  ipcMain.handle(channel, async (_e, payload) => {
    try {
      return await fn(payload ?? {})
    } catch (e) {
      const ce = toCloudError(e)
      throw new Error(`${ce.code}|${ce.message}`)
    }
  })
}

export interface CloudIpcHooks {
  libraryChanged(): void
}

export function registerCloudIpc(hooks: CloudIpcHooks): void {
  handle(CLOUD.connect, (p: { catalog?: boolean; reconnectId?: number }) => svc.connect(p))
  handle(CLOUD.addFolder, (p: { connectionId: number }) => svc.addFolder(p.connectionId))
  handle(CLOUD.pickFolder, (p: { pendingId?: string; connectionId?: number; parentId?: string | null }) => svc.pickFolder(p, p.parentId ?? null))
  handle(CLOUD.finishConnect, async (p: { pendingId: string; folderId: string; folderPath: string; catalogEnabled: boolean }) => {
    if (!p.folderId) {
      await svc.cancelPending(p.pendingId)
      return null
    }
    return svc.finishConnect(p)
  })
  handle(CLOUD.listConnections, () => svc.listConnections())
  handle(CLOUD.removeConnection, async (p: { id: number }) => {
    const removed = await svc.removeConnection(p.id)
    hooks.libraryChanged()
    return removed.length
  })
  handle(CLOUD.updateConnection, (p: { id: number; catalogEnabled?: boolean; order?: number[]; status?: 'active' | 'paused' }) => svc.updateConnection(p.id, p))
  handle(CLOUD.startIndex, (p: { connectionId: number; mode: 'full' | 'incremental' }) => svc.startIndex(p.connectionId, p.mode))
  handle(CLOUD.getIndexProgress, (p: { jobId: string }) => svc.indexProgress(p.jobId))
  handle(CLOUD.prefetchThumbs, (p: { assetIds: number[] }) => { prefetchThumbs(p.assetIds ?? []) })
  handle(CLOUD.getQuotaState, () => svc.getGovernor().state())
  handle(CLOUD.summary, () => cloudSummary(net.isOnline()))
  handle(CLOUD.getCacheStats, () => svc.getCache().stats())
  handle(CLOUD.setCacheCap, (p: { bytes: number }) => svc.setCacheCap(Number(p.bytes)))
  handle(CLOUD.getOffloadCandidates, (p: { preset: OffloadPreset; targetBytes?: number; assetIds?: number[] }) => offloadCandidates(p.preset, p.targetBytes, p.assetIds))
  handle(CLOUD.freeUpLocalSpace, async (p: { assetIds: number[]; confirmToken: string }) => {
    const r = await freeUpLocalSpace((p.assetIds ?? []).map(Number), String(p.confirmToken ?? ''))
    if (r.offloaded) hooks.libraryChanged()
    return r
  })
  handle(CLOUD.keepOffline, (p: { assetIds: number[]; enabled: boolean }) => keepOffline(svc.actionDeps, (p.assetIds ?? []).map(Number), !!p.enabled))
  handle(CLOUD.removeDownloads, async (p: { assetIds: number[] }) => ({ freedBytes: await removeDownloads(svc.actionDeps, (p.assetIds ?? []).map(Number)) }))
  handle(CLOUD.verifyAssets, (p: { assetIds: number[] }) => verifyAssets(svc.actionDeps, (p.assetIds ?? []).map(Number)))
  handle(CLOUD.getAssetStatus, (p: { assetIds: number[] }) => assetStatus((p.assetIds ?? []).map(Number), svc.isDownloading))
  handle(CLOUD.syncCatalog, async (p: { connectionId: number; direction: CatalogDirection }) => {
    const r = await svc.runCatalog(Number(p.connectionId), p.direction === 'push' || p.direction === 'pull' ? p.direction : 'auto')
    return { found: r.found, pushed: r.pushed, added: r.pulled?.added ?? 0, merged: r.pulled?.merged ?? 0 }
  })
  handle(CLOUD.resolveConflict, async (p: { assetId: number; keep: 'local' | 'cloud' }) => {
    await resolveConflict(svc.conflictDeps, Number(p.assetId), p.keep === 'cloud' ? 'cloud' : 'local')
    hooks.libraryChanged()
  })
  handle(CLOUD.showInDrive, (p: { assetId: number }) => svc.showInDrive(Number(p.assetId)))
  handle(CLOUD.listOperations, () => svc.getQueue().list())
  handle(CLOUD.retryOperation, (p: { operationId: number }) => svc.getQueue().retry(Number(p.operationId)))
  handle(CLOUD.cancelOperation, (p: { operationId: number }) => svc.getQueue().cancel(Number(p.operationId)))
  handle(CLOUD.downloadOriginals, (p: { assetIds: number[] }) => ({ queued: svc.downloadOriginals((p.assetIds ?? []).map(Number)) }))
  handle(CLOUD.clearCache, async () => {
    await svc.getCache().clear()
    return svc.getCache().stats()
  })
}
