import type { CloudError } from './errors'
import type { QuotaState } from '../../shared/cloudContract'

export interface RemoteFile {
  fileId: string
  name: string
  /** Relative to the connection root, forward slashes. */
  relativePath: string
  parentId: string
  size: number
  md5: string | null
  mimeType: string
  modifiedTime: number
  createdTime: number
  /** Short-lived. Never persisted. */
  thumbnailLink: string | null
  imageMeta?: {
    width?: number
    height?: number
    cameraMake?: string
    cameraModel?: string
    time?: string
    latitude?: number
    longitude?: number
    altitude?: number
    rotation?: number
    iso?: number
    exposureTime?: number
    focalLength?: number
    aperture?: number
  }
  videoMeta?: { width?: number; height?: number; durationMillis?: number }
  trashed: boolean
  isFolder?: boolean
}

export interface RemoteFolder {
  id: string
  name: string
  path: string
  hasChildren: boolean
}

export interface ListTreeOptions {
  signal?: AbortSignal
  onPage?: (files: RemoteFile[], scanned: number) => void
}

export interface RangeStream {
  status: 206 | 200
  stream: ReadableStream<Uint8Array>
  start: number
  end: number
  totalSize: number
  contentType: string
  cancel(): void
}

export interface DownloadOptions {
  signal?: AbortSignal
  onProgress?: (received: number, total: number) => void
}

export interface AccountInfo {
  email: string
  accountId: string
  displayName: string | null
}

export interface CloudProvider {
  readonly id: string
  readonly connectionId: number

  testConnection(): Promise<{ ok: boolean; email?: string; error?: CloudError }>
  getAccount(): Promise<AccountInfo>

  listFolders(parentId: string | null): Promise<RemoteFolder[]>
  listTree(rootId: string, opts?: ListTreeOptions): AsyncIterable<RemoteFile[]>

  /** Path of a folder relative to `rootId`, or null when it is not inside the root. */
  resolveRelativePath(folderId: string, rootId: string): Promise<string | null>

  getStartPageToken(): Promise<string>
  /** Incremental delta since the stored cursor. */
  listChanges(pageToken: string): Promise<{ changed: RemoteFile[]; removedFileIds: string[]; newPageToken: string; hasMore: boolean }>

  /** Fresh, non-persisted thumbnail URLs for up to 100 file ids. */
  refreshThumbnailLinks(fileIds: string[]): Promise<Map<string, string>>
  /** JPEG bytes of a ~512px preview. No original bytes are transferred. */
  fetchThumbnail(file: Pick<RemoteFile, 'fileId' | 'thumbnailLink'>, size?: number, signal?: AbortSignal): Promise<Buffer>

  streamRange(fileId: string, start: number, end: number | null, signal?: AbortSignal): Promise<RangeStream>
  downloadFile(fileId: string, destPath: string, opts?: DownloadOptions): Promise<{ bytes: number; md5: string | null }>
  /** Small files (manifests, catalog) read into memory. */
  readFile(fileId: string): Promise<Buffer>

  uploadFile(localPath: string | Buffer, remoteFolderId: string, name: string, mimeType?: string): Promise<RemoteFile>
  updateFile(fileId: string, data: string | Buffer, mimeType?: string): Promise<RemoteFile>
  renameFile(fileId: string, name: string): Promise<void>
  /** Moves a file to another folder in the same Drive. The file id stays the same. */
  moveFile(fileId: string, newParentId: string): Promise<void>
  deleteFile(fileId: string): Promise<void>
  findChild(parentId: string, name: string): Promise<RemoteFile | null>
  listChildren(parentId: string): Promise<RemoteFile[]>

  getMetadata(fileId: string): Promise<RemoteFile | null>
  ensureFolder(parentId: string, name: string): Promise<string>
  webLink(fileId: string): string

  getQuotaState(): QuotaState
}
