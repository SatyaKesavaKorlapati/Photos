import { useEffect, useRef, useState } from 'react'
import { Cloud, FolderOpen, HardDrive } from 'lucide-react'
import { api } from '../../api'
import { useStore } from '../../store'

const folderOf = (p: string): string => p.replace(/[\\/][^\\/]+$/, '')

export function placeOf(a: { cs: string; drive: string } | null | undefined): { local: boolean; account: string } {
  if (!a) return { local: false, account: '' }
  return {
    local: a.cs !== 'cloud' && a.cs !== 'missing',
    account: a.cs === 'cloud' || a.cs === 'synced' || a.cs === 'pinned' || a.cs === 'conflict' ? a.drive : ''
  }
}

/** HEIC-style tags for where a photo lives. Click the computer tag to reveal the folder. */
export function PlaceTags({
  local, account, localPath, drop = 'up'
}: {
  local: boolean
  account: string
  localPath?: string | null
  drop?: 'up' | 'down'
}) {
  const show = useStore((s) => s.settings?.showPlaceTags !== false)
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    const on = (e: PointerEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false)
    }
    window.addEventListener('pointerdown', on)
    return () => window.removeEventListener('pointerdown', on)
  }, [open])
  if (!show || (!local && !account)) return null
  const both = local && !!account
  const where = account || 'Google Drive'
  const path = localPath && !localPath.startsWith('cloud:') ? localPath : ''
  return (
    <div className="place-tags" ref={ref}>
      <button
        type="button"
        className={`qtag place${both ? ' both' : ''}`}
        title={both ? `On this computer and in ${where}` : local ? 'Only on this computer' : `Only in ${where}`}
        onClick={() => setOpen((v) => !v)}
      >
        {local && <HardDrive size={12} strokeWidth={2.3} />}
        {!!account && <Cloud size={12} strokeWidth={2.3} />}
        <span>{both ? 'Computer + Drive' : local ? 'On this computer' : where}</span>
      </button>
      {open && (
        <div className={`place-pop ${drop}`} onMouseDown={(e) => e.stopPropagation()}>
          {local && (
            <button
              type="button"
              disabled={!path}
              onClick={() => path && api.showInFolder(path)}
            >
              <HardDrive size={14} />
              <span>
                This computer
                <small>{path ? folderOf(path) : 'Not stored as a file on disk'}</small>
              </span>
              {path && <FolderOpen size={14} />}
            </button>
          )}
          {!!account && (
            <div>
              <Cloud size={14} />
              <span>
                Google Drive
                <small>{account}</small>
              </span>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
