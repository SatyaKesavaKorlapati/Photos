import { AlertCircle, AlertTriangle, Cloud, HardDrive, Pin } from 'lucide-react'
import type { GridAsset } from '../../types'
import { useStore } from '../../store'

const place = (state: GridAsset['cs'], account: string): string => {
  const where = account || 'Google Drive'
  if (state === 'synced') return `On this computer and in ${where}`
  if (state === 'cloud') return `Only in ${where}`
  if (state === 'pinned') return `Kept on this computer · also in ${where}`
  if (state === 'missing') return 'No longer in Google Drive'
  if (state === 'conflict') return `On this computer, and a different copy is in ${where}`
  return ''
}

/** Tile tag. Nothing for items that are only on this computer, so a library with no Drive account looks unchanged. */
export function CloudBadge({ state, account = '', downloading, size }: { state: GridAsset['cs']; account?: string; downloading?: boolean; size: number }) {
  const show = useStore((s) => s.settings?.showPlaceTags !== false)
  if ((!state && !downloading) || !show) return null
  const s = size > 150 ? 13 : 11
  const label = place(state, account)
  const showAccount = size >= 120 && !!account && (state === 'synced' || state === 'cloud' || state === 'pinned')
  return (
    <div className={`badge-br cloud-badge ${downloading ? 'downloading' : state}`} title={downloading ? 'Downloading…' : label}>
      {downloading ? <span className="cloud-ring" style={{ width: s, height: s }} /> : (
        <>
          {state === 'synced' && <HardDrive size={s} strokeWidth={2.2} />}
          {state === 'pinned' ? <Pin size={s} fill="currentColor" strokeWidth={1.5} />
            : state === 'missing' ? <AlertCircle size={s} strokeWidth={2.4} />
            : state === 'conflict' ? <AlertTriangle size={s} strokeWidth={2.4} />
            : <Cloud size={s} strokeWidth={2.2} />}
          {showAccount && <span>{account}</span>}
        </>
      )}
    </div>
  )
}
