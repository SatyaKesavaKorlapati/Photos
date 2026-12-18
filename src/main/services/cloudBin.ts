import { appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { getDb } from '../db'
import { purgeAssets } from '../queries'
import { ensureOwnedDir, fullDriveAvailable, moveOwnedFile } from '../cloud/google/fullDrive'
import { providerFor } from '../cloud/service'
import { sourcesFor } from '../cloud/sources'
import { DELETED_DIR, HIDDEN_DIR, binFor, removeDeletedCopies } from './hideFiles'

const folderIds = new Map<string, Promise<string>>()

function retarget(path: string, bin: string | null): string {
  const parts = path.split('/').filter((s) => s && s !== HIDDEN_DIR && s !== DELETED_DIR)
  return bin ? [bin, ...parts].join('/') : parts.join('/')
}

async function ensureDir(connectionId: number, rootId: string, dir: string): Promise<string> {
  const key = `${connectionId}\0${dir}`
  const cached = folderIds.get(key)
  if (cached) return cached
  const job = (async () => {
    let parent = rootId
    if (!dir) return parent
    let acc = ''
    const provider = providerFor(connectionId)
    for (const name of dir.split('/')) {
      acc = acc ? `${acc}/${name}` : name
      const partKey = `${connectionId}\0${acc}`
      let next = folderIds.get(partKey)
      if (!next) {
        const here = parent
        next = provider.ensureFolder(here, name)
        folderIds.set(partKey, next)
      }
      parent = await next
    }
    return parent
  })()
  folderIds.set(key, job)
  return job
}

let announced = false

function noteBin(line: string): void {
  const dir = process.env.PHOTOS_USER_DATA || join(process.env.APPDATA ?? '', 'Photos')
  appendFileSync(join(dir, 'bin-sync.log'), `${new Date().toISOString()} ${line}\n`)
}

/** Moves each Drive copy into `.photos-hidden` or `.photos-deleted`, or back out, matching the library flags. */
export async function relocateCloud(ids: number[]): Promise<void> {
  if (!ids.length) return
  if (!announced) {
    announced = true
    noteBin(`grant ${fullDriveAvailable() ? 'yes' : 'no'}`)
  }
  const d = getDb()
  const flags = d.prepare(`SELECT id, hidden, deleted_at FROM assets WHERE id IN (${ids.map(() => '?').join(',')})`).all(...ids) as { id: number; hidden: number; deleted_at: number | null }[]
  const rootOf = d.prepare('SELECT root_folder_id FROM cloud_connections WHERE id = ?')
  const pathUp = d.prepare('UPDATE cloud_asset_sources SET remote_path = ? WHERE cloud_connection_id = ? AND cloud_file_id = ?')
  for (const row of flags) {
    const bin = binFor(!!row.hidden, row.deleted_at != null)
    for (const src of sourcesFor(row.id)) {
      const next = retarget(src.remotePath.replace(/\\/g, '/'), bin)
      if (next === src.remotePath.replace(/\\/g, '/')) continue
      const root = rootOf.get(src.connectionId) as { root_folder_id: string } | undefined
      if (!root?.root_folder_id) continue
      const dir = next.includes('/') ? next.slice(0, next.lastIndexOf('/')) : ''
      try {
        const owned = await ensureOwnedDir(root.root_folder_id, dir)
        if (owned && await moveOwnedFile(src.fileId, owned)) {
          pathUp.run(next, src.connectionId, src.fileId)
          continue
        }
        const parent = await ensureDir(src.connectionId, root.root_folder_id, dir)
        await providerFor(src.connectionId).moveFile(src.fileId, parent)
        pathUp.run(next, src.connectionId, src.fileId)
      } catch (e) {
        folderIds.clear()
        noteBin(`move failed ${e instanceof Error ? e.message : 'error'}`)
      }
    }
  }
}

/** Removes library entries that have been in Recently Deleted longer than `days`. Never means no sweep. */
export async function expireDeleted(days: number): Promise<number> {
  if (!days || days < 0) return 0
  const cutoff = Date.now() - days * 24 * 60 * 60 * 1000
  const ids = (getDb().prepare('SELECT id FROM assets WHERE deleted_at IS NOT NULL AND deleted_at < ?').all(cutoff) as { id: number }[]).map((r) => r.id)
  if (!ids.length) return 0
  await removeDeletedCopies(ids)
  for (const id of ids) {
    for (const src of sourcesFor(id)) {
      if (!src.remotePath.split('/').some((s) => s.toLowerCase() === DELETED_DIR)) continue
      await providerFor(src.connectionId).deleteFile(src.fileId).catch(() => undefined)
    }
  }
  purgeAssets(ids)
  return ids.length
}
