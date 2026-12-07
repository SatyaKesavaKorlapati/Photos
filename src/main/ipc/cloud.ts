import { ipcMain, net } from 'electron'
import { CLOUD } from '../../shared/cloudContract'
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
  handle(CLOUD.listOperations, () => svc.getQueue().list())
  handle(CLOUD.retryOperation, (p: { operationId: number }) => svc.getQueue().retry(Number(p.operationId)))
  handle(CLOUD.cancelOperation, (p: { operationId: number }) => svc.getQueue().cancel(Number(p.operationId)))
  handle(CLOUD.downloadOriginals, (p: { assetIds: number[] }) => ({ queued: svc.downloadOriginals((p.assetIds ?? []).map(Number)) }))
  handle(CLOUD.clearCache, async () => {
    await svc.getCache().clear()
    return svc.getCache().stats()
  })
}
