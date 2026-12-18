import { createWriteStream, existsSync, rmSync, writeFileSync } from 'node:fs'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import sharp from 'sharp'
import { getDb } from '../db'
import { CloudError, toCloudError } from '../cloud/errors'
import { parseCloudPath } from '../cloud/paths'
import { sourcesFor, type SourceRow } from '../cloud/sources'
import type { CloudProvider, RemoteFile } from '../cloud/provider'
import { cachePath, ensureThumb, getCacheRoot } from '../render'
import { cachedThumbIsCurrent, displayedSource, rememberThumbSource } from './thumbSource'
import { ffmpeg } from '../tools'

export interface ThumbDeps {
  provider(connectionId: number): CloudProvider
  thumbPath(assetId: number): string
  conserve(): boolean
}

const MAX_INFLIGHT = 6
/** Pre-signed thumbnail links from the last listing. Memory only: they expire and are never written to disk. */
const links = new Map<string, string>()
const inflight = new Map<number, Promise<string>>()
const waiting: (() => void)[] = []
let active = 0
let deps: ThumbDeps | null = null
let refreshes = 0
let fetches = 0

export function initThumbnails(d: ThumbDeps): void {
  deps = d
}

export function rememberLinks(files: RemoteFile[]): void {
  for (const f of files) if (f.thumbnailLink) links.set(f.fileId, f.thumbnailLink)
  if (links.size > 50_000) for (const k of [...links.keys()].slice(0, links.size - 50_000)) links.delete(k)
}

export const thumbStats = (): { fetches: number; refreshes: number; cachedLinks: number } => ({ fetches, refreshes, cachedLinks: links.size })

async function slot<T>(fn: () => Promise<T>): Promise<T> {
  if (active >= MAX_INFLIGHT) await new Promise<void>((r) => waiting.push(r))
  active++
  try {
    return await fn()
  } finally {
    active--
    waiting.shift()?.()
  }
}

/** The edited render is what the library shows, so it is preferred for the thumbnail. */
const THUMB_ROLES: SourceRow['role'][] = ['edited', 'primary']

async function fetchFrom(src: SourceRow): Promise<Buffer> {
  const p = deps!.provider(src.connectionId)
  let link = links.get(src.fileId)
  const refresh = async (): Promise<string> => {
    refreshes++
    const fresh = (await p.refreshThumbnailLinks([src.fileId])).get(src.fileId)
    if (!fresh) throw new CloudError('E_NOT_FOUND', 'Drive has no preview for this file')
    links.set(src.fileId, fresh)
    return fresh
  }
  link ??= await refresh()
  try {
    fetches++
    return await p.fetchThumbnail({ fileId: src.fileId, thumbnailLink: link }, 512)
  } catch (e) {
    const ce = toCloudError(e)
    if (ce.code !== 'E_FORBIDDEN' && ce.code !== 'E_NOT_FOUND') throw ce
    links.delete(src.fileId)
    fetches++
    return p.fetchThumbnail({ fileId: src.fileId, thumbnailLink: await refresh() }, 512)
  }
}

/** One video at a time. Grabbing a frame downloads the file, so it must not block photo thumbnails. */
let framing = 0
const frameWait: (() => void)[] = []
async function frameSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (framing >= 1) await new Promise<void>((r) => frameWait.push(r))
  framing++
  try {
    return await fn()
  } finally {
    framing--
    frameWait.shift()?.()
  }
}

/** Last resort when Drive has no preview: a frame of the file that actually plays. */
async function frameOf(src: SourceRow, assetId: number): Promise<Buffer> {
  const provider = deps!.provider(src.connectionId)
  const tmp = join(tmpdir(), `photos-poster-${assetId}-${Date.now()}.mp4`)
  const jpg = `${tmp}.jpg`
  const save = async (end: number | null): Promise<void> => {
    const r = await provider.streamRange(src.fileId, 0, end)
    try {
      await pipeline(Readable.fromWeb(r.stream as import('node:stream/web').ReadableStream), createWriteStream(tmp))
    } finally {
      r.cancel()
    }
  }
  const snap = async (): Promise<void> => {
    await ffmpeg(['-y', '-ss', '0.2', '-i', tmp, '-frames:v', '1', '-vf', 'scale=512:512:force_original_aspect_ratio=decrease', '-q:v', '3', jpg])
  }
  try {
    await save(6 * 1024 * 1024 - 1)
    try {
      await snap()
    } catch {
      await rm(tmp, { force: true })
      await save(null)
      await snap()
    }
    return await readFile(jpg)
  } finally {
    await rm(tmp, { force: true }).catch(() => undefined)
    await rm(jpg, { force: true }).catch(() => undefined)
  }
}

