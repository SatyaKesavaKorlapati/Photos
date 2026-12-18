import {
  Copy, Download, EyeOff, Eye, FolderOpen, Heart, HeartOff, Info, ExternalLink, Plus, RotateCcw, Trash2, Undo2, Images, FolderPlus, MinusCircle,
  SlidersHorizontal, Play, Share, Monitor
} from 'lucide-react'
import { api, fileManager, isMac, mod } from './api'
import { confirmSheet, getState, patchAssets, refreshAll, setState, toast, type MenuItem } from './store'
import { plural } from './util'
import { openShare } from './components/Share'
import { cloudMenu } from './cloud/menu'

const word = (ids: number[]): string => {
  const list = getState().assets.filter((a) => ids.includes(a.id))
  const v = list.filter((a) => a.video).length
  const n = ids.length
  if (v === n) return plural(n, 'Video')
  if (v === 0) return plural(n, 'Photo')
  return plural(n, 'Item')
}

let dragging: number[] | null = null

/** Downloads a Drive-only photo if needed, then puts the picture on the clipboard. */
export function copyPhoto(id: number): void {
  toast('Copying…')
  api.copyImage(id).then(() => toast('Copied')).catch(() => toast('Couldn’t copy'))
}
/** Items currently being dragged from the grid (the drag itself carries only file paths). */
export const draggedIds = (): number[] | null => dragging
export function beginDrag(ids: number[]): void {
  dragging = ids
  const clear = () => {
    window.setTimeout(() => (dragging = null), 0)
    window.removeEventListener('drop', clear, true)
    window.removeEventListener('pointermove', clear, true)
  }
  window.addEventListener('drop', clear, true)
  // Pointer events are suppressed while a native drag runs, so the first one marks its end.
  window.setTimeout(() => window.addEventListener('pointermove', clear, true), 50)
  api.startDrag(ids)
}

/** Asks again for thumbnails that never appeared, without clearing the ones that did. */
export function fixThumbs(): void {
  setState((s) => ({ thumbFix: s.thumbFix + 1 }))
  toast('Fixing thumbnails')
  void api.repairThumbs()
}

export async function toggleFavorite(ids: number[]): Promise<void> {
  const list = getState().assets.filter((a) => ids.includes(a.id))
  const make = !list.every((a) => a.fav)
  await patchAssets(ids, { favorite: make })
}

export const rotate = (ids: number[], deg = -90): Promise<void> => patchAssets(ids, { rotate: deg })

type UndoEntry = { ids: number[]; kind: 'hidden' | 'deleted'; value: boolean; at?: number }
const undos: UndoEntry[] = []

const cleaning = (): boolean => !!getState().settings?.cleaningMode

function rememberUndo(entry: UndoEntry): UndoEntry {
  undos.push(entry)
  if (undos.length > 40) undos.shift()
  return entry
}

async function revert(entry: UndoEntry): Promise<void> {
  const i = undos.indexOf(entry)
  if (i >= 0) undos.splice(i, 1)
  await api.update(entry.ids, entry.kind === 'hidden' ? { hidden: entry.value } : { deleted: entry.value })
  await refreshAll()
  const id = entry.ids[0]
  const s = getState()
  if (s.viewer && entry.at !== undefined && id !== undefined) {
    const ids = [...s.viewer.ids]
    if (!ids.includes(id)) ids.splice(Math.min(entry.at, ids.length), 0, id)
    const index = ids.indexOf(id)
    setState({ viewer: { ...s.viewer, ids, index }, selection: new Set([id]), anchor: id })
  } else if (id !== undefined) {
    setState({ selection: new Set(entry.ids), anchor: id })
  }
}

/** Puts back the last hide or delete. */
export async function undoLast(): Promise<void> {
  const entry = undos[undos.length - 1]
  if (!entry) return
  await revert(entry)
}

export async function hide(ids: number[], v = true, opts?: { quiet?: boolean; at?: number }): Promise<void> {
  if (!ids.length) return
  const label = word(ids)
  const quiet = opts?.quiet ?? cleaning()
  const entry = rememberUndo({ ids: [...ids], kind: 'hidden', value: !v, at: opts?.at })
  await patchAssets(ids, { hidden: v })
  if (quiet) return
  toast(v ? `${label} hidden` : `${label} unhidden`, { label: 'Undo', run: () => revert(entry) })
}

