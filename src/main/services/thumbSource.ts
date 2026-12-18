import { rm, stat } from 'node:fs/promises'
import { getDb } from '../db'
import { isCloudPath } from '../cloud/paths'

/** The file the library shows. A thumbnail is only valid while it was made from this exact path. */
export function displayedSource(id: number): string | null {
  const r = getDb().prepare('SELECT original_path, edited_path, user_render FROM assets WHERE id = ?').get(id) as
    { original_path: string; edited_path: string | null; user_render: string | null } | undefined
  if (!r) return null
  return r.user_render || r.edited_path || r.original_path || null
}

export function rememberThumbSource(id: number): void {
  const want = displayedSource(id)
  if (want) getDb().prepare('UPDATE assets SET thumb_source = ?, thumb_gen = 1 WHERE id = ?').run(want, id)
}

const exists = async (p: string): Promise<boolean> => {
  try {
    return (await stat(p)).size > 0
  } catch {
    return false
  }
}

/**
 * A saved thumbnail is shown immediately. It is rebuilt only when we already know it was made
 * from a different file than the one on screen. A thumbnail from before that was recorded is kept,
 * so opening an album does not blank the grid while Drive is asked for thousands of previews.
 */
export async function cachedThumbIsCurrent(id: number, file: string): Promise<boolean> {
  if (!(await exists(file))) return false
  const want = displayedSource(id)
  const row = getDb().prepare('SELECT thumb_source FROM assets WHERE id = ?').get(id) as { thumb_source: string | null } | undefined
  if (!want || !row?.thumb_source || row.thumb_source === want) {
    if (want && row?.thumb_source !== want) getDb().prepare('UPDATE assets SET thumb_source = ? WHERE id = ?').run(want, id)
    return true
  }
  if (!isCloudPath(want) && !isCloudPath(row.thumb_source)) return true
  await rm(file, { force: true }).catch(() => undefined)
  getDb().prepare('UPDATE assets SET thumb_cached = 0, thumb_done = 0, thumb_source = NULL WHERE id = ?').run(id)
  return false
}
