import { useEffect, useState } from 'react'
import { AlertTriangle, ChevronDown, ChevronUp, Cloud, FolderPlus, Loader2, Plus, RefreshCw, X } from 'lucide-react'
import { confirmSheet, setState, toast, type MenuItem, type Sheet } from '../../store'
import { openMenu } from '../Menu'
import { Slider, Switch } from '../Controls'
import { cloud, CloudUiError, refreshCloud, useCloud } from '../../cloud/client'
import { formatBytes } from '../../util'
import type { CacheStats, CloudConnection, QuotaState } from '../../../../shared/cloudContract'
import { FolderPicker } from './ConnectDriveDialog'

const close = (): void => setState({ sheet: null })

const ago = (t: number | null): string => {
  if (!t) return 'never'
  const m = Math.round((Date.now() - t) / 60_000)
  if (m < 1) return 'just now'
  if (m < 60) return `${m} min ago`
  const h = Math.round(m / 60)
  return h < 48 ? `${h} h ago` : new Date(t).toLocaleDateString()
}

function QuotaMeter({ q }: { q: QuotaState }) {
  const pct = Math.min(100, (q.usedMinute / q.perMinute) * 100)
  return (
    <div className="row">
      <div className="rl">
        Drive quota this minute
        <small>
          {q.usedMinute.toLocaleString()} of {q.perMinute.toLocaleString()} units for this account
          {q.blocked ? ' · waiting for the minute to roll' : q.conserveMode ? ' · background work is leaving room for what you open' : ''}
        </small>
        <div className="cloud-meter"><div style={{ width: `${pct}%` }} className={q.blocked ? 'bad' : q.conserveMode ? 'warn' : ''} /></div>
        <small>
          Google resets this every minute. The project can use {q.perMinuteProject.toLocaleString()} units a minute.
          There is no hourly or daily request cap. Uploads are limited to 750 GB a day and 5 TB per file.
        </small>
      </div>
    </div>
  )
}

const CAP_STEPS_GB = [2, 4, 6, 8, 12, 16, 24, 32, 40, 50]
const GB = 2 ** 30

function CacheSection() {
  const [stats, setStats] = useState<CacheStats | null>(null)
  const [step, setStep] = useState(3)
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    cloud.getCacheStats().then((s) => {
      setStats(s)
      const i = CAP_STEPS_GB.findIndex((g) => g * GB >= s.capBytes)
      setStep(i < 0 ? CAP_STEPS_GB.length - 1 : i)
    }).catch(() => undefined)
  }, [])
  if (!stats) return null
  const cap = CAP_STEPS_GB[step] * GB
  const pct = Math.min(100, (stats.usedBytes / Math.max(cap, 1)) * 100)
  const pinnedPct = Math.min(100, (stats.pinnedBytes / Math.max(cap, 1)) * 100)
  return (
    <>
      <div className="row">
        <div className="rl">
          Downloaded originals
          <small>
            {formatBytes(stats.usedBytes)} of {formatBytes(cap)}
            {stats.pinnedBytes > 0 && ` · ${formatBytes(stats.pinnedBytes)} kept offline`}
            {` · thumbnails ${formatBytes(stats.thumbsBytes)} (not counted)`}
          </small>
          <div className="cloud-meter"><div style={{ width: `${pct}%` }} className={stats.overPinned ? 'bad' : ''} /><i style={{ width: `${pinnedPct}%` }} /></div>
          {stats.overPinned && <small className="cloud-warn"><AlertTriangle size={11} /> Items kept offline need more space than the cache allows. Raise the limit or release some.</small>}
        </div>
      </div>
      <div className="row">
        <div className="rl">Cache size<small>The least recently viewed originals are removed first. Items kept offline stay.</small></div>
        <div className="cache-cap">
          <Slider value={step} min={0} max={CAP_STEPS_GB.length - 1} step={1} onChange={(v) => setStep(Math.round(v))}
            onCommit={(v) => cloud.setCacheCap(CAP_STEPS_GB[Math.round(v)] * GB).then(setStats).catch((e: CloudUiError) => toast(e.message))} />
          <span>{CAP_STEPS_GB[step]} GB</span>
        </div>
      </div>
      <div className="row">
        <div className="rl">Free up space<small>Remove originals that are safely in Google Drive from this computer. They stay in your library.</small></div>
        <button className="btn" onClick={() => setState({ sheet: { kind: 'offload' } })}>Free Up Space…</button>
      </div>
      <div className="row">
        <div className="rl">Clear downloaded originals<small>They download again when you open them. Thumbnails and items kept offline stay.</small></div>
        <button className="btn" disabled={busy || stats.usedBytes === stats.pinnedBytes} onClick={async () => {
          setBusy(true)
          const before = stats.usedBytes
          try {
            const s = await cloud.clearCache()
            setStats(s)
            toast(`Freed ${formatBytes(before - s.usedBytes)}`)
          } catch (e) {
            toast((e as CloudUiError).message)
          } finally {
            setBusy(false)
          }
        }}>Clear</button>
      </div>
    </>
  )
}

