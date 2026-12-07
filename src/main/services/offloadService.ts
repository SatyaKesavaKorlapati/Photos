import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { rename, stat, unlink } from 'node:fs/promises'
import sharp from 'sharp'
import { CloudError, toCloudError } from '../cloud/errors'
import { cloudPath, isCloudPath } from '../cloud/paths'
import { sourcesFor, type SourceRow } from '../cloud/sources'
import type { CloudProvider } from '../cloud/provider'
import { getDb, tx } from '../db'
import { md5File } from '../util/checksum'
import type { SourceRole } from '../util/livePhoto'
import type { CloudErrorCode, CloudEvent, OffloadCandidate, OffloadPlan, OffloadPreset, OffloadResult } from '../../shared/cloudContract'

export interface OffloadDeps {
  provider(connectionId: number): CloudProvider
  thumbPath(assetId: number): string
  emit(ev: CloudEvent): void
  now?: () => number
}

const TOKEN_TTL_MS = 5 * 60_000
const MIN_THUMB_BYTES = 1024
const DEFAULT_TARGET = 10 * 2 ** 30
const YEAR_MS = 365 * 86_400_000

/** Path columns an asset's original files live in, and the source role that must back each one up. */
const FILE_COLUMNS: { column: 'original_path' | 'edited_path' | 'live_path' | 'live_edited_path' | 'aae_path'; role: SourceRole }[] = [
  { column: 'original_path', role: 'primary' },
  { column: 'edited_path', role: 'edited' },
  { column: 'live_path', role: 'live_video' },
  { column: 'live_edited_path', role: 'live_edited' },
  { column: 'aae_path', role: 'sidecar_aae' }
]

interface AssetFiles {
  id: number
  name: string
  kind: 'photo' | 'video'
  taken_at: number | null
  original_path: string
  edited_path: string | null
  live_path: string | null
  live_edited_path: string | null
  aae_path: string | null
  sidecars: string | null
  size_total: number | null
  local_present: number
  keep_offline: number
  cloud_state: string
  deleted_at: number | null
}

let deps: OffloadDeps | null = null
const plans = new Map<string, { ids: Set<number>; expiresAt: number }>()

export const initOffload = (d: OffloadDeps): void => { deps = d }
const now = (): number => (deps?.now ?? Date.now)()

/** The spec's eligibility query, plus: not in the trash, and every original file has a checksummed cloud twin. */
const ELIGIBLE = `SELECT a.id, a.name, a.kind, a.taken_at, COALESCE(a.size_total, a.size_original, 0) bytes FROM assets a
  WHERE a.local_present = 1 AND a.keep_offline = 0 AND a.cloud_state = 'synced' AND a.deleted_at IS NULL
    AND (a.thumb_cached = 1 OR a.thumb_done = 1)
    AND EXISTS (SELECT 1 FROM cloud_asset_sources s WHERE s.asset_id = a.id AND s.role = 'primary' AND s.remote_md5 IS NOT NULL)`

export function offloadCandidates(preset: OffloadPreset, targetBytes?: number, assetIds?: number[]): OffloadPlan {
  const d = getDb()
  let sql = ELIGIBLE
  const args: (number | string)[] = []
  if (assetIds?.length) {
    sql += ` AND a.id IN (${assetIds.map(() => '?').join(',')})`
    args.push(...assetIds)
  }
  if (preset === 'largest-videos') sql += " AND a.kind = 'video'"
  if (preset === 'older-than-year') {
    sql += ' AND COALESCE(a.taken_at, a.mtime) < ?'
    args.push(now() - YEAR_MS)
  }
  sql += ' ORDER BY bytes DESC, a.id'
  let rows = d.prepare(sql).all(...args) as unknown as (OffloadCandidate & { taken_at: number | null })[]
  const eligibleCount = rows.length
  if (preset === 'largest-videos' && !assetIds?.length) {
    const target = targetBytes ?? DEFAULT_TARGET
    let sum = 0
    rows = rows.filter((r) => (sum < target ? ((sum += r.bytes), true) : false))
  }
  const candidates = rows.map((r) => ({ id: r.id, name: r.name, bytes: r.bytes, kind: r.kind, takenAt: r.taken_at ?? 0 }))
  for (const [k, p] of plans) if (p.expiresAt < now()) plans.delete(k)
  const confirmToken = randomUUID()
  const expiresAt = now() + TOKEN_TTL_MS
  plans.set(confirmToken, { ids: new Set(candidates.map((c) => c.id)), expiresAt })
  return { preset, candidates, totalBytes: candidates.reduce((n, c) => n + c.bytes, 0), eligibleCount, confirmToken, expiresAt }
}

