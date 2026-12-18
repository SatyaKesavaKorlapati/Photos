import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, rename, rmdir, unlink } from 'node:fs/promises'
import { basename, dirname, extname, join, relative, sep } from 'node:path'
import { getDb } from '../db'
import { isCloudPath } from '../cloud/paths'
import { isCacheCopy, libraryRoots } from './localLink'

/** Folder names inserted under the library root. The scanner skips dot-directories, so these files are not imported again. */
export const HIDDEN_DIR = '.photos-hidden'
export const DELETED_DIR = '.photos-deleted'

const PATH_COLS = ['original_path', 'edited_path', 'live_path', 'live_edited_path', 'aae_path'] as const

type AssetRow = {
  id: number
  name: string
  dir: string
  original_path: string
  edited_path: string | null
  live_path: string | null
  live_edited_path: string | null
  aae_path: string | null
  sidecars: string
}

const binName = (segment: string): boolean => {
  const name = segment.toLowerCase()
  return name === HIDDEN_DIR || name === DELETED_DIR
}

export function isParkedPath(p: string): boolean {
  return p.split(/[\\/]/).some(binName)
}

/** Drops a hidden or deleted segment so the file lands back where it was. */
export function unparkPath(file: string): string {
  const parts = file.split(/[\\/]/)
  const i = parts.findIndex(binName)
  if (i < 0) return file
  parts.splice(i, 1)
  return parts.join(sep)
}

