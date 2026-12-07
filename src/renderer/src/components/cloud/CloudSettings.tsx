import { useEffect, useState } from 'react'
import { AlertTriangle, Cloud, Loader2, Plus, RefreshCw, X } from 'lucide-react'
import { confirmSheet, setState, toast } from '../../store'
import { Slider, Switch } from '../Controls'
import { cloud, CloudUiError, refreshCloud, useCloud } from '../../cloud/client'
import { formatBytes } from '../../util'
import type { CacheStats, CloudConnection, QuotaState } from '../../../../shared/cloudContract'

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
  const pct = Math.min(100, (q.usedToday / q.ceiling) * 100)
  return (
    <div className="row">
      <div className="rl">
        Drive requests today
        <small>
          {q.usedToday.toLocaleString()} of {q.ceiling.toLocaleString()}
          {q.blocked ? ' · paused until midnight except for things you open' : q.conserveMode ? ' · conserving: background checks slowed down' : ''}
        </small>
        <div className="cloud-meter"><div style={{ width: `${pct}%` }} className={q.blocked ? 'bad' : q.conserveMode ? 'warn' : ''} /></div>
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

function ConnectionRow({ c, index, total, order }: { c: CloudConnection; index: number; total: number; order: number[] }) {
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
  return (
    <div className="row cloud-conn">
      <div className="rl">
        {c.accountEmail}
        <small>
          {c.rootFolderPath} · {c.assetCount.toLocaleString()} items · indexed {ago(c.lastIndexedAt)}
          {total > 1 && ` · priority ${index + 1}`}
        </small>
        {indexing && <small className="cloud-progress"><Loader2 size={11} className="spin" /> {progress.phase === 'listing' ? `Reading Drive… ${progress.scanned.toLocaleString()} files` : `Matching… ${progress.matched.toLocaleString()} matched, ${progress.added.toLocaleString()} new`}</small>}
        {c.status === 'reauth_required' && <small className="cloud-warn"><AlertTriangle size={11} /> Access expired or was revoked.</small>}
        {c.status === 'error' && c.lastError && <small className="cloud-warn"><AlertTriangle size={11} /> {c.lastError}</small>}
      </div>
      {total > 1 && <button className="tb-btn" title="Higher priority" disabled={index === 0 || busy} onClick={() => move(-1)}>↑</button>}
      {total > 1 && <button className="tb-btn" title="Lower priority" disabled={index === total - 1 || busy} onClick={() => move(1)}>↓</button>}
      {c.status === 'reauth_required' ? (
        <button className="btn" disabled={busy} onClick={() => run(() => cloud.connect({ reconnectId: c.id }))}>Reconnect…</button>
      ) : (
        <button className="tb-btn" title="Check for changes now" disabled={busy || !!indexing} onClick={() => run(() => cloud.startIndex(c.id, 'incremental'))}><RefreshCw size={14} /></button>
      )}
      <button className="tb-btn" title="Disconnect" disabled={busy} onClick={async () => {
        const ok = await confirmSheet({
          title: `Disconnect ${c.accountEmail}?`,
          message: 'Photos that exist only in this Drive leave your library. Files in Drive and photos on this computer are not touched.',
          confirm: 'Disconnect',
          danger: true
        })
        setState({ sheet: { kind: 'cloud' } })
        if (ok) run(async () => toast(`Disconnected · ${(await cloud.removeConnection(c.id)).toLocaleString()} cloud-only items removed from the library`))
      }}><X size={14} /></button>
    </div>
  )
}

export function CloudSettings() {
  const connections = useCloud((s) => s.connections)
  const liveQuota = useCloud((s) => s.quota)
  const [quota, setQuota] = useState<QuotaState | null>(null)
  useEffect(() => {
    refreshCloud()
    cloud.getQuotaState().then(setQuota).catch(() => undefined)
  }, [])
  const q = liveQuota ?? quota
  const order = connections.map((c) => c.id)
  return (
    <div className="sheet-backdrop" onMouseDown={(e) => e.target === e.currentTarget && close()}>
      <div className="sheet settings-sheet cloud-settings" style={{ width: 640 }}>
        <div className="sheet-head">
          <div>
            <h2><Cloud size={18} style={{ verticalAlign: -3, marginRight: 8 }} />Cloud Library</h2>
            <p className="lead">Browse Google Drive photos without downloading them, and free up space on this computer.</p>
          </div>
          <button type="button" className="sheet-close" title="Close" onClick={close}><X size={15} /></button>
        </div>
        <div className="settings-scroll">
          <div className="group-title">Accounts</div>
          <div className="group-box">
            {connections.length === 0 && <div className="row"><div className="rl">No accounts connected<small>Your library stays exactly as it is until you connect one.</small></div></div>}
            {connections.map((c, i) => <ConnectionRow key={c.id} c={c} index={i} total={connections.length} order={order} />)}
            <div className="row">
              <div className="rl">{connections.length ? 'Add another account' : 'Connect Google Drive'}<small>Read-only access to the folder you choose.</small></div>
              <button className="btn" onClick={() => setState({ sheet: { kind: 'cloud-connect' } })}><Plus size={13} style={{ verticalAlign: -2 }} /> Connect…</button>
            </div>
          </div>

          {connections.length > 0 && (
            <>
              <div className="group-title">Portable Catalog</div>
              <div className="group-box">
                {connections.map((c) => (
                  <div className="row" key={c.id}>
                    <div className="rl">{c.accountEmail}<small>Keep albums, favorites, edits and thumbnails in .photosapp so another computer opens this library quickly. Album deletions do not sync between machines.</small></div>
                    {c.catalogEnabled && (
                      <button className="tb-btn" title="Sync catalog now" onClick={() => cloud.syncCatalog(c.id, 'auto')
                        .then((r) => toast(r.pushed ? `Catalog saved${r.added || r.merged ? ` · merged ${r.added + r.merged} items from another computer` : ''}` : 'Catalog is up to date'))
                        .catch((e: CloudUiError) => toast(e.message))}><RefreshCw size={14} /></button>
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

          <div className="actions">
            <button className="btn primary" onClick={close}>Done</button>
          </div>
        </div>
      </div>
    </div>
  )
}