/** Drops video posters that were saved from Drive's cover image, once. The next view stores a real frame. */
export function dropStaleVideoPosters(): void {
  if (!deps || !getCacheRoot()) return
  const marker = join(getCacheRoot(), 'video-frames-v1')
  if (existsSync(marker)) return
  const ids = getDb().prepare("SELECT id FROM assets WHERE kind = 'video' AND deleted_at IS NULL").all() as { id: number }[]
  for (const { id } of ids) {
    for (const p of [deps.thumbPath(id), cachePath('previews', id)]) {
      try { rmSync(p) } catch { /* already gone */ }
    }
  }
  getDb().prepare("UPDATE assets SET thumb_done = 0, thumb_cached = 0 WHERE kind = 'video' AND deleted_at IS NULL").run()
  writeFileSync(marker, '1')
}

/** Writes the thumbnail of a cloud asset into the permanent cache. Videos use a real frame, not Drive's cover still. */
export function hydrateThumb(assetId: number, force = false): Promise<string> {
  if (!deps) return Promise.reject(new CloudError('E_UNKNOWN', 'cloud thumbnails not initialised'))
  const hit = inflight.get(assetId)
  if (hit) return hit
  const out = deps.thumbPath(assetId)
  const job = (async () => {
    if (!force && await cachedThumbIsCurrent(assetId, out)) {
      getDb().prepare('UPDATE assets SET thumb_cached = 1, thumb_done = 1 WHERE id = ? AND (thumb_cached = 0 OR thumb_done = 0)').run(assetId)
      return out
    }
    const all = sourcesFor(assetId)
    const want = parseCloudPath(displayedSource(assetId) ?? '')
    const ranked = [...all.filter((x) => x.role === 'edited'), ...all.filter((x) => x.role === 'primary')].filter((x) => THUMB_ROLES.includes(x.role))
    const match = want ? ranked.find((s) => s.connectionId === want.connectionId && s.fileId === want.fileId) : undefined
    const ordered = match ? [match, ...ranked.filter((s) => s !== match)] : ranked
    if (!ordered.length) throw new CloudError('E_NOT_FOUND', 'No cloud source for this item')
    const kind = (getDb().prepare('SELECT kind, original_path FROM assets WHERE id = ?').get(assetId) as { kind: string; original_path: string } | undefined)
    if (kind?.kind === 'video') {
      const ref = parseCloudPath(kind.original_path)
      const src = ordered.find((s) => s.fileId === ref?.fileId) ?? ordered.find((s) => s.role === 'primary') ?? ordered[0]
      // Drive's preview shows up immediately. Downloading the video for a frame is only the fallback.
      let raw: Buffer
      try {
        raw = await slot(() => fetchFrom(src))
      } catch (e) {
        const ce = toCloudError(e)
        if (ce.code === 'E_OFFLINE' || ce.code === 'E_REAUTH_REQUIRED') throw ce
        raw = await frameSlot(() => frameOf(src, assetId))
      }
      const jpeg = await sharp(raw, { failOn: 'none' }).rotate().resize(512, 512, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 82 }).toBuffer()
      await mkdir(dirname(out), { recursive: true })
      const tmp = `${out}.part`
      await writeFile(tmp, jpeg)
      await rename(tmp, out)
      getDb().prepare('UPDATE assets SET thumb_cached = 1, thumb_done = 1 WHERE id = ?').run(assetId)
      rememberThumbSource(assetId)
      return out
    }
    let last: CloudError | null = null
    for (const src of ordered) {
      try {
        const raw = await slot(() => fetchFrom(src))
        const jpeg = await sharp(raw, { failOn: 'none' }).rotate().resize(512, 512, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 82 }).toBuffer({ resolveWithObject: true })
        await mkdir(dirname(out), { recursive: true })
        const tmp = `${out}.part`
        await writeFile(tmp, jpeg.data)
        await rename(tmp, out)
        getDb().prepare('UPDATE assets SET thumb_cached = 1, thumb_done = 1 WHERE id = ?').run(assetId)
        rememberThumbSource(assetId)
        return out
      } catch (e) {
        last = toCloudError(e)
        if (last.code === 'E_OFFLINE' || last.code === 'E_REAUTH_REQUIRED') break
      }
    }
    getDb().prepare('UPDATE assets SET thumb_cached = 0 WHERE id = ?').run(assetId)
    throw last ?? new CloudError('E_UNKNOWN', 'Thumbnail unavailable')
  })().finally(() => inflight.delete(assetId))
  inflight.set(assetId, job)
  return job
}