/** `root/202407_a/IMG.jpg` → `root/.photos-hidden/202407_a/IMG.jpg`. */
export function parkPath(file: string, roots: string[], bin = HIDDEN_DIR): string {
  const bare = unparkPath(file)
  const norm = bare.replace(/\//g, sep)
  const lower = norm.toLowerCase()
  let best: string | null = null
  for (const root of roots) {
    const r = root.replace(/\//g, sep).replace(/[\\/]+$/, '')
    const rl = r.toLowerCase()
    if (lower === rl || lower.startsWith(rl + sep)) {
      if (!best || r.length > best.length) best = r
    }
  }
  if (best) return join(best, bin, relative(best, norm))
  return join(dirname(norm), bin, basename(norm))
}

const marked = new Set<string>()

function markHiddenFolder(dir: string): void {
  const parts = dir.split(sep)
  const i = parts.findIndex((s) => s.toLowerCase() === HIDDEN_DIR || s.toLowerCase() === DELETED_DIR)
  if (i < 0) return
  const folder = parts.slice(0, i + 1).join(sep)
  const key = folder.toLowerCase()
  if (marked.has(key)) return
  marked.add(key)
  if (process.platform === 'win32') execFile('attrib', ['+h', folder], () => undefined)
}

async function freeDest(dest: string): Promise<string> {
  if (!existsSync(dest)) return dest
  const dir = dirname(dest)
  const ext = extname(dest)
  const stem = basename(dest, ext)
  for (let n = 2; n < 1000; n++) {
    const candidate = join(dir, `${stem} (${n})${ext}`)
    if (!existsSync(candidate)) return candidate
  }
  return dest
}

async function moveFile(src: string, dest: string): Promise<void> {
  await mkdir(dirname(dest), { recursive: true })
  try {
    await rename(src, dest)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EXDEV') throw e
    await copyFile(src, dest)
    await unlink(src)
  }
}

async function pruneEmpty(start: string): Promise<void> {
  let cur = start
  for (let n = 0; n < 12; n++) {
    if (!isParkedPath(cur) && !binName(basename(cur))) return
    try {
      await rmdir(cur)
    } catch {
      return
    }
    if (binName(basename(cur))) return
    cur = dirname(cur)
  }
}

async function shift(p: string | null, bin: string | null, roots: string[]): Promise<string | null> {
  if (!p || isCloudPath(p) || isCacheCopy(p)) return p
  const dest = bin ? parkPath(p, roots, bin) : unparkPath(p)
  if (dest === p) return p
  if (!existsSync(p)) return existsSync(dest) ? dest : p
  const finalDest = await freeDest(dest)
  await moveFile(p, finalDest)
  if (bin) markHiddenFolder(dirname(finalDest))
  else await pruneEmpty(dirname(p))
  return finalDest
}

async function relocateRow(row: AssetRow, bin: string | null, roots: string[]): Promise<boolean> {
  let sidecars: string[] = []
  try {
    sidecars = JSON.parse(row.sidecars || '[]')
  } catch {
    sidecars = []
  }
  const next: Record<(typeof PATH_COLS)[number], string | null> = {
    original_path: row.original_path,
    edited_path: row.edited_path,
    live_path: row.live_path,
    live_edited_path: row.live_edited_path,
    aae_path: row.aae_path
  }
  let moved = false
  for (const col of PATH_COLS) {
    const before = next[col]
    const after = await shift(before, bin, roots).catch(() => before)
    next[col] = after
    if (after !== before) moved = true
  }
  const nextSidecars: string[] = []
  for (const p of sidecars) {
    const after = await shift(p, bin, roots).catch(() => p)
    nextSidecars.push(after ?? p)
    if (after !== p) moved = true
  }
  if (!moved) return false
  const original = next.original_path || row.original_path
  const dir = isCloudPath(original) ? row.dir : dirname(original)
  const name = isCloudPath(original) ? row.name : basename(original)
  getDb()
    .prepare(`UPDATE assets SET original_path = ?, edited_path = ?, live_path = ?, live_edited_path = ?, aae_path = ?, sidecars = ?, dir = ?, name = ? WHERE id = ?`)
    .run(next.original_path, next.edited_path, next.live_path, next.live_edited_path, next.aae_path, JSON.stringify(nextSidecars), dir, name, row.id)
  return true
}

const BIN_SQL = `SELECT id, name, dir, original_path, edited_path, live_path, live_edited_path, aae_path, sidecars, hidden, deleted_at FROM assets WHERE id IN `

type Flagged = AssetRow & { hidden: number; deleted_at: number | null }

/** Hidden items live under `.photos-hidden`. Deleted items live under `.photos-deleted`, even if they were hidden. */
export function binFor(hidden: boolean, deleted: boolean): string | null {
  if (deleted) return DELETED_DIR
  if (hidden) return HIDDEN_DIR
  return null
}

/** Moves each asset's files into the folder that matches its hidden and deleted flags. */
export async function placeLibraryFiles(ids: number[]): Promise<number> {
  if (!ids.length) return 0
  const rows = getDb().prepare(`${BIN_SQL}(${ids.map(() => '?').join(',')})`).all(...ids) as Flagged[]
  const roots = libraryRoots()
  let n = 0
  for (const row of rows) {
    if (await relocateRow(row, binFor(!!row.hidden, row.deleted_at != null), roots)) n++
  }
  return n
}

/** Moves the asset's files into or out of `.photos-hidden`, keeping the path under the library root. */
export async function relocateHidden(ids: number[], hidden: boolean): Promise<number> {
  if (!ids.length) return 0
  const rows = getDb().prepare(`${BIN_SQL}(${ids.map(() => '?').join(',')})`).all(...ids) as Flagged[]
  const roots = libraryRoots()
  let n = 0
  for (const row of rows) {
    const deleted = row.deleted_at != null
    if (await relocateRow(row, binFor(hidden, deleted), roots)) n++
  }
  return n
}

/** Deletes only copies that already sit in `.photos-deleted`. Originals that were never moved are left alone. */
export async function removeDeletedCopies(ids: number[]): Promise<void> {
  if (!ids.length) return
  const rows = getDb().prepare(`${BIN_SQL}(${ids.map(() => '?').join(',')})`).all(...ids) as Flagged[]
  for (const row of rows) {
    let sidecars: string[] = []
    try { sidecars = JSON.parse(row.sidecars || '[]') } catch { sidecars = [] }
    const paths = [row.original_path, row.edited_path, row.live_path, row.live_edited_path, row.aae_path, ...sidecars]
    for (const p of paths) {
      if (!p || isCloudPath(p) || !isParkedPath(p) || !p.split(/[\\/]/).some((s) => s.toLowerCase() === DELETED_DIR)) continue
      await unlink(p).catch(() => undefined)
    }
  }
}

/** Parks files that are already flagged hidden but still sitting in the library folders. */
export async function parkAlreadyHidden(): Promise<number> {
  const rows = getDb().prepare(`SELECT id, original_path FROM assets WHERE hidden = 1 AND deleted_at IS NULL`).all() as { id: number; original_path: string }[]
  const ids = rows.filter((r) => r.original_path && !isCloudPath(r.original_path) && !isParkedPath(r.original_path)).map((r) => r.id)
  return relocateHidden(ids, true)
}
