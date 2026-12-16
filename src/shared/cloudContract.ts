/** IPC channel names and payloads for the cloud library, shared by the main and renderer processes. */

export const CLOUD = {
  connect: 'cloud:connect',
  addFolder: 'cloud:addFolder',
  finishConnect: 'cloud:finishConnect',
  listConnections: 'cloud:listConnections',
  removeConnection: 'cloud:removeConnection',
  updateConnection: 'cloud:updateConnection',
  pickFolder: 'cloud:pickFolder',
  startIndex: 'cloud:startIndex',
  getIndexProgress: 'cloud:getIndexProgress',
  getAssetStatus: 'cloud:getAssetStatus',
  prefetchThumbs: 'cloud:prefetchThumbs',
  keepOffline: 'cloud:keepOffline',
  removeDownloads: 'cloud:removeDownloads',
  getOffloadCandidates: 'cloud:getOffloadCandidates',
  freeUpLocalSpace: 'cloud:freeUpLocalSpace',
  getCacheStats: 'cloud:getCacheStats',
  setCacheCap: 'cloud:setCacheCap',
  clearCache: 'cloud:clearCache',
  syncCatalog: 'cloud:syncCatalog',
  getQuotaState: 'cloud:getQuotaState',
  retryOperation: 'cloud:retryOperation',
  listOperations: 'cloud:listOperations',
  cancelOperation: 'cloud:cancelOperation',
  downloadOriginals: 'cloud:downloadOriginals',
  resolveConflict: 'cloud:resolveConflict',
  verifyAssets: 'cloud:verifyAssets',
  showInDrive: 'cloud:showInDrive',
  summary: 'cloud:summary',
  event: 'cloud:event'
} as const

export type CloudProviderId = 'google-drive'
export type ConnectionStatus = 'active' | 'paused' | 'reauth_required' | 'error'
export type CloudState = 'local_only' | 'synced' | 'cloud_only' | 'missing' | 'conflict'
export type CacheVariant = 'full' | 'video' | 'live' | 'preview' | 'sidecar'
export type OperationKind = 'DOWNLOAD_FULL' | 'KEEP_OFFLINE' | 'RELEASE_OFFLINE' | 'FREE_LOCAL' | 'SYNC_CATALOG' | 'REINDEX' | 'UPLOAD' | 'VERIFY'
export type OperationStatus = 'pending' | 'in_flight' | 'done' | 'failed' | 'cancelled'

export type CloudErrorCode =
  | 'E_OFFLINE'
  | 'E_REAUTH_REQUIRED'
  | 'E_SECURE_STORAGE_UNAVAILABLE'
  | 'E_QUOTA_EXCEEDED'
  | 'E_NOT_FOUND'
  | 'E_FORBIDDEN'
  | 'E_CHECKSUM_MISMATCH'
  | 'E_NO_CHECKSUM'
  | 'E_RANGE_UNSUPPORTED'
  | 'E_CACHE_FULL'
  | 'E_INTERRUPTED'
  | 'E_NO_CLIENT'
  | 'E_UNKNOWN'

export interface CloudConnection {
  id: number
  provider: CloudProviderId
  accountEmail: string
  displayName: string | null
  rootFolderId: string
  rootFolderPath: string
  priority: number
  status: ConnectionStatus
  catalogEnabled: boolean
  lastIndexedAt: number | null
  lastError: string | null
  assetCount: number
  /** Total size of the photos in this folder. */
  bytes: number
}

/** A signed-in account that has not been bound to a root folder yet. */
export interface PendingConnection {
  pendingId: string
  accountEmail: string
  displayName: string | null
}

export interface DriveFolder {
  id: string
  name: string
  path: string
  hasChildren: boolean
}

export interface IndexProgress {
  jobId: string
  connectionId: number
  mode: 'full' | 'incremental'
  phase: 'listing' | 'matching' | 'done' | 'error'
  scanned: number
  matched: number
  added: number
  missing: number
  apiCalls: number
  error?: string
  errorCode?: CloudErrorCode
}

export interface AssetCloudStatus {
  id: number
  state: CloudState
  localPresent: boolean
  keepOffline: boolean
  downloading: boolean
  verifiedAt: number | null
  sources: { connectionId: number; accountEmail: string; remotePath: string; remoteSize: number; role: string; hasChecksum: boolean; modifiedAt: number | null; priority: number }[]
  localSize: number
  localModifiedAt: number | null
  offloadedBytes: number | null
}

export type OffloadPreset = 'largest-videos' | 'older-than-year' | 'all-verified'

export interface OffloadCandidate {
  id: number
  name: string
  bytes: number
  kind: 'photo' | 'video'
  takenAt: number
}

export interface OffloadPlan {
  preset: OffloadPreset
  candidates: OffloadCandidate[]
  totalBytes: number
  eligibleCount: number
  confirmToken: string
  expiresAt: number
}

export interface OffloadResult {
  offloaded: number
  freedBytes: number
  skipped: { id: number; name: string; reason: string; code: CloudErrorCode | 'E_GATE' }[]
}

export interface CacheStats {
  capBytes: number
  usedBytes: number
  pinnedBytes: number
  thumbsBytes: number
  sidecarBytes: number
  entries: number
  byVariant: Record<string, number>
  overPinned: boolean
}

export interface QuotaState {
  /** Quota units spent in the current rolling minute. */
  usedMinute: number
  /** Google's per-minute limit for one user of this project: 325,000 units. */
  perMinute: number
  /** Google's per-minute limit for the whole Cloud project: 1,000,000 units. */
  perMinuteProject: number
  conserveMode: boolean
  blocked: boolean
}

export interface OperationView {
  id: number
  operation: OperationKind
  assetId: number | null
  assetName: string | null
  status: OperationStatus
  retries: number
  lastErrorCode: string | null
  lastError: string | null
  progress?: number
  createdAt: number
}

export interface CloudSummary {
  connections: number
  cloudOnly: number
  synced: number
  missing: number
  conflicts: number
  offloadedBytes: number
  online: boolean
}

export type CatalogDirection = 'push' | 'pull' | 'auto'

export type CloudEvent =
  | { type: 'index-progress'; progress: IndexProgress }
  | { type: 'transfer-progress'; operationId: number; assetId: number | null; received: number; total: number; status: OperationStatus }
  | { type: 'asset-state-changed'; assetIds: number[] }
  | { type: 'connection-status'; connectionId: number; status: ConnectionStatus; error?: string }
  | { type: 'quota-warning'; state: QuotaState }
  | { type: 'catalog-sync'; connectionId: number; phase: 'start' | 'pushed' | 'pulled' | 'merged' | 'error' | 'restoring'; detail?: string; bytes?: number; totalBytes?: number }
  | { type: 'online'; online: boolean }
  | { type: 'operations-changed' }
  | { type: 'offload-progress'; done: number; total: number; freedBytes: number }
