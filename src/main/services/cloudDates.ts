import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import exifr from 'exifr'
import { getDb } from '../db'
import { CloudError } from '../cloud/errors'
import { providerFor } from '../cloud/service'
import { ffprobe } from '../tools'
import { driveTime, nameDate } from '../util/captureTime'

const DAY = 86_400_000

interface Row {
  id: number
  name: string
  kind: string
  taken_at: number
  size_original: number
  fileId: string
  connectionId: number
}

/** Photos Drive indexed with the upload time instead of the camera time. */
function suspects(): Row[] {
  return getDb().prepare(`SELECT a.id, a.name, a.kind, a.taken_at, a.size_original,
      s.cloud_file_id AS fileId, s.cloud_connection_id AS connectionId
    FROM assets a
    JOIN cloud_asset_sources s ON s.asset_id = a.id AND s.role = 'primary'
    WHERE a.deleted_at IS NULL AND a.local_present = 0
      AND a.original_path LIKE 'cloud:%'
      AND ABS(a.taken_at - a.imported_at) < 3 * ?`).all(DAY) as unknown as Row[]
}

async function timeInFile(buf: Buffer, name: string, kind: string): Promise<number | null> {
  if (kind === 'photo') {
    try {
      const tags = await exifr.parse(buf, { reviveValues: false, translateValues: false })
      const raw = tags?.DateTimeOriginal ?? tags?.CreateDate ?? tags?.DateTimeDigitized ?? tags?.ModifyDate
      return driveTime(typeof raw === 'string' ? raw : raw?.rawValue) ?? (raw instanceof Date ? raw.getTime() : null)
    } catch {
      return null
    }
  }
  if (buf.length > 80 * 1024 * 1024) return null
  const dir = mkdtempSync(join(tmpdir(), 'photos-date-'))
  const file = join(dir, name.replace(/[<>:"/\\|?*]/g, '_'))
  try {
    writeFileSync(file, buf)
    const p = await ffprobe(file)
    const tags = { ...(p.format?.tags ?? {}), ...(p.streams?.find((s) => s.codec_type === 'video')?.tags ?? {}) }
    const creation = tags['com.apple.quicktime.creationdate'] || tags.creation_time
    if (typeof creation === 'string') {
      const t = Date.parse(creation)
      if (!Number.isNaN(t) && t > Date.UTC(1971, 0, 1)) return t
    }
    return null
  } catch {
    return null
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/**
 * Re-reads capture dates for cloud-only photos that landed on the day they were uploaded.
 * Drive's file listing often omits EXIF, so this asks for the file's own metadata and,
 * when that is still the upload time, reads the date out of the photo.
 */
export async function repairCloudDates(): Promise<number> {
  const rows = suspects()
  if (!rows.length) return 0
  const upd = getDb().prepare('UPDATE assets SET taken_at = ? WHERE id = ? AND ABS(taken_at - ?) < 3 * ?')
  let fixed = 0
  for (const r of rows) {
    const fromName = nameDate(r.name)
    if (fromName && Math.abs(fromName - r.taken_at) > DAY) {
      fixed += Number(upd.run(fromName, r.id, r.taken_at, DAY).changes ?? 0)
      continue
    }
    let shot: number | null = null
    try {
      const meta = await providerFor(r.connectionId).getMetadata(r.fileId)
      shot = driveTime(meta?.imageMeta?.time)
      if (shot && Math.abs(shot - r.taken_at) < 2 * 60_000) shot = null
      if (!shot && r.size_original > 0 && r.size_original < 80 * 1024 * 1024 && (r.kind === 'photo' || r.size_original < 80 * 1024 * 1024)) {
        const buf = await providerFor(r.connectionId).readFile(r.fileId)
        shot = await timeInFile(buf, r.name, r.kind)
      }
    } catch (e) {
      if (e instanceof CloudError && (e.code === 'E_QUOTA_EXCEEDED' || e.code === 'E_OFFLINE' || e.code === 'E_REAUTH_REQUIRED')) break
      continue
    }
    if (shot && Math.abs(shot - r.taken_at) > DAY) fixed += Number(upd.run(shot, r.id, r.taken_at, DAY).changes ?? 0)
  }
  return fixed
}