/** Moves to Recently Deleted. Cleaning Mode skips the prompt. Resolves false when cancelled. */
export async function trash(ids: number[], opts?: { quiet?: boolean; at?: number; onCommit?: () => void }): Promise<boolean> {
  if (!ids.length) return false
  const label = word(ids)
  const quiet = opts?.quiet ?? cleaning()
  if (!quiet && getState().settings?.confirmDelete !== false) {
    const ok = await confirmSheet({
      title: `Delete ${label}?`,
      message: `${ids.length === 1 ? 'This item' : 'These items'} will be moved to Recently Deleted. Files on disk are never touched, and you can recover ${ids.length === 1 ? 'it' : 'them'} at any time.`,
      confirm: `Delete ${label}`,
      danger: true
    })
    if (!ok) return false
  }
  // Advance the viewer before the photo leaves the list, so full screen stays on the next one.
  opts?.onCommit?.()
  const entry = rememberUndo({ ids: [...ids], kind: 'deleted', value: false, at: opts?.at })
  await patchAssets(ids, { deleted: true })
  if (!quiet) toast(`${label} moved to Recently Deleted`, { label: 'Undo', run: () => revert(entry) })
  return true
}

export async function restore(ids: number[]): Promise<void> {
  await patchAssets(ids, { deleted: false })
  toast(`Recovered ${word(ids)}`)
}

export async function purge(ids: number[]): Promise<boolean> {
  if (!ids.length) return false
  const label = word(ids)
  const ok = await confirmSheet({
    title: `Remove ${label} from the Library?`,
    message: 'This can’t be undone in Photos. The original files on disk stay untouched — only the library entry and any edits made in Photos are removed.',
    confirm: 'Remove from Library',
    danger: true
  })
  if (!ok) return false
  await api.purge(ids)
  setState({ selection: new Set(), viewer: null })
  refreshAll()
  return true
}

export function exportAssets(ids: number[], mode: 'original' | 'current' | 'saver'): void {
  if (!ids.length) return
  setState({ sheet: { kind: 'export', ids, unmodified: mode === 'original', saver: mode === 'saver' }, menu: null })
}

export function openEditor(id: number, tab?: NonNullable<ReturnType<typeof getState>['editor']>['tab']): void {
  setState({ editor: { id, tab }, menu: null })
}

export async function showInFolder(id: number): Promise<void> {
  const d = await api.detail(id)
  api.showInFolder(d.user_render ?? d.edited_path ?? d.original_path)
}

export async function openWithDefault(id: number): Promise<void> {
  const d = await api.detail(id)
  api.openPath(d.user_render ?? d.edited_path ?? d.original_path)
}

export function promptNewAlbum(ids: number[] = [], folder = false, parentId: number | null = null): void {
  setState({
    sheet: {
      kind: 'prompt',
      title: folder ? 'New Folder' : 'New Album',
      placeholder: folder ? 'Folder Name' : 'Album Name',
      confirm: 'Create',
      onSubmit: async (name) => {
        await api.createAlbum(name, parentId, folder, ids)
        await refreshAll()
        if (ids.length) toast(`Added ${word(ids)} to “${name}”`)
      }
    }
  })
}

export async function addToAlbum(albumId: number, ids: number[]): Promise<void> {
  await api.addToAlbum(albumId, ids)
  const a = getState().albums.find((x) => x.id === albumId)
  toast(`Added ${word(ids)} to “${a?.name ?? 'Album'}”`)
  refreshAll()
}

export async function removeFromAlbum(albumId: number, ids: number[]): Promise<void> {
  await api.removeFromAlbum(albumId, ids)
  setState((s) => ({ assets: s.assets.filter((a) => !ids.includes(a.id)), selection: new Set() }))
  toast(`Removed ${word(ids)} from the album`, {
    label: 'Undo',
    run: async () => {
      await api.addToAlbum(albumId, ids)
      refreshAll()
    }
  })
  refreshAll()
}

export function albumSubmenu(ids: number[]): MenuItem[] {
  const albums = getState().albums.filter((a) => !a.isFolder)
  return [
    { label: 'New Album…', icon: <Plus size={14} />, onClick: () => promptNewAlbum(ids) },
    ...(albums.length ? [{ separator: true } as MenuItem] : []),
    ...albums.map((a) => ({ label: a.name, icon: <Images size={14} />, onClick: () => addToAlbum(a.id, ids) }))
  ]
}

export function slideshow(ids: number[]): void {
  setState({ slideshow: { ids, title: '' }, menu: null })
}

/**
 * Context menu for items. Every action appears once: the quick row holds Favourite / Share / Delete,
 * and in the viewer (whose top bar already has those plus Info and Rotate) only the rest is listed.
 */