class GateError extends Error {
  constructor(readonly gate: number, message: string, readonly code: CloudErrorCode | 'E_GATE' = 'E_GATE') {
    super(message)
  }
}

interface VerifiedFile {
  column: (typeof FILE_COLUMNS)[number]['column'] | 'sidecar'
  local: string
  source: SourceRow
  bytes: number
  md5: string
}

/** Gates 1–3 for one local file: the cloud copy exists, has the same size, and the same MD5 (no checksum, no deletion). */
async function verifyFile(assetId: number, column: VerifiedFile['column'], local: string, role: SourceRole, name: string): Promise<VerifiedFile> {
  const d = deps!
  const candidates = sourcesFor(assetId, [role]).filter((s) => s.status === 'active')
  if (!candidates.length) throw new GateError(1, `${name}: no copy in a connected Drive`)
  const st = await stat(local).catch(() => null)
  if (!st) throw new GateError(2, `${name}: the local file is missing`)
  let last: GateError | null = null
  let localMd5: string | null = null
  for (const s of candidates) {
    try {
      const remote = await d.provider(s.connectionId).getMetadata(s.fileId)
      if (!remote || remote.trashed) throw new GateError(1, `${name}: not found in ${s.accountEmail}`)
      if (remote.size !== st.size) throw new GateError(2, `${name}: size differs (${st.size} here, ${remote.size} in Drive)`)
      if (!remote.md5) throw new GateError(3, `${name}: Drive has no checksum for this file`, 'E_NO_CHECKSUM')
      localMd5 ??= await md5File(local)
      if (localMd5 !== remote.md5) throw new GateError(3, `${name}: contents differ from the Drive copy`, 'E_CHECKSUM_MISMATCH')
      return { column, local, source: s, bytes: st.size, md5: localMd5 }
    } catch (e) {
      if (e instanceof GateError) last = e
      else {
        const ce = toCloudError(e)
        // Network trouble is not evidence about the file: stop this asset rather than try weaker sources.
        throw new GateError(1, `${name}: ${ce.message}`, ce.code)
      }
    }
  }
  throw last!
}

/** Gate 4: a decodable JPEG thumbnail of real size, so the grid never shows a hole for an offloaded item. */
async function verifyThumb(assetId: number): Promise<void> {
  const p = deps!.thumbPath(assetId)
  const st = await stat(p).catch(() => null)
  if (!st || st.size < MIN_THUMB_BYTES) throw new GateError(4, 'No cached thumbnail yet')
  const meta = await sharp(p).metadata().catch(() => null)
  if (!meta || meta.format !== 'jpeg' || !meta.width) throw new GateError(4, 'The cached thumbnail is unreadable')
}

function logSkip(assetId: number, code: string, reason: string): void {
  getDb().prepare(`INSERT INTO cloud_operations (operation, asset_id, status, retries, max_retries, last_error_code, last_error, created_at, completed_at)
    VALUES ('FREE_LOCAL', ?, 'failed', 0, 0, ?, ?, ?, ?)`).run(assetId, code, reason, now(), now())
}

/**
 * Removes local originals that are verified in the cloud. Only callable with a fresh token from `offloadCandidates`,
 * and only for assets that plan contained. Each asset passes all four gates for every one of its files, or is skipped.
 */
