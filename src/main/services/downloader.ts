import { existsSync, mkdirSync } from 'node:fs'
import { rename, rm, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { CloudError, toCloudError } from '../cloud/errors'
import { parseCloudPath } from '../cloud/paths'
import { sourcesForFile, type SourceRow } from '../cloud/sources'
import { getDb } from '../db'
import type { CloudProvider } from '../cloud/provider'
import type { CacheVariant, CloudEvent } from '../../shared/cloudContract'

export interface CachedFile {
  assetId: number
  variant: CacheVariant
  filePath: string
  bytes: number
}

export interface DownloaderDeps {
  provider(connectionId: number): CloudProvider
  cacheRoot(): string
  emit(ev: CloudEvent): void
  /** A file landed in the cloud cache. */
  onCached?(f: CachedFile): void
  /** A cached file was used. */
  onHit?(assetId: number, variant: CacheVariant): void
  /** Room is needed before a download of this size starts. */
  reserve?(bytes: number): Promise<void>
  /** A source failed and the next account's copy is being tried. */
  onFallback?(from: SourceRow, code: string): void
}

let deps: DownloaderDeps | null = null
const inflight = new Map<string, Promise<string>>()
let syntheticOp = 0

export const initDownloader = (d: DownloaderDeps): void => { deps = d }

export function variantFor(role: SourceRow['role'], kind: string): CacheVariant {
  if (role === 'live_video' || role === 'live_edited') return 'live'
  if (role === 'sidecar_aae' || role === 'sidecar') return 'sidecar'
  return kind === 'video' ? 'video' : 'full'
}

/** Cache location of a cloud file. It keeps the Drive file name so exports and shares carry the real name. */
export function cacheFileFor(root: string, fileId: string, name: string): string {
  const safe = fileId.replace(/[^\w-]/g, '_')
  return join(root, 'cloud', safe.slice(0, 2).toLowerCase() || '__', safe, name.replace(/[<>:"/\\|?*]/g, '_'))
}

function sourceInfo(path: string): { connectionId: number; fileId: string; sources: SourceRow[] } {
  const ref = parseCloudPath(path)
  if (!ref) throw new CloudError('E_NOT_FOUND', 'Not a cloud file')
  const sources = sourcesForFile(ref.connectionId, ref.fileId)
  if (!sources.length) throw new CloudError('E_NOT_FOUND', 'This file is no longer in your Drive')
  return { ...ref, sources }
}

const nameOf = (s: SourceRow): string => s.remotePath.split('/').pop() || s.fileId

/** Local cached copy of a cloud file, if any, without touching the network. */
export function cachedCopy(path: string, assetId?: number): string | null {
  if (!deps) return null
  const ref = parseCloudPath(path)
  if (!ref) return null
  for (const s of sourcesForFile(ref.connectionId, ref.fileId)) {
    const p = cacheFileFor(deps.cacheRoot(), s.fileId, nameOf(s))
    if (existsSync(p)) {
      if (assetId !== undefined) {
        const kind = (getDb().prepare('SELECT kind FROM assets WHERE id = ?').get(assetId) as { kind: string } | undefined)?.kind ?? 'photo'
        deps.onHit?.(assetId, variantFor(s.role, kind))
      }
      return p
    }
  }
  return null
}

export interface MaterializeOptions {
  signal?: AbortSignal
  operationId?: number
  onProgress?: (received: number, total: number) => void
}

/**
 * Downloads a `cloud://` file into the cloud cache (checksum-verified, written to `.part` then renamed) and returns
 * the local path. Concurrent callers share one transfer. Falls through to another account's copy on not-found or quota.
 */
export function materialize(path: string, assetId: number, opts: MaterializeOptions = {}): Promise<string> {
  if (!deps) return Promise.reject(new CloudError('E_UNKNOWN', 'downloader not initialised'))
  const hit = cachedCopy(path, assetId)
  if (hit) return Promise.resolve(hit)
  const running = inflight.get(path)
  if (running) return running
  const d = deps
  const job = (async () => {
    const { sources } = sourceInfo(path)
    const kind = (getDb().prepare('SELECT kind FROM assets WHERE id = ?').get(assetId) as { kind: string } | undefined)?.kind ?? 'photo'
    const opId = opts.operationId ?? --syntheticOp
    let last: CloudError | null = null
    for (const s of sources) {
      const dest = cacheFileFor(d.cacheRoot(), s.fileId, nameOf(s))
      const part = `${dest}.part`
      try {
        await d.reserve?.(s.remoteSize)
        mkdirSync(dirname(dest), { recursive: true })
        d.emit({ type: 'transfer-progress', operationId: opId, assetId, received: 0, total: s.remoteSize, status: 'in_flight' })
        const r = await d.provider(s.connectionId).downloadFile(s.fileId, part, {
          signal: opts.signal,
          onProgress: (received, total) => {
            opts.onProgress?.(received, total || s.remoteSize)
            d.emit({ type: 'transfer-progress', operationId: opId, assetId, received, total: total || s.remoteSize, status: 'in_flight' })
          }
        })
        if (s.remoteMd5 && r.md5 && r.md5 !== s.remoteMd5) throw new CloudError('E_CHECKSUM_MISMATCH', 'The download did not match the Drive checksum')
        if (r.bytes !== s.remoteSize && s.remoteSize > 0) throw new CloudError('E_CHECKSUM_MISMATCH', 'The download was incomplete')
        await rename(part, dest)
        const bytes = (await stat(dest)).size
        d.onCached?.({ assetId, variant: variantFor(s.role, kind), filePath: dest, bytes })
        d.emit({ type: 'transfer-progress', operationId: opId, assetId, received: bytes, total: bytes, status: 'done' })
        return dest
      } catch (e) {
        await rm(part, { force: true }).catch(() => undefined)
        last = toCloudError(e)
        d.emit({ type: 'transfer-progress', operationId: opId, assetId, received: 0, total: s.remoteSize, status: last.code === 'E_INTERRUPTED' ? 'cancelled' : 'failed' })
        if (last.code !== 'E_NOT_FOUND' && last.code !== 'E_QUOTA_EXCEEDED') break
        d.onFallback?.(s, last.code)
      }
    }
    throw last ?? new CloudError('E_UNKNOWN', 'Download failed')
  })().finally(() => inflight.delete(path))
  inflight.set(path, job)
  return job
}
