import { randomUUID } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export interface Settings {
  copyOnImport: boolean
  autoplayLive: boolean
  autoplayVideos: boolean
  squareThumbs: boolean
  showLiveBadges: boolean
  /** Cloud and “on this computer” tags next to the format tags. */
  showPlaceTags: boolean
  showInfoOverlays: boolean
  reduceTransparency: boolean
  /** 0 = frosted, 1 = clear refractive liquid glass. Toolbar, search, popups. */
  glassIntensity: number
  /** Same scale, for the sidebar and settings sheet. */
  glassPanels: number
  appearance: 'dark' | 'light' | 'system'
  sidebarCollapsed: boolean
  zoom: number
  libraryView: 'years' | 'months' | 'days' | 'all'
  hiddenLocked: boolean
  confirmDelete: boolean
  /** H hides and D deletes with no prompt. Ctrl+Z puts the last one back. */
  cleaningMode: boolean
  /** Days before Recently Deleted is emptied. 0 keeps items until you remove them. */
  deletedDays: number
  // Sharing
  shareFormat: 'compatible' | 'original'
  shareMaxSize: 'full' | 'large'
  shareVideoQuality: 'original' | '1080' | '720'
  shareIncludeLive: boolean
  shareIncludeMetadata: boolean
  shareConnections?: import('./share').ShareConnection[]
  // Playback
  holdSpeed: number
  skipSeconds: number
  loopShortVideos: boolean
  rememberVolume: boolean
  volume: number
  slideshowSeconds: number
  // Advanced
  reduceMotion: boolean
  backgroundThumbs: boolean
  lastSource: string
  /** Double-click a thumbnail: open the viewer, or jump straight into Edit. */
  doubleClick: 'view' | 'edit'
  cloud: CloudSettings
}

export interface CloudSettings {
  /** Unused. Drive has no daily request cap; the per-minute unit limits live in the quota governor. */
  quotaDailyCeiling: number
  cacheCapBytes: number
  /** Stable id for this computer, written into the portable catalog manifest. */
  machineId: string
  quotaUsed: number
  /** Local date (YYYY-MM-DD) the quota counter belongs to. */
  quotaDay: string
  pollMinutes: number
  /** Per connection: the remote manifest writtenAt this machine last saw. */
  catalogSeen: Record<string, number>
  /** Per connection: fingerprint of the library state last written to its catalog. */
  catalogFp: Record<string, string>
}

export const DEFAULTS: Settings = {
  copyOnImport: false,
  autoplayLive: true,
  autoplayVideos: true,
  squareThumbs: true,
  showLiveBadges: true,
  showPlaceTags: true,
  showInfoOverlays: true,
  reduceTransparency: false,
  glassIntensity: 1,
  glassPanels: 0.68,
  appearance: 'dark',
  sidebarCollapsed: false,
  zoom: 5,
  libraryView: 'all',
  hiddenLocked: true,
  confirmDelete: true,
  cleaningMode: true,
  deletedDays: 30,
  shareFormat: 'compatible',
  shareMaxSize: 'full',
  shareVideoQuality: '1080',
  shareIncludeLive: false,
  shareIncludeMetadata: true,
  holdSpeed: 2,
  skipSeconds: 10,
  loopShortVideos: false,
  rememberVolume: true,
  volume: 1,
  slideshowSeconds: 3,
  reduceMotion: false,
  backgroundThumbs: true,
  lastSource: 'library',
  doubleClick: 'view',
  cloud: {
    quotaDailyCeiling: 3000,
    cacheCapBytes: 8 * 2 ** 30,
    machineId: '',
    quotaUsed: 0,
    quotaDay: '',
    pollMinutes: 15,
    catalogSeen: {},
    catalogFp: {}
  }
}

let file = ''
let current: Settings = { ...DEFAULTS, cloud: { ...DEFAULTS.cloud } }

const withCloud = (s: Partial<Settings>, base: Settings): Settings => ({
  ...base,
  ...s,
  cloud: { ...DEFAULTS.cloud, ...base.cloud, ...(s.cloud ?? {}) }
})

export function loadSettings(dir: string): Settings {
  file = join(dir, 'settings.json')
  try {
    current = withCloud(JSON.parse(readFileSync(file, 'utf8')), { ...DEFAULTS })
  } catch {
    current = { ...DEFAULTS, cloud: { ...DEFAULTS.cloud } }
  }
  if (!current.cloud.machineId) {
    current.cloud.machineId = randomUUID()
    persist()
  }
  return current
}

function persist(): void {
  if (!file) return
  try {
    writeFileSync(file, JSON.stringify(current, null, 2))
  } catch { /* read-only location */ }
}

export function setCloudSettings(patch: Partial<CloudSettings>): CloudSettings {
  current = { ...current, cloud: { ...current.cloud, ...patch } }
  persist()
  return current.cloud
}

export function getSettings(): Settings {
  return current
}

export function setSettings(patch: Partial<Settings>): Settings {
  if (patch.cloud) {
    // The quota counter, machine id and catalog bookkeeping are owned by the main process.
    const { quotaUsed: _u, quotaDay: _d, machineId: _m, catalogSeen: _c, catalogFp: _f, ...rest } = patch.cloud
    patch = { ...patch, cloud: rest as CloudSettings }
  }
  current = withCloud(patch, current)
  persist()
  return current
}

export function resetSettings(): Settings {
  const keep = { lastSource: current.lastSource, shareConnections: current.shareConnections, cloud: current.cloud }
  current = { ...DEFAULTS, ...keep }
  try {
    writeFileSync(file, JSON.stringify(current, null, 2))
  } catch { /* ignore */ }
  return current
}