export async function freeUpLocalSpace(assetIds: number[], confirmToken: string): Promise<OffloadResult> {
  if (!deps) throw new CloudError('E_UNKNOWN', 'offload not initialised')
  const plan = plans.get(confirmToken)
  plans.delete(confirmToken)
  if (!plan || plan.expiresAt < now()) throw new CloudError('E_UNKNOWN', 'This review has expired. Review the items again before freeing up space.')
  const ids = [...new Set(assetIds)].filter((id) => plan.ids.has(id))
  if (ids.length !== new Set(assetIds).size) throw new CloudError('E_UNKNOWN', 'Some items were not part of the reviewed list.')

  const d = getDb()
  const result: OffloadResult = { offloaded: 0, freedBytes: 0, skipped: [] }
  let done = 0
  for (const id of ids) {
    const a = d.prepare('SELECT * FROM assets WHERE id = ?').get(id) as unknown as AssetFiles | undefined
    const skip = (reason: string, code: CloudErrorCode | 'E_GATE') => {
      result.skipped.push({ id, name: a?.name ?? `#${id}`, reason, code })
      logSkip(id, code, reason)
    }
    try {
      if (!a) throw new GateError(1, 'Item no longer exists')
      if (!a.local_present || a.keep_offline || a.cloud_state !== 'synced' || a.deleted_at) throw new GateError(1, 'Item is no longer eligible (kept offline, conflicted, deleted or already offloaded)')
      const verified: VerifiedFile[] = []
      for (const { column, role } of FILE_COLUMNS) {
        const p = a[column]
        if (!p || isCloudPath(p)) continue
        if (!existsSync(p)) {
          if (column === 'original_path') throw new GateError(2, `${a.name}: the local file is missing`)
          continue
        }
        verified.push(await verifyFile(id, column, p, role, p.split(/[\\/]/).pop()!))
      }
      for (const p of JSON.parse(a.sidecars || '[]') as string[]) {
        if (!isCloudPath(p) && existsSync(p)) verified.push(await verifyFile(id, 'sidecar', p, 'sidecar', p.split(/[\\/]/).pop()!))
      }
      if (!verified.some((v) => v.column === 'original_path')) throw new GateError(2, 'Original not verified')
      await verifyThumb(id)
      await removeVerified(verified)
      const bytes = verified.reduce((n, v) => n + v.bytes, 0)
      const original = verified.find((v) => v.column === 'original_path')!
      tx(() => {
        const set = verified.filter((v) => v.column !== 'sidecar').map((v) => `${v.column} = ?`)
        const vals = verified.filter((v) => v.column !== 'sidecar').map((v) => cloudPath(v.source.connectionId, v.source.fileId))
        const sidecars = (JSON.parse(a.sidecars || '[]') as string[]).map((p) => {
          const v = verified.find((x) => x.column === 'sidecar' && x.local === p)
          return v ? cloudPath(v.source.connectionId, v.source.fileId) : p
        })
        d.prepare(`UPDATE assets SET ${set.join(', ')}, sidecars = ?, local_present = 0, cloud_state = 'cloud_only', local_md5 = ?, cloud_verified_at = ?,
            offloaded_at = ?, offloaded_bytes = ? WHERE id = ?`)
          .run(...vals, JSON.stringify(sidecars), original.md5, now(), now(), bytes, id)
        const vs = d.prepare('UPDATE cloud_asset_sources SET verified_at = ? WHERE cloud_connection_id = ? AND cloud_file_id = ?')
        for (const v of verified) vs.run(now(), v.source.connectionId, v.source.fileId)
      })
      result.offloaded++
      result.freedBytes += bytes
    } catch (e) {
      if (e instanceof GateError) skip(e.message, e.code)
      else {
        const ce = toCloudError(e)
        skip(ce.message, ce.code)
      }
    }
    done++
    deps.emit({ type: 'offload-progress', done, total: ids.length, freedBytes: result.freedBytes })
  }
  if (result.offloaded) deps.emit({ type: 'asset-state-changed', assetIds: ids })
  return result
}

/**
 * All-or-nothing removal of one asset's files: each is first renamed aside (which fails while another app holds it),
 * and only when every rename succeeded are they unlinked. Otherwise every file is put back.
 */
async function removeVerified(files: VerifiedFile[]): Promise<void> {
  const moved: { from: string; to: string }[] = []
  try {
    for (const f of files) {
      const to = `${f.local}.photos-offload`
      await rename(f.local, to)
      moved.push({ from: f.local, to })
    }
  } catch (e) {
    for (const m of moved.reverse()) await rename(m.to, m.from).catch(() => undefined)
    throw new GateError(0, `A file is in use by another app (${(e as NodeJS.ErrnoException).code ?? 'locked'}). Close it and try again.`)
  }
  for (const m of moved) await unlink(m.to).catch(() => undefined)
}
