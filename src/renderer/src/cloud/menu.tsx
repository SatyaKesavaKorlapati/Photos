import { Cloud, CloudDownload, CloudOff, ExternalLink, HardDrive, Pin, PinOff, ShieldCheck, TriangleAlert } from 'lucide-react'
import { getState, setState, toast, type MenuItem } from '../store'
import { formatBytes, plural } from '../util'
import { cloud, CloudUiError, hasCloud } from './client'

const run = (p: Promise<unknown>, ok?: (r: any) => string): void => {
  p.then((r) => ok && toast(ok(r))).catch((e: CloudUiError) => toast(e.message))
}

/** Cloud actions for the item context menu. Empty for libraries without a connected account. */
export function cloudMenu(ids: number[]): MenuItem[] {
  if (!hasCloud() || !ids.length) return []
  const list = getState().assets.filter((a) => ids.includes(a.id))
  const remote = list.filter((a) => a.cs === 'cloud' || a.cs === 'pinned')
  const allPinned = list.length > 0 && list.every((a) => a.cs === 'pinned')
  const one = ids.length === 1
  const conflict = one && list[0]?.cs === 'conflict'
  const items: MenuItem[] = [
    ...(remote.length
      ? [{ label: `Download ${remote.length === 1 ? 'Original' : `${remote.length} Originals`}`, icon: <CloudDownload size={14} />,
          onClick: () => run(cloud.downloadOriginals(remote.map((a) => a.id)), (r: { queued: number }) => `${plural(r.queued, 'download')} queued`) }]
      : []),
    allPinned
      ? { label: 'Stop Keeping Offline', icon: <PinOff size={14} />, onClick: () => run(cloud.keepOffline(ids, false), () => 'No longer kept offline') }
      : { label: 'Keep Offline', icon: <Pin size={14} />, onClick: () => run(cloud.keepOffline(ids, true), (r: { queued: number }) => (r.queued ? `Downloading ${plural(r.queued, 'item')} to keep offline` : 'Kept on this computer')) },
    ...(remote.length
      ? [{ label: 'Remove Download', icon: <CloudOff size={14} />, onClick: () => run(cloud.removeDownloads(remote.map((a) => a.id)), (r: { freedBytes: number }) => `Freed ${formatBytes(r.freedBytes)}`) }]
      : []),
    { label: 'Free Up Space for Selected…', icon: <HardDrive size={14} />, disabled: remote.length === list.length, onClick: () => setState({ sheet: { kind: 'offload', assetIds: ids } }) },
    { label: 'Verify Now', icon: <ShieldCheck size={14} />, disabled: remote.length === list.length,
      onClick: () => run(cloud.verifyAssets(ids), (r: { queued: number }) => (r.queued ? `Verifying ${plural(r.queued, 'item')} against Drive` : 'Nothing to verify: these items are not on this computer or not in Drive')) },
    { label: 'Show in Drive', icon: <ExternalLink size={14} />, disabled: !one, onClick: () => run(cloud.showInDrive(ids[0])) },
    ...(conflict
      ? [
          { separator: true } as MenuItem,
          { label: 'Keep This Computer’s Version', icon: <TriangleAlert size={14} />, onClick: () => run(cloud.resolveConflict(ids[0], 'local'), () => 'Keeping the version on this computer') },
          { label: 'Use the Drive Version', icon: <Cloud size={14} />, onClick: () => run(cloud.resolveConflict(ids[0], 'cloud'), () => 'Showing the Drive version. The local file was left untouched.') }
        ]
      : [])
  ]
  return [{ separator: true }, { label: 'Google Drive', icon: <Cloud size={14} />, submenu: items }]
}
