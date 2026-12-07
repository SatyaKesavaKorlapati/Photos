import { useEffect, useRef, useState } from 'react'
import { AlertTriangle, ChevronDown, CloudDownload, RotateCw, WifiOff, X } from 'lucide-react'
import { cloud, onCloudEvent, useCloud } from '../../cloud/client'
import { useTransfers, type Transfer } from '../../cloud/transfers'
import { formatBytes } from '../../util'
import type { OperationView } from '../../../../shared/cloudContract'

const LABEL: Record<string, string> = {
  DOWNLOAD_FULL: 'Download', KEEP_OFFLINE: 'Keep offline', RELEASE_OFFLINE: 'Release', FREE_LOCAL: 'Free up space',
  SYNC_CATALOG: 'Catalog sync', REINDEX: 'Check for changes', UPLOAD: 'Upload', VERIFY: 'Verify'
}

function useOperations(enabled: boolean): OperationView[] {
  const [ops, setOps] = useState<OperationView[]>([])
  useEffect(() => {
    if (!enabled) return
    let t = 0
    const load = () => cloud.listOperations().then(setOps).catch(() => undefined)
    load()
    const off = onCloudEvent((ev) => {
      if (ev.type !== 'operations-changed') return
      window.clearTimeout(t)
      t = window.setTimeout(load, 300)
    })
    return () => {
      off()
      window.clearTimeout(t)
    }
  }, [enabled])
  return ops
}

/** Bytes per second over the last few seconds, from the received counters of running transfers. */
function useThroughput(transfers: Map<number, Transfer>): number {
  const samples = useRef<{ at: number; bytes: number }[]>([])
  const seen = useRef(new Map<number, number>())
  const live = useRef(transfers)
  live.current = transfers
  const [rate, setRate] = useState(0)
  useEffect(() => {
    const id = window.setInterval(() => {
      const list = live.current
      let delta = 0
      for (const t of list.values()) {
        delta += Math.max(0, t.received - (seen.current.get(t.operationId) ?? t.received))
        seen.current.set(t.operationId, t.received)
      }
      for (const k of seen.current.keys()) if (!list.has(k)) seen.current.delete(k)
      const now = Date.now()
      samples.current = [...samples.current.filter((s) => now - s.at < 4000), { at: now, bytes: delta }]
      const span = Math.max(1, (now - samples.current[0].at) / 1000 + 1)
      setRate(samples.current.reduce((n, s) => n + s.bytes, 0) / span)
    }, 1000)
    return () => window.clearInterval(id)
  }, [])
  return rate
}

export function TransferTray() {
  const hasCloud = useCloud((s) => s.connections.length > 0)
  const online = useCloud((s) => s.summary?.online ?? true)
  const ops = useOperations(hasCloud)
  const transfers = useTransfers()
  const rate = useThroughput(transfers)
  const [open, setOpen] = useState(false)
  const [dismissed, setDismissed] = useState<Set<number>>(new Set())

  if (!hasCloud) return null
  const active = ops.filter((o) => o.status === 'in_flight')
  const queued = ops.filter((o) => o.status === 'pending')
  const failed = ops.filter((o) => o.status === 'failed' && !dismissed.has(o.id))
  const viewing = [...transfers.values()].filter((t) => t.operationId < 0 && t.status === 'in_flight')
  const count = active.length + queued.length + viewing.length
  if (!count && !failed.length) return null

  const progressOf = (o: OperationView) => {
    const t = transfers.get(o.id)
    return t && t.total > 0 ? t.received / t.total : null
  }
  const waitingOffline = queued.some((o) => o.lastErrorCode === 'E_OFFLINE') || !online

  return (
    <div className={`transfer-tray glass-strong${open ? ' open' : ''}`}>
      <button className="tt-head" onClick={() => setOpen(!open)}>
        {waitingOffline ? <WifiOff size={14} /> : failed.length && !count ? <AlertTriangle size={14} className="warn" /> : <CloudDownload size={14} />}
        <span>
          {waitingOffline ? `Offline · ${count} waiting` : count ? `${count} ${count === 1 ? 'transfer' : 'transfers'}` : `${failed.length} failed`}
          {rate > 1024 && !waitingOffline && ` · ${formatBytes(rate)}/s`}
        </span>
        <ChevronDown size={14} className={open ? 'flip' : ''} />
      </button>
      {open && (
        <div className="tt-list">
          {viewing.map((t) => (
            <div className="tt-row" key={t.operationId}>
              <div className="tt-name">Opening item<small>{formatBytes(t.received)} of {formatBytes(t.total)}</small></div>
              <div className="bar"><i style={{ width: `${t.total ? (t.received / t.total) * 100 : 0}%` }} /></div>
            </div>
          ))}
          {active.map((o) => {
            const p = progressOf(o)
            const t = transfers.get(o.id)
            return (
              <div className="tt-row" key={o.id}>
                <div className="tt-name">{o.assetName ?? LABEL[o.operation]}<small>{LABEL[o.operation]}{t && t.total ? ` · ${formatBytes(t.received)} of ${formatBytes(t.total)}` : ''}</small></div>
                <div className="bar"><i className={p === null ? 'indeterminate' : ''} style={{ width: p === null ? undefined : `${p * 100}%` }} /></div>
                <button className="tb-btn" title="Cancel" onClick={() => cloud.cancelOperation(o.id)}><X size={13} /></button>
              </div>
            )
          })}
          {failed.map((o) => (
            <div className="tt-row failed" key={o.id}>
              <div className="tt-name">{o.assetName ?? LABEL[o.operation]}<small className="cloud-warn">{o.lastError ?? 'Failed'}</small></div>
              <button className="tb-btn" title="Retry" onClick={() => cloud.retryOperation(o.id)}><RotateCw size={13} /></button>
              <button className="tb-btn" title="Dismiss" onClick={() => setDismissed(new Set(dismissed).add(o.id))}><X size={13} /></button>
            </div>
          ))}
          {queued.slice(0, 50).map((o) => (
            <div className="tt-row queued" key={o.id}>
              <div className="tt-name">{o.assetName ?? LABEL[o.operation]}<small>{o.lastErrorCode === 'E_OFFLINE' ? 'Waiting for connection' : o.lastErrorCode === 'E_QUOTA_EXCEEDED' ? 'Waiting: Drive daily limit' : o.lastErrorCode === 'E_REAUTH_REQUIRED' ? 'Reconnect the account in Cloud Library settings' : `Queued · ${LABEL[o.operation]}`}</small></div>
              <button className="tb-btn" title="Cancel" onClick={() => cloud.cancelOperation(o.id)}><X size={13} /></button>
            </div>
          ))}
          {queued.length > 50 && <div className="tt-more">and {queued.length - 50} more</div>}
        </div>
      )}
    </div>
  )
}