let warming = false

/**
 * After a listing, every cloud asset whose link is still in memory is fetched in the background, newest first.
 * Those fetches cost no API quota; assets without a fresh link wait for the viewport to ask for them.
 */
export async function warmThumbs(onProgress?: (done: number) => void): Promise<number> {
  if (!deps || warming) return 0
  warming = true
  let done = 0
  try {
    const d = getDb()
    const rows = d.prepare(`SELECT a.id, s.cloud_file_id fileId FROM assets a JOIN cloud_asset_sources s ON s.asset_id = a.id AND s.role IN ('primary', 'edited')
      WHERE a.local_present = 0 AND a.thumb_cached = 0 AND a.cloud_state <> 'missing' ORDER BY a.taken_at DESC`).all() as { id: number; fileId: string }[]
    const ids = [...new Set(rows.filter((r) => links.has(r.fileId)).map((r) => r.id))]
    for (let i = 0; i < ids.length; i += MAX_INFLIGHT * 2) {
      if (deps.conserve()) break
      await Promise.all(ids.slice(i, i + MAX_INFLIGHT * 2).map((id) => hydrateThumb(id).then(() => done++).catch(() => undefined)))
      onProgress?.(done)
    }
  } finally {
    warming = false
  }
  return done
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
let refreshing = false

/**
 * Replaces thumbnails that were saved before we recorded which file they came from.
 * The old picture stays on screen until the new one is written, then `onReady` lets the grid swap it.
 */
export function refreshStaleThumbs(onReady?: (id: number) => void): void {
  if (!deps || refreshing) return
  refreshing = true
  void (async () => {
    try {
      const ids = (getDb().prepare(`SELECT id FROM assets
        WHERE COALESCE(thumb_gen, 0) = 0
          AND (original_path LIKE 'cloud://%' OR IFNULL(edited_path, '') LIKE 'cloud://%' OR IFNULL(user_render, '') LIKE 'cloud://%')
        ORDER BY dir, taken_at DESC`).all() as { id: number }[]).map((r) => r.id)
      for (const id of ids) {
        while (active >= MAX_INFLIGHT - 2) await sleep(150)
        const gen = getDb().prepare('SELECT COALESCE(thumb_gen, 0) g FROM assets WHERE id = ?').get(id) as { g: number } | undefined
        if (gen && gen.g > 0) continue
        try {
          const want = displayedSource(id)
          if (want && !want.startsWith('cloud://')) await ensureThumb(id, 'low', true)
          else await hydrateThumb(id, true)
          onReady?.(id)
        } catch { /* the old thumbnail stays; the next pass tries again */ }
      }
    } finally {
      refreshing = false
    }
  })()
}

/** Regenerates thumbnails that never saved. Videos are first, and each click only queues a batch. */
export function repairThumbs(): number {
  if (!deps) return 0
  const rows = getDb().prepare(`SELECT id, local_present FROM assets
    WHERE deleted_at IS NULL AND (thumb_cached = 0 OR thumb_done <> 1)
    ORDER BY CASE kind WHEN 'video' THEN 0 ELSE 1 END, taken_at DESC LIMIT 400`).all() as { id: number; local_present: number }[]
  for (const r of rows) {
    void (r.local_present ? ensureThumb(r.id, 'low') : hydrateThumb(r.id)).catch(() => undefined)
  }
  return rows.length
}

/** Warms thumbnails just ahead of the viewport. Skipped in conserve mode. */
export function prefetchThumbs(assetIds: number[]): number {
  if (!deps || deps.conserve()) return 0
  const d = getDb()
  const ids = assetIds.slice(0, 60).filter((id) => {
    const r = d.prepare('SELECT local_present, thumb_cached FROM assets WHERE id = ?').get(id) as { local_present: number; thumb_cached: number } | undefined
    return r && !r.local_present && !r.thumb_cached && !inflight.has(id)
  })
  for (const id of ids) hydrateThumb(id).catch(() => undefined)
  return ids.length
}
