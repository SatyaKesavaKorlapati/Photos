import { extname } from 'node:path'
import { CloudError, toCloudError } from '../cloud/errors'
import type { CloudProvider, RangeStream } from '../cloud/provider'
import type { SourceRow } from '../cloud/sources'

const VIDEO_MIME: Record<string, string> = { '.mov': 'video/mp4', '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.webm': 'video/webm', '.3gp': 'video/3gpp', '.mkv': 'video/x-matroska', '.avi': 'video/x-msvideo' }

/** Parses a single `bytes=` range against a known total. Returns null for an unsatisfiable range. */
export function parseRange(header: string | null, total: number): { start: number; end: number | null; open: boolean } | null {
  if (!header) return { start: 0, end: null, open: true }
  const m = /bytes=(\d*)-(\d*)/.exec(header)
  if (!m) return { start: 0, end: null, open: true }
  if (!m[1] && m[2]) {
    const n = Number(m[2])
    return { start: Math.max(0, total - n), end: total - 1, open: false }
  }
  const start = Number(m[1] || 0)
  if (total && start >= total) return null
  const end = m[2] ? Math.min(Number(m[2]), total ? total - 1 : Number(m[2])) : null
  if (end !== null && end < start) return null
  return { start, end, open: end === null }
}

/** Drops the first `skip` bytes and stops after `take`, cancelling upstream: used when Drive ignores Range. */
export function sliceStream(src: ReadableStream<Uint8Array>, skip: number, take: number): ReadableStream<Uint8Array> {
  const reader = src.getReader()
  let toSkip = skip
  let left = take
  return new ReadableStream<Uint8Array>({
    async pull(ctrl) {
      for (;;) {
        if (left <= 0) {
          ctrl.close()
          reader.cancel().catch(() => undefined)
          return
        }
        const { done, value } = await reader.read()
        if (done) return ctrl.close()
        let chunk = value
        if (toSkip > 0) {
          if (chunk.length <= toSkip) {
            toSkip -= chunk.length
            continue
          }
          chunk = chunk.subarray(toSkip)
          toSkip = 0
        }
        if (chunk.length > left) chunk = chunk.subarray(0, left)
        left -= chunk.length
        ctrl.enqueue(chunk)
        return
      }
    },
    cancel(reason) {
      return reader.cancel(reason)
    }
  })
}

/** Seek storms: Chromium abandons ranges while scrubbing. Older in-flight requests for the same asset are aborted. */
const inflight = new Map<number, Set<{ ctrl: AbortController; at: number }>>()
const STALE_MS = 250

export interface ProxyOptions {
  provider(connectionId: number): CloudProvider
  now?: () => number
  onFallback?(from: SourceRow, code: string): void
}

/**
 * Streams a cloud video to Chromium with correct 206 semantics and no buffering. Tries each source in priority order,
 * moving on when a copy is gone or its account is out of quota.
 */
export async function serveCloudRange(req: Request, assetId: number, sources: SourceRow[], opts: ProxyOptions): Promise<Response> {
  if (!sources.length) throw new CloudError('E_NOT_FOUND', 'This file is no longer in your Drive')
  const now = opts.now ?? Date.now
  const total = sources[0].remoteSize
  const range = parseRange(req.headers.get('range'), total)
  if (!range) return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${total}`, 'Accept-Ranges': 'bytes' } })

  const set = inflight.get(assetId) ?? new Set()
  inflight.set(assetId, set)
  for (const old of set) if (now() - old.at > STALE_MS) old.ctrl.abort()
  const mine = { ctrl: new AbortController(), at: now() }
  set.add(mine)
  const release = () => {
    set.delete(mine)
    if (!set.size) inflight.delete(assetId)
  }
  req.signal?.addEventListener('abort', () => { mine.ctrl.abort(); release() }, { once: true })

  let last: CloudError | null = null
  for (const s of sources) {
    let up: RangeStream
    try {
      up = await opts.provider(s.connectionId).streamRange(s.fileId, range.start, range.end, mine.ctrl.signal)
    } catch (e) {
      last = toCloudError(e)
      if (last.code !== 'E_NOT_FOUND' && last.code !== 'E_QUOTA_EXCEEDED') break
      opts.onFallback?.(s, last.code)
      continue
    }
    const size = up.totalSize || s.remoteSize
    const start = range.start
    const end = Math.min(range.end ?? size - 1, size - 1)
    const len = end - start + 1
    const type = VIDEO_MIME[extname(s.remotePath).toLowerCase()] ?? (up.contentType.startsWith('video/quicktime') ? 'video/mp4' : up.contentType)
    let body: ReadableStream<Uint8Array> = up.stream
    if (up.status === 200 && start > 0) body = sliceStream(up.stream, start, len)
    else if (up.status === 200 && end < size - 1) body = sliceStream(up.stream, 0, len)
    const tracked = body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({ flush: release }))
    const headers: Record<string, string> = {
      'Content-Type': type,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store',
      'Access-Control-Allow-Origin': '*',
      'Content-Length': String(len)
    }
    if (req.headers.get('range')) {
      return new Response(tracked, { status: 206, headers: { ...headers, 'Content-Range': `bytes ${start}-${end}/${size}` } })
    }
    return new Response(tracked, { status: 200, headers })
  }
  release()
  throw last ?? new CloudError('E_UNKNOWN', 'Stream failed')
}