function ConnectionRow({ c, index, total, order, home }: { c: CloudConnection; index: number; total: number; order: number[]; home: Sheet }) {
  const progress = useCloud((s) => s.indexing[c.id])
  const [busy, setBusy] = useState(false)
  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true)
    try {
      await fn()
    } catch (e) {
      toast((e as CloudUiError).message)
    } finally {
      setBusy(false)
      refreshCloud()
    }
  }
  const move = (d: number) => {
    const next = [...order]
    const [x] = next.splice(index, 1)
    next.splice(index + d, 0, x)
    run(() => cloud.updateConnection(c.id, { order: next }))
  }
  const indexing = progress && progress.phase !== 'done' && progress.phase !== 'error'
  const folder = c.rootFolderPath.split('/').filter(Boolean).pop() || 'My Drive'
  return (
    <div className="row cloud-conn">
      <div className="rl">
        <span className="conn-title">{folder}{total > 1 && <span className="prio">Priority {index + 1}</span>}</span>
        <small title={c.rootFolderPath}>
          {c.accountEmail} · {c.assetCount.toLocaleString()} items · indexed {ago(c.lastIndexedAt)}
        </small>
        {indexing && <small className="cloud-progress"><Loader2 size={11} className="spin" /> {progress.phase === 'listing' ? `Reading Drive… ${progress.scanned.toLocaleString()} files` : `Matching… ${progress.matched.toLocaleString()} matched, ${progress.added.toLocaleString()} new`}</small>}
        {c.status === 'reauth_required' && <small className="cloud-warn"><AlertTriangle size={11} /> Access expired or was revoked.</small>}
        {c.status === 'error' && c.lastError && <small className="cloud-warn"><AlertTriangle size={11} /> {c.lastError}</small>}
      </div>
      <div className="conn-tools" role="group" aria-label="Folder actions">
        {total > 1 && (
          <>
            <button type="button" title="Higher priority" disabled={index === 0 || busy} onClick={() => move(-1)}><ChevronUp size={14} /></button>
            <button type="button" title="Lower priority" disabled={index === total - 1 || busy} onClick={() => move(1)}><ChevronDown size={14} /></button>
            <span className="sep" />
          </>
        )}
        {c.status === 'reauth_required' ? (
          <button type="button" className="wide" disabled={busy} onClick={() => run(() => cloud.connect({ reconnectId: c.id }))}>Reconnect</button>
        ) : (
          <button type="button" title="Check for changes" disabled={busy || !!indexing} onClick={() => run(() => cloud.startIndex(c.id, 'incremental'))}><RefreshCw size={14} /></button>
        )}
        <span className="sep" />
        <button type="button" className="danger" title="Disconnect" disabled={busy} onClick={async () => {
        const ok = await confirmSheet({
          title: `Disconnect ${c.accountEmail}?`,
          message: 'Photos that exist only in this Drive leave your library. Files in Drive and photos on this computer are not touched.',
          confirm: 'Disconnect',
          danger: true
        })
        setState({ sheet: home })
        if (ok) run(async () => toast(`Disconnected · ${(await cloud.removeConnection(c.id)).toLocaleString()} cloud-only items removed from the library`))
      }}><X size={13} /></button>
      </div>
    </div>
  )
}

