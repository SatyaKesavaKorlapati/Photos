import { AlertCircle, AlertTriangle, Cloud, Pin } from 'lucide-react'
import type { GridAsset } from '../../types'

const TITLE: Record<Exclude<GridAsset['cs'], ''>, string> = {
  cloud: 'In Google Drive only',
  pinned: 'Kept offline',
  missing: 'No longer in Google Drive',
  conflict: 'Differs from the Drive copy'
}

/** Bottom-right tile badge. Renders nothing for local-only items, so libraries without a cloud account look unchanged. */
export function CloudBadge({ state, downloading, size }: { state: GridAsset['cs']; downloading?: boolean; size: number }) {
  if (!state && !downloading) return null
  const s = size > 150 ? 15 : 12
  return (
    <div className={`badge-br cloud-badge ${downloading ? 'downloading' : state}`} title={downloading ? 'Downloading…' : TITLE[state as keyof typeof TITLE]}>
      {downloading ? <span className="cloud-ring" style={{ width: s, height: s }} />
        : state === 'cloud' ? <Cloud size={s} strokeWidth={2.2} />
        : state === 'pinned' ? <Pin size={s} fill="currentColor" strokeWidth={1.5} />
        : state === 'missing' ? <AlertCircle size={s} strokeWidth={2.4} />
        : <AlertTriangle size={s} strokeWidth={2.4} />}
    </div>
  )
}