export function assetMenu(ids: number[], opts: { onInfo?: () => void; viewer?: boolean; anchor?: DOMRect } = {}): MenuItem[] {
  const s = getState()
  const list = s.assets.filter((a) => ids.includes(a.id))
  const allFav = list.length > 0 && list.every((a) => a.fav)
  const inDeleted = s.source === 'deleted'
  const inHidden = s.source === 'hidden'
  const albumId = s.source.startsWith('album:') ? Number(s.source.slice(6)) : null
  const one = ids.length === 1
  const label = word(ids)

  if (inDeleted) {
    return [
      { label: `Recover ${label}`, icon: <Undo2 size={14} />, onClick: () => restore(ids) },
      { separator: true },
      { label: `Remove ${label} from Library…`, icon: <Trash2 size={14} />, danger: true, onClick: () => purge(ids) }
    ]
  }

  const runSlideshow = () => slideshow(ids.length > 1 ? ids : s.assets.map((a) => a.id).slice(Math.max(0, s.assets.findIndex((a) => a.id === ids[0]))))
  return [
    ...(opts.viewer
      ? []
      : [
          {
            quick: [
              { label: allFav ? 'Unfavourite' : 'Favourite', icon: allFav ? <HeartOff size={17} /> : <Heart size={17} />, onClick: () => toggleFavorite(ids) },
              { label: 'Share', icon: <Share size={17} />, onClick: () => openShare(ids, opts.anchor) },
              { label: 'Delete', icon: <Trash2 size={17} />, danger: true, onClick: () => void trash(ids) }
            ]
          } as MenuItem,
          { label: 'Edit', icon: <SlidersHorizontal size={14} />, shortcut: `${mod}E`, onClick: () => openEditor(ids[0]), disabled: !one },
          { label: 'Get Info', icon: <Info size={14} />, shortcut: `${mod}I`, onClick: opts.onInfo ?? (() => setState({ infoOpen: true })), disabled: !one },
          { label: 'Rotate Anticlockwise', icon: <RotateCcw size={14} />, shortcut: `${mod}R`, onClick: () => rotate(ids) },
          { separator: true } as MenuItem
        ]),
    { label: 'Copy', icon: <Copy size={14} />, shortcut: `${mod}C`, onClick: () => copyPhoto(ids[0]), disabled: !one },
    { label: 'Add to', icon: <Plus size={14} />, submenu: albumSubmenu(ids) },
    ...(albumId ? [{ label: 'Remove from Album', icon: <MinusCircle size={14} />, onClick: () => removeFromAlbum(albumId, ids) } as MenuItem] : []),
    { separator: true },
    {
      label: 'Export',
      icon: <Download size={14} />,
      submenu: [
        { label: `Export ${label}…`, shortcut: isMac ? '⇧⌘E' : 'Ctrl+Shift+E', onClick: () => exportAssets(ids, 'current') },
        { label: `Export Unmodified Original${ids.length > 1 ? 's' : ''}…`, shortcut: isMac ? '⌥⇧⌘E' : 'Ctrl+Alt+Shift+E', onClick: () => exportAssets(ids, 'original') }
      ]
    },
    { label: `Show in ${fileManager}`, icon: <FolderOpen size={14} />, onClick: () => showInFolder(ids[0]), disabled: !one },
    { label: 'Open With Default App', icon: <ExternalLink size={14} />, onClick: () => openWithDefault(ids[0]), disabled: !one },
    { label: 'Set as Desktop Background', icon: <Monitor size={14} />, disabled: !one || list[0]?.video, onClick: () => api.setWallpaper(ids[0]).then((ok) => toast(ok ? 'Desktop background updated' : 'Couldn’t set the desktop background')) },
    ...cloudMenu(ids),
    { separator: true },
    { label: 'Play Slideshow', icon: <Play size={14} />, onClick: runSlideshow },
    inHidden
      ? { label: `Unhide ${label}`, icon: <Eye size={14} />, shortcut: `${mod}L`, onClick: () => hide(ids, false) }
      : { label: `Hide ${label}`, icon: <EyeOff size={14} />, shortcut: `${mod}L`, onClick: () => hide(ids, true) }
  ]
}

export function albumMenu(albumId: number, isFolder: boolean, onRename: () => void): MenuItem[] {
  return [
    ...(isFolder
      ? [
          { label: 'New Album in Folder…', icon: <Plus size={14} />, onClick: () => promptNewAlbum([], false, albumId) },
          { label: 'New Folder in Folder…', icon: <FolderPlus size={14} />, onClick: () => promptNewAlbum([], true, albumId) },
          { separator: true } as MenuItem
        ]
      : []),
    { label: `Rename ${isFolder ? 'Folder' : 'Album'}`, onClick: onRename },
    { separator: true },
    {
      label: `Delete ${isFolder ? 'Folder' : 'Album'}…`,
      danger: true,
      icon: <Trash2 size={14} />,
      onClick: async () => {
        const name = getState().albums.find((a) => a.id === albumId)?.name ?? ''
        const ok = await confirmSheet({
          title: `Delete “${name}”?`,
          message: isFolder
            ? 'The folder and the albums inside it are deleted. Photos stay in your library.'
            : 'The album is deleted. The photos in it stay in your library.',
          confirm: `Delete ${isFolder ? 'Folder' : 'Album'}`,
          danger: true
        })
        if (!ok) return
        await api.deleteAlbum(albumId)
        if (getState().source === `album:${albumId}`) setState({ source: 'albums' })
        refreshAll()
      }
    }
  ]
}
