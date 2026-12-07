import { useEffect, useState, useSyncExternalStore } from 'react'
import { onCloudEvent } from './client'

export interface Transfer {
  operationId: number
  assetId: number | null
  received: number
  total: number
  status: string
  startedAt: number
  updatedAt: number
}

let transfers = new Map<number, Transfer>()
const subs = new Set<() => void>()
let wired = false

function wire(): void {
  if (wired) return
  wired = true
  onCloudEvent((ev) => {
    if (ev.type !== 'transfer-progress') return
    const next = new Map(transfers)
    const prev = next.get(ev.operationId)
    if (ev.status === 'in_flight' || ev.status === 'pending') {
      next.set(ev.operationId, {
        operationId: ev.operationId, assetId: ev.assetId, received: ev.received, total: ev.total, status: ev.status,
        startedAt: prev?.startedAt ?? Date.now(), updatedAt: Date.now()
      })
    } else {
      next.delete(ev.operationId)
    }
    transfers = next
    subs.forEach((f) => f())
  })
}

const subscribe = (cb: () => void): (() => void) => {
  wire()
  subs.add(cb)
  return () => subs.delete(cb)
}

export const useTransfers = (): Map<number, Transfer> => useSyncExternalStore(subscribe, () => transfers)

export function useDownloading(assetId: number): boolean {
  return useSyncExternalStore(subscribe, () => {
    for (const t of transfers.values()) if (t.assetId === assetId && t.status === 'in_flight') return true
    return false
  })
}

/** Download progress for an asset (0..1), or null once it has been running for less than `after` ms or is idle. */
export function useDownloadProgress(assetId: number, after = 500): number | null {
  const t = useSyncExternalStore(subscribe, () => transferFor(assetId))
  const [, tick] = useState(0)
  const visibleAt = t ? t.startedAt + after : 0
  useEffect(() => {
    if (!t || Date.now() >= visibleAt) return
    const id = window.setTimeout(() => tick((n) => n + 1), visibleAt - Date.now())
    return () => window.clearTimeout(id)
  }, [t?.operationId, visibleAt])
  if (!t || t.status !== 'in_flight' || Date.now() < visibleAt) return null
  return t.total > 0 ? Math.min(1, t.received / t.total) : 0
}

export function transferFor(assetId: number): Transfer | undefined {
  for (const t of transfers.values()) if (t.assetId === assetId) return t
  return undefined
}