export function CloudSettings({ embedded = false, home = { kind: 'cloud' } }: { embedded?: boolean; home?: Sheet }) {
  const connections = useCloud((s) => s.connections)
  const liveQuota = useCloud((s) => s.quota)
  const [quota, setQuota] = useState<QuotaState | null>(null)
  const [pick, setPick] = useState<{ pendingId: string; catalog: boolean; email: string } | null>(null)
  const [adding, setAdding] = useState(false)
  useEffect(() => {
    refreshCloud()
    cloud.getQuotaState().then(setQuota).catch(() => undefined)
  }, [])
  const q = liveQuota ?? quota
  const order = connections.map((c) => c.id)
  const accounts: { email: string; folders: CloudConnection[] }[] = []
  for (const c of connections) {
    const hit = accounts.find((a) => a.email === c.accountEmail)
    if (hit) hit.folders.push(c)
    else accounts.push({ email: c.accountEmail, folders: [c] })
  }
  const startFolder = async (c: CloudConnection) => {
    setAdding(true)
    try {
      const pending = await cloud.addFolder(c.id)
      setPick({ pendingId: pending.pendingId, catalog: c.catalogEnabled, email: c.accountEmail })
    } catch (e) {
      toast((e as CloudUiError).message)
    } finally {
      setAdding(false)
    }
  }
  const finishFolder = async (f: { id: string; path: string }) => {
    if (!pick) return
    try {
      const conn = await cloud.finishConnect({ pendingId: pick.pendingId, folderId: f.id, folderPath: f.path, catalogEnabled: pick.catalog })
      if (conn) {
        await cloud.startIndex(conn.id, 'full').catch(() => undefined)
        toast(`Indexing ${conn.rootFolderPath} on ${conn.accountEmail}`)
      }
      await refreshCloud()
      setPick(null)
    } catch (e) {
      toast((e as CloudUiError).message)
    }
  }
  const cancelFolder = async () => {
    if (pick) await cloud.finishConnect({ pendingId: pick.pendingId, folderId: '', folderPath: '', catalogEnabled: false }).catch(() => undefined)
    setPick(null)
  }
  const body = (
        <div className={embedded ? '' : 'settings-scroll'}>
          {pick && (
            <>
              <div className="group-title">Add a folder · {pick.email}</div>
              <p className="lead">Choose another folder on this account. Sub-folders are included. Photos already in the library stay as one copy.</p>
              <FolderPicker target={{ pendingId: pick.pendingId }} onPick={finishFolder} />
              <div className="actions" style={{ marginTop: 8 }}>
                <button className="btn" onClick={cancelFolder}>Cancel</button>
              </div>
            </>
          )}
          <div className="group-title">Accounts</div>
          <div className="group-box">
            {connections.length === 0 && <div className="row"><div className="rl">No accounts connected<small>Your library stays exactly as it is until you connect one.</small></div></div>}
            {accounts.map((a) => (
              <div className="cloud-account" key={a.email}>
                {a.folders.map((c) => <ConnectionRow key={c.id} c={c} index={order.indexOf(c.id)} total={connections.length} order={order} home={home} />)}
              </div>
            ))}
            <div className="row">
              <div className="rl">{connections.length ? 'Add to Google Drive' : 'Connect Google Drive'}<small>{connections.length ? 'A new account, or another folder on one you already use.' : 'Read-only access to the folder you choose.'}</small></div>
              <button
                className="btn"
                disabled={adding || !!pick}
                onClick={(e) => {
                  const rect = e.currentTarget.getBoundingClientRect()
                  const usable = accounts.flatMap((a) => {
                    const c = a.folders.find((f) => f.status !== 'reauth_required')
                    return c ? [{ email: a.email, folders: a.folders.length, c }] : []
                  })
                  const chooseAccount = () => {
                    window.setTimeout(() => openMenu(rect, [
                      { label: 'Choose an account', header: true },
                      ...usable.map(({ email, folders, c }) => ({
                        label: email,
                        icon: <Cloud size={15} />,
                        shortcut: folders === 1 ? '1 folder' : `${folders} folders`,
                        onClick: () => startFolder(c)
                      }))
                    ], 'right'), 0)
                  }
                  openMenu(rect, [
                    { label: 'Add account', icon: <Plus size={15} />, onClick: () => setState({ sheet: { kind: 'cloud-connect' } }) },
                    { label: 'Add a folder', icon: <FolderPlus size={15} />, disabled: usable.length === 0, onClick: chooseAccount }
                  ], 'right')
                }}
              ><Plus size={14} /> Add</button>
            </div>
          </div>

          {connections.length > 0 && (
            <>
              <div className="group-title">Portable Catalog</div>
              <div className="group-box">
                {connections.map((c) => (
                  <div className="row" key={c.id}>
                    <div className="rl">{c.rootFolderPath.split('/').filter(Boolean).pop() || 'My Drive'}<small>{c.accountEmail} · Albums, favorites, edits and thumbnails travel with this folder. Deletions stay on this computer.</small></div>
                    {c.catalogEnabled && (
                      <div className="conn-tools">
                        <button type="button" title="Sync catalog now" onClick={() => cloud.syncCatalog(c.id, 'auto')
                          .then((r) => toast(r.pushed ? `Catalog saved${r.added || r.merged ? ` · merged ${r.added + r.merged} items from another computer` : ''}` : 'Catalog is up to date'))
                          .catch((e: CloudUiError) => toast(e.message))}><RefreshCw size={14} /></button>
                      </div>
                    )}
                    <Switch on={c.catalogEnabled} onChange={(v) => cloud.updateConnection(c.id, { catalogEnabled: v }).then(refreshCloud).catch((e: CloudUiError) => toast(e.message))} />
                  </div>
                ))}
              </div>
            </>
          )}

          {q && connections.length > 0 && (
            <>
              <div className="group-title">Usage</div>
              <div className="group-box"><QuotaMeter q={q} /></div>
            </>
          )}

          {connections.length > 0 && (
            <>
              <div className="group-title">Storage on This Computer</div>
              <div className="group-box"><CacheSection /></div>
            </>
          )}

          {!embedded && (
            <div className="actions">
              <button className="btn primary" onClick={close}>Done</button>
            </div>
          )}
        </div>
  )
  if (embedded) return body
  return (
    <div className="sheet-backdrop" onMouseDown={(e) => e.target === e.currentTarget && !pick && close()}>
      <div className="sheet settings-sheet cloud-settings" style={{ width: 640 }}>
        <div className="sheet-head">
          <div>
            <h2><Cloud size={18} style={{ verticalAlign: -3, marginRight: 8 }} />Cloud Library</h2>
            <p className="lead">Browse Google Drive photos without downloading them, and free up space on this computer.</p>
          </div>
          <button type="button" className="sheet-close" title="Close" onClick={close}><X size={15} /></button>
        </div>
        {body}
      </div>
    </div>
  )
}
