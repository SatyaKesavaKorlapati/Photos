import { useEffect, useState } from 'react'
import { CheckCircle2, CloudDownload, X } from 'lucide-react'
import { onCloudEvent, refreshCloud } from '../../cloud/client'
import { formatBytes } from '../../util'

interface Restore {
  connectionId: number
  phase: 'restoring' | 'merged' | 'error'
  detail?: string
  bytes: number
  totalBytes: number
}

const STAGE: Record<string, string> = { library: 'Library database', thumbnails: 'Thumbnails', sidecars: 'Edit sidecars' }

/**
 * New-computer restore: while a .photosapp catalog downloads, show what is coming and how much, so a few hundred MB
 * instead of the whole library is visibly what makes it fast.
 */
export function CatalogRestore() {
  const [r, setR] = useState<Restore | null>(null)
  useEffect(() => onCloudEvent((ev) => {
    if (ev.type !== 'catalog-sync') return
    if (ev.phase === 'restoring') setR({ connectionId: ev.connectionId, phase: 'restoring', detail: ev.detail, bytes: ev.bytes ?? 0, totalBytes: ev.totalBytes ?? 0 })
    else if (ev.phase === 'merged') {
      setR((s) => (s ? { ...s, phase: 'merged', detail: ev.detail, bytes: ev.bytes ?? s.bytes, totalBytes: ev.totalBytes ?? s.totalBytes } : null))
      refreshCloud()
      window.setTimeout(() => setR((s) => (s?.phase === 'merged' ? null : s)), 4000)
    } else if (ev.phase === 'error') setR((s) => (s ? { ...s, phase: 'error', detail: ev.detail } : null))
  }), [])
  if (!r) return null
  const pct = r.totalBytes ? Math.min(100, (r.bytes / r.totalBytes) * 100) : 0
  return (
    <div className="catalog-restore glass-strong" role="status">
      {r.phase === 'merged' ? <CheckCircle2 size={20} className="ok" /> : <CloudDownload size={20} />}
      <div className="cr-body">
        <b>{r.phase === 'restoring' ? 'Restoring your library from Google Drive' : r.phase === 'merged' ? 'Library restored' : 'Couldn’t restore the catalog'}</b>
        <small>
          {r.phase === 'restoring' && `${STAGE[r.detail ?? ''] ?? 'Catalog'} · ${formatBytes(r.bytes)}${r.totalBytes ? ` of ${formatBytes(r.totalBytes)}` : ''}. Originals stay in Drive until you open them.`}
          {r.phase === 'merged' && `${r.detail ?? ''} · ${formatBytes(r.bytes)} downloaded. Checking Drive for anything newer…`}
          {r.phase === 'error' && `${r.detail ?? ''} Photos will index the Drive folder instead.`}
        </small>
        {r.phase === 'restoring' && <div className="cloud-meter"><div style={{ width: `${pct}%` }} /></div>}
      </div>
      {r.phase !== 'restoring' && <button className="tb-btn" title="Dismiss" onClick={() => setR(null)}><X size={14} /></button>}
    </div>
  )
}
