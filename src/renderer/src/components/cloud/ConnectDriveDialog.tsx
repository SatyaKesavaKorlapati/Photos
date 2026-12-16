import { useEffect, useState } from 'react'
import { ChevronRight, Folder, HardDrive, Loader2, X } from 'lucide-react'
import { setState, settingsMemory, toast } from '../../store'
import { Switch } from '../Controls'
import { cloud, CloudUiError, refreshCloud } from '../../cloud/client'
import type { DriveFolder, PendingConnection } from '../../../../shared/cloudContract'

type Step = 'intro' | 'signing-in' | 'folder' | 'saving'

const close = (): void => {
  const mem = settingsMemory()
  setState({ sheet: mem ? { kind: 'settings', page: mem.page } : { kind: 'cloud' } })
}

export function FolderPicker({ target, onPick }: { target: { pendingId?: string; connectionId?: number }; onPick: (f: { id: string; path: string }) => void }) {
  const [trail, setTrail] = useState<{ id: string | null; name: string }[]>([{ id: null, name: 'My Drive' }])
  const [list, setList] = useState<DriveFolder[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const here = trail[trail.length - 1]
  useEffect(() => {
    let live = true
    setList(null)
    setError(null)
    cloud.pickFolder({ ...target, parentId: here.id }).then((l) => live && setList(l)).catch((e: CloudUiError) => live && setError(e.message))
    return () => { live = false }
  }, [here.id])
  const path = trail.slice(1).map((t) => t.name).join('/')
  return (
    <div className="cloud-picker">
      <div className="cloud-crumbs">
        {trail.map((t, i) => (
          <span key={`${t.id}-${i}`}>
            {i > 0 && <ChevronRight size={12} />}
            <button className="link" disabled={i === trail.length - 1} onClick={() => setTrail(trail.slice(0, i + 1))}>{t.name}</button>
          </span>
        ))}
      </div>
      <div className="group-box cloud-folder-list">
        {error && <div className="row"><div className="rl">{error}</div></div>}
        {!error && list === null && <div className="row"><div className="rl"><Loader2 size={14} className="spin" /> Loading folders…</div></div>}
        {list?.length === 0 && <div className="row"><div className="rl"><small>No folders inside. You can use this folder.</small></div></div>}
        {list?.map((f) => (
          <button key={f.id} className="row cloud-folder" onClick={() => setTrail([...trail, { id: f.id, name: f.name }])}>
            <Folder size={15} />
            <div className="rl">{f.name}</div>
            <ChevronRight size={14} />
          </button>
        ))}
      </div>
      <div className="actions">
        <span className="cloud-picked">Photos will be read from <b>{path ? `My Drive/${path}` : 'all of My Drive'}</b></span>
        <button className="btn primary" onClick={() => onPick({ id: here.id ?? 'root', path: path ? `My Drive/${path}` : 'My Drive' })}>Use This Folder</button>
      </div>
    </div>
  )
}

export function ConnectDriveDialog() {
  const [step, setStep] = useState<Step>('intro')
  const [catalog, setCatalog] = useState(false)
  const [pendingConn, setPending] = useState<PendingConnection | null>(null)
  const [error, setError] = useState<CloudUiError | null>(null)

  const signIn = async () => {
    setError(null)
    setStep('signing-in')
    try {
      setPending(await cloud.connect({ catalog }))
      setStep('folder')
    } catch (e) {
      setError(e as CloudUiError)
      setStep('intro')
    }
  }

  const cancel = async () => {
    if (pendingConn?.pendingId) await cloud.finishConnect({ pendingId: pendingConn.pendingId, folderId: '', folderPath: '', catalogEnabled: false }).catch(() => undefined)
    close()
  }

  const finish = async (f: { id: string; path: string }) => {
    if (!pendingConn) return
    setStep('saving')
    try {
      const conn = await cloud.finishConnect({ pendingId: pendingConn.pendingId, folderId: f.id, folderPath: f.path, catalogEnabled: catalog })
      if (conn) {
        await cloud.startIndex(conn.id, 'full').catch(() => undefined)
        toast(`Connected ${conn.accountEmail} · indexing ${conn.rootFolderPath}`)
      }
      await refreshCloud()
      close()
    } catch (e) {
      setError(e as CloudUiError)
      setStep('folder')
    }
  }

  return (
    <div className="sheet-backdrop" onMouseDown={(e) => e.target === e.currentTarget && step !== 'signing-in' && cancel()}>
      <div className="sheet cloud-connect" style={{ width: 560 }}>
        <div className="sheet-head">
          <div>
            <h2><HardDrive size={18} style={{ verticalAlign: -3, marginRight: 8 }} />Connect Google Drive</h2>
            {pendingConn && <p className="lead">Signed in as {pendingConn.accountEmail}</p>}
          </div>
          <button type="button" className="sheet-close" title="Close" onClick={cancel}><X size={15} /></button>
        </div>

        {error && (
          <div className="cloud-error">
            {error.message}
            {error.code === 'E_NO_CLIENT' && <small>Create a Desktop OAuth client in Google Cloud Console, download its JSON and save it to the path above.</small>}
          </div>
        )}

        {step === 'intro' && (
          <>
            <p className="lead">
              Browse every photo in a Drive folder without downloading it. Photos only fetches small previews; originals are
              downloaded when you open them or mark them Keep Offline. Access is read-only.
            </p>
            <div className="group-box">
              <div className="row">
                <div className="rl">
                  Portable catalog
                  <small>Saves albums, favorites, edits and thumbnails to a hidden .photosapp folder in Drive, so another computer opens your library in under a minute. Adds permission to manage files Photos creates.</small>
                </div>
                <Switch on={catalog} onChange={setCatalog} />
              </div>
            </div>
            <div className="actions">
              <button className="btn" onClick={cancel}>Cancel</button>
              <button className="btn primary" onClick={signIn}>Sign in with Google…</button>
            </div>
          </>
        )}

        {step === 'signing-in' && (
          <div className="cloud-wait">
            <Loader2 size={22} className="spin" />
            <p>Finish signing in in your browser, then come back here.</p>
          </div>
        )}

        {step === 'folder' && pendingConn && (
          <>
            <p className="lead">Choose the folder that holds your photos. Sub-folders are included.</p>
            <FolderPicker target={{ pendingId: pendingConn.pendingId }} onPick={finish} />
          </>
        )}

        {step === 'saving' && (
          <div className="cloud-wait">
            <Loader2 size={22} className="spin" />
            <p>Saving connection…</p>
          </div>
        )}
      </div>
    </div>
  )
}
