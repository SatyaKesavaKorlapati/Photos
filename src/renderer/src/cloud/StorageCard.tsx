import { useEffect, useState } from 'react'
import { Cloud, CloudDownload, ExternalLink, HardDrive, ShieldCheck, TriangleAlert } from 'lucide-react'
import type { AssetCloudStatus, CloudState } from '../../../shared/cloudContract'
import { toast } from '../store'
import { formatBytes } from '../util'
import { cloud, CloudUiError, onCloudEvent, useCloud } from './client'

const STATE_LABEL: Record<CloudState, string> = {
  local_only: 'On this computer only',
  synced: 'On this computer and in Drive',
  cloud_only: 'In Drive only',
  missing: 'Missing from Drive',
  conflict: 'Different versions'
}

const when = (t: number | null): string => (t ? new Date(t).toLocaleString() : '—')

/** Info panel "Storage" card. Renders nothing when no account is connected. */
export function StorageCard({ id }: { id: number }) {
  const connected = useCloud((s) => s.connections.length > 0)
  const [st, setSt] = useState<AssetCloudStatus | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (!connected) return
    let live = true
    const load = () => cloud.getAssetStatus([id]).then((r) => live && setSt(r[id] ?? null)).catch(() => live && setSt(null))
    load()
    const off = onCloudEvent((ev) => {
      if (ev.type === 'asset-state-changed' && ev.assetIds.includes(id)) load()
      else if (ev.type === 'transfer-progress' && ev.assetId === id && ev.status !== 'in_flight') load()
    })
    return () => {
      live = false
      off()
    }
  }, [id, connected])

  if (!connected || !st) return null

  const act = (p: Promise<unknown>, msg?: string) => {
    setBusy(true)
    p.then(() => msg && toast(msg))
      .catch((e: CloudUiError) => toast(e.message))
      .finally(() => {
        setBusy(false)
        cloud.getAssetStatus([id]).then((r) => setSt(r[id] ?? null)).catch(() => {})
      })
  }
  const primary = st.sources[0]
  const cloudSize = st.sources.reduce((n, s) => n + (s.role === 'original' || s.role === 'live' ? s.remoteSize : 0), 0)

  return (
    <div className="info-card">
      <div className="ih">
        <b>Storage</b>
        <span className={`storage-state s-${st.state}`}>
          {st.state === 'conflict' ? <TriangleAlert size={12} /> : st.state === 'local_only' ? <HardDrive size={12} /> : <Cloud size={12} />}
          {st.downloading ? 'Downloading…' : STATE_LABEL[st.state]}
        </span>
      </div>
      <div className="ib">
        {st.sources.length === 0 && <div>Not found in any connected Drive account.</div>}
        {Array.from(new Map(st.sources.map((s) => [s.connectionId, s])).values()).map((s, i) => (
          <div key={s.connectionId} className="storage-src">
            <span className="line">{s.accountEmail}</span>
            {i === 0 && st.sources.length > 1 ? ' · used first' : ''}
            <div className="storage-path" title={s.remotePath}>{s.remotePath}</div>
          </div>
        ))}
        <div className="storage-grid">
          <span>This computer</span>
          <span>{st.localPresent ? `${formatBytes(st.localSize)} · ${when(st.localModifiedAt)}` : st.offloadedBytes ? `Freed ${formatBytes(st.offloadedBytes)}` : 'Not downloaded'}</span>
          {primary && (
            <>
              <span>Drive</span>
              <span>{formatBytes(cloudSize)} · {when(primary.modifiedAt)}</span>
            </>
          )}
          <span>Verified</span>
          <span>
            {st.verifiedAt ? <><ShieldCheck size={11} /> {when(st.verifiedAt)}</> : primary && !primary.hasChecksum ? 'Drive has no checksum for this file' : 'Not yet'}
          </span>
        </div>

        {st.state === 'conflict' && (
          <div className="storage-conflict">
            <div>The file on this computer doesn’t match the copy in Drive. Pick which one Photos shows. Neither file is deleted.</div>
            <div className="storage-actions">
              <button className="btn" disabled={busy} onClick={() => act(cloud.resolveConflict(id, 'local'), 'Keeping the version on this computer')}>Keep Local</button>
              <button className="btn" disabled={busy} onClick={() => act(cloud.resolveConflict(id, 'cloud'), 'Showing the Drive version')}>Keep Cloud</button>
            </div>
          </div>
        )}

        <label className="storage-toggle">
          <input type="checkbox" checked={st.keepOffline} disabled={busy || st.state === 'local_only'} onChange={(e) => act(cloud.keepOffline([id], e.target.checked))} />
          Keep offline on this computer
        </label>
        <div className="storage-actions">
          {!st.localPresent && !st.keepOffline && st.sources.length > 0 && (
            <button className="btn" disabled={busy || st.downloading} onClick={() => act(cloud.downloadOriginals([id]), 'Download queued')}>
              <CloudDownload size={13} /> Download Original
            </button>
          )}
          {st.localPresent && st.sources.length > 0 && st.state === 'synced' && (
            <button className="btn" disabled={busy} onClick={() => act(cloud.verifyAssets([id]), 'Verifying against Drive')}>
              <ShieldCheck size={13} /> Verify Now
            </button>
          )}
          {st.sources.length > 0 && (
            <button className="btn" disabled={busy} onClick={() => act(cloud.showInDrive(id))}>
              <ExternalLink size={13} /> Show in Drive
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
