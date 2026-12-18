import { extname } from 'node:path'
import { STILL_EXT, VIDEO_EXT, groupFiles, stemKey, type ScannedFile } from '../scan'
import type { RemoteFile } from '../cloud/provider'

export type MediaClass = 'image' | 'video' | 'sidecar'
export type SourceRole = 'primary' | 'edited' | 'live_video' | 'live_edited' | 'sidecar_aae' | 'sidecar'

export interface RemoteGroup {
  /** `{relative dir, lowercased}|{companion stem}` — stable across full and incremental runs. */
  key: string
  relDir: string
  kind: 'photo' | 'video'
  primary: RemoteFile
  members: { file: RemoteFile; role: SourceRole }[]
}

export function classify(name: string): MediaClass | null {
  const ext = extname(name).toLowerCase()
  if (STILL_EXT.has(ext)) return 'image'
  if (VIDEO_EXT.has(ext)) return 'video'
  if (ext === '.aae') return 'sidecar'
  return null
}

export const relDirOf = (relativePath: string): string => {
  const i = relativePath.lastIndexOf('/')
  return i < 0 ? '' : relativePath.slice(0, i)
}

/** Catalog data and photos parked by Hide. Neither is a normal library import. */
export const isPrivateLibrarySegment = (segment: string): boolean => {
  const name = segment.toLowerCase()
  return name === '.photos-hidden' || name === '.photos-deleted' || name.startsWith('.photosapp')
}

export const isPrivateLibraryPath = (relativePath: string): boolean =>
  relativePath.split(/[\\/]/).some(isPrivateLibrarySegment)

export const groupKey = (relDir: string, name: string): string => `${relDir.toLowerCase()}|${stemKey(name).key}`

/** Pairs Drive files with the same rules as a local import: Live Photo movies, IMG_E edits and AAE sidecars join their still. */
export function pairRemote(files: RemoteFile[]): RemoteGroup[] {
  const byPath = new Map<string, RemoteFile>()
  const scanned: ScannedFile[] = []
  for (const f of files) {
    if (!classify(f.name) || isPrivateLibraryPath(f.relativePath)) continue
    const path = `/${f.relativePath}`
    byPath.set(path, f)
    scanned.push({ path, size: f.size, mtime: f.modifiedTime })
  }
  const { groups } = groupFiles(scanned)
  return groups.map((g) => {
    const primary = byPath.get(g.original.path)!
    const relDir = relDirOf(primary.relativePath)
    const members: RemoteGroup['members'] = [{ file: primary, role: 'primary' }]
    const add = (s: ScannedFile | undefined, role: SourceRole) => {
      const f = s && byPath.get(s.path)
      if (f) members.push({ file: f, role })
    }
    add(g.edited, 'edited')
    add(g.live, 'live_video')
    add(g.liveEdited, 'live_edited')
    add(g.aae, 'sidecar_aae')
    for (const s of g.sidecars) add(s, extname(s.path).toLowerCase() === '.aae' ? 'sidecar_aae' : 'sidecar')
    return { key: groupKey(relDir, primary.name), relDir, kind: g.kind, primary, members }
  })
}
