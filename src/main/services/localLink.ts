import { existsSync, statSync } from 'node:fs'
import { basename, dirname } from 'node:path'
import { getDb, tx } from '../db'
import { walk } from '../scan'

export interface DiskFile {
  path: string
  mtime: number
}

/** `filename|size` → the file on disk. Names are compared case-insensitively. */
export function diskKey(name: string, size: number): string {
  return `${name.toLowerCase()}|${size}`
}

/** A downloaded Drive preview lives here. It is not the copy already in the library folder. */
export function isCacheCopy(p: string): boolean {
  return p.replace(/\//g, '\\').toLowerCase().includes('\\cache\\cloud\\')
}

/** Folders this library was imported from, plus the parents of folders already in the library. */
export function libraryRoots(): string[] {
  const d = getDb()
  const roots = new Set<string>()
  const add = (p: string): void => {
    const path = p.trim()
    if (!path || !existsSync(path)) return
    try {
      if (!statSync(path).isDirectory()) return
    } catch {
      return
    }
    roots.add(path)
  }
  for (const r of d.prepare('SELECT source FROM imports').all() as { source: string }[]) {
    for (const part of r.source.split(';')) add(part)
  }
  // The parent of a library folder (the phone dump that holds 202407_a, 202612_a, …).
  // A single imported file must not pull in its parent — that walks the whole user profile, cache included.
  const parents = new Map<string, number>()
  for (const r of d.prepare("SELECT DISTINCT dir FROM assets WHERE local_present = 1 AND dir NOT LIKE 'Google Drive%'").all() as { dir: string }[]) {
    if (isCacheCopy(r.dir) || r.dir.split(/[\\/]/).some((s) => { const n = s.toLowerCase(); return n === '.photos-hidden' || n === '.photos-deleted' })) continue
    const parent = dirname(r.dir)
    parents.set(parent, (parents.get(parent) ?? 0) + 1)
  }
  for (const [parent, n] of parents) if (n >= 2) add(parent)
  const list = [...roots].sort((a, b) => a.length - b.length)
  return list.filter((r, i) => !list.slice(0, i).some((p) => {
    const a = r.toLowerCase()
    const b = p.toLowerCase()
    return a === b || a.startsWith(b + '\\') || a.startsWith(b + '/')
  }))
}

/**
 * A Drive item and a file already on this computer are the same photo when the name and size match.
 * Point the existing row at the local file instead of keeping a second, Drive-only copy.
 */
export function applyDiskLinks(index: Map<string, DiskFile>): number {
  if (!index.size) return 0
  const d = getDb()
  const pending = d.prepare(`SELECT id, name, size_original FROM assets
    WHERE deleted_at IS NULL AND (
      (local_present = 0 AND cloud_state = 'cloud_only')
      OR original_path LIKE '%\\Cache\\cloud\\%' OR original_path LIKE '%/Cache/cloud/%'
    )`).all() as { id: number; name: string; size_original: number }[]
  if (!pending.length) return 0
  let n = 0
  tx(() => {
    const owner = d.prepare('SELECT id FROM assets WHERE original_path = ? AND id != ?')
    const upd = d.prepare(`UPDATE assets SET original_path = ?, dir = ?, local_present = 1, cloud_state = 'synced', mtime = ?,
      meta_done = CASE WHEN quality IS NULL OR quality = '' OR quality = '[]' THEN 0 ELSE meta_done END
      WHERE id = ?`)
    for (const a of pending) {
      const hit = index.get(diskKey(a.name, a.size_original))
      if (!hit || isCacheCopy(hit.path)) continue
      if (owner.get(hit.path, a.id)) continue
      n += Number(upd.run(hit.path, dirname(hit.path), hit.mtime, a.id).changes)
    }
  })
  return n
}

/** Walk known library folders and attach Drive-only rows to the matching file on disk. */
export async function linkLocalCopies(): Promise<number> {
  const pending = getDb().prepare(`SELECT 1 FROM assets WHERE deleted_at IS NULL AND (
      (local_present = 0 AND cloud_state = 'cloud_only')
      OR original_path LIKE '%\\Cache\\cloud\\%' OR original_path LIKE '%/Cache/cloud/%'
    ) LIMIT 1`).get()
  if (!pending) return 0
  const roots = libraryRoots()
  if (!roots.length) return 0
  const files: { path: string; size: number; mtime: number }[] = []
  for (const root of roots) await walk(root, files)
  const index = new Map<string, DiskFile>()
  for (const f of files) {
    if (isCacheCopy(f.path)) continue
    const key = diskKey(basename(f.path), f.size)
    if (!index.has(key)) index.set(key, { path: f.path, mtime: f.mtime })
  }
  return applyDiskLinks(index)
}
