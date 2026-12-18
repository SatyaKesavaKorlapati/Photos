import { createWriteStream } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { CloudError } from './errors'
import { md5Buffer } from '../util/checksum'
import type { AccountInfo, CloudProvider, ListTreeOptions, RangeStream, RemoteFile, RemoteFolder, DownloadOptions } from './provider'
import type { QuotaGovernor } from './quota'
import type { QuotaState } from '../../shared/cloudContract'

interface MockNode {
  id: string
  name: string
  parentId: string
  folder: boolean
  data?: Buffer
  mimeType: string
  modifiedTime: number
  createdTime: number
  trashed: boolean
  md5Override?: string | null
  imageMeta?: RemoteFile['imageMeta']
  videoMeta?: RemoteFile['videoMeta']
}

export interface MockFaults {
  /** Next N thumbnail fetches fail with an expired-link 403. */
  expireThumbs?: number
  /** Range requests are answered with the full body (200). */
  ignoreRange?: boolean
  /** Next N calls fail with 401 invalid_grant. */
  reauth?: number
  /** Next N calls fail with 429. */
  rateLimit?: number
  /** Next N calls fail as if offline. */
  offline?: number
  /** A download is cut after this many bytes. */
  dropAfterBytes?: number
}

const MIME: Record<string, string> = {
  heic: 'image/heic', heif: 'image/heif', jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png',
  mov: 'video/quicktime', mp4: 'video/mp4', aae: 'application/xml', json: 'application/json', dng: 'image/x-adobe-dng'
}
const mimeOf = (name: string): string => MIME[name.split('.').pop()?.toLowerCase() ?? ''] ?? 'application/octet-stream'

/** In-memory provider used by tests and the developer harness. Mirrors the Drive semantics the app relies on. */
export class MockCloudProvider implements CloudProvider {
  readonly id = 'mock'
  readonly nodes = new Map<string, MockNode>()
  readonly calls: string[] = []
  faults: MockFaults = {}
  thumbBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1, 0xff, 0xd9])
  private seq = 0
  private changeLog: { id: string; removed: boolean }[] = []

  constructor(readonly connectionId = 1, readonly account: AccountInfo = { email: 'test@example.com', accountId: 'acct-1', displayName: 'Test' }, private readonly governor?: QuotaGovernor) {
    this.nodes.set('root', { id: 'root', name: 'My Drive', parentId: '', folder: true, mimeType: 'folder', modifiedTime: 0, createdTime: 0, trashed: false })
  }

  private async call(name: string, foreground = false): Promise<void> {
    await this.governor?.acquire(1, foreground)
    this.calls.push(name)
    const f = this.faults
    if (f.offline && f.offline-- > 0) throw new CloudError('E_OFFLINE', 'offline')
    if (f.reauth && f.reauth-- > 0) throw new CloudError('E_REAUTH_REQUIRED', 'invalid_grant', 401)
    if (f.rateLimit && f.rateLimit-- > 0) throw new CloudError('E_QUOTA_EXCEEDED', 'rate limited', 429)
  }

  // ---- test helpers ----
  mkdirp(path: string): string {
    let parent = 'root'
    for (const part of path.split('/').filter(Boolean)) {
      const hit = [...this.nodes.values()].find((n) => n.folder && n.parentId === parent && n.name === part && !n.trashed)
      if (hit) parent = hit.id
      else {
        const id = `d${++this.seq}`
        this.nodes.set(id, { id, name: part, parentId: parent, folder: true, mimeType: 'folder', modifiedTime: Date.now(), createdTime: Date.now(), trashed: false })
        parent = id
      }
    }
    return parent
  }

  addFile(path: string, data: Buffer | string, extra: Partial<MockNode> = {}): string {
    const parts = path.split('/')
    const name = parts.pop()!
    const parentId = this.mkdirp(parts.join('/'))
    const id = extra.id ?? `f${++this.seq}`
    const t = extra.modifiedTime ?? Date.now()
    this.nodes.set(id, { id, name, parentId, folder: false, data: Buffer.from(data), mimeType: mimeOf(name), modifiedTime: t, createdTime: t, trashed: false, ...extra })
    this.changeLog.push({ id, removed: false })
    return id
  }

  trash(id: string): void {
    const n = this.nodes.get(id)
    if (n) n.trashed = true
    this.changeLog.push({ id, removed: true })
  }

  private pathOf(id: string, rootId: string): string {
    const parts: string[] = []
    let n = this.nodes.get(id)
    while (n && n.id !== rootId && n.id !== 'root') {
      parts.unshift(n.name)
      n = this.nodes.get(n.parentId)
    }
    return parts.join('/')
  }

  private toRemote(n: MockNode, rootId = 'root'): RemoteFile {
    return {
      fileId: n.id,
      name: n.name,
      relativePath: this.pathOf(n.id, rootId),
      parentId: n.parentId,
      size: n.data?.length ?? 0,
      md5: n.folder ? null : n.md5Override !== undefined ? n.md5Override : md5Buffer(n.data ?? Buffer.alloc(0)),
      mimeType: n.mimeType,
      modifiedTime: n.modifiedTime,
      createdTime: n.createdTime,
      thumbnailLink: n.folder ? null : `mock://thumb/${n.id}`,
      imageMeta: n.imageMeta,
      videoMeta: n.videoMeta,
      trashed: n.trashed,
      isFolder: n.folder
    }
  }

  private node(id: string): MockNode {
    const n = this.nodes.get(id)
    if (!n || n.trashed) throw new CloudError('E_NOT_FOUND', 'not found', 404)
    return n
  }

  private isUnder(id: string, rootId: string): boolean {
    for (let n = this.nodes.get(id); n; n = this.nodes.get(n.parentId)) if (n.parentId === rootId || n.id === rootId) return true
    return false
  }

  // ---- CloudProvider ----
  async testConnection(): Promise<{ ok: boolean; email?: string; error?: CloudError }> {
    try {
      await this.call('about')
      return { ok: true, email: this.account.email }
    } catch (e) {
      return { ok: false, error: e as CloudError }
    }
  }

  async getAccount(): Promise<AccountInfo> {
    await this.call('about', true)
    return this.account
  }

  async listFolders(parentId: string | null): Promise<RemoteFolder[]> {
    await this.call('folders', true)
    const pid = parentId ?? 'root'
    return [...this.nodes.values()]
      .filter((n) => n.folder && n.parentId === pid && !n.trashed)
      .map((n) => ({ id: n.id, name: n.name, path: this.pathOf(n.id, 'root'), hasChildren: [...this.nodes.values()].some((c) => c.folder && c.parentId === n.id) }))
  }

  async *listTree(rootId: string, opts: ListTreeOptions = {}): AsyncIterable<RemoteFile[]> {
    const files = [...this.nodes.values()].filter((n) => !n.folder && !n.trashed && this.isUnder(n.id, rootId))
    let scanned = 0
    for (let i = 0; i < files.length; i += 1000) {
      if (opts.signal?.aborted) throw new CloudError('E_INTERRUPTED', 'aborted')
      await this.call('list')
      const page = files.slice(i, i + 1000).map((n) => this.toRemote(n, rootId))
      scanned += page.length
      opts.onPage?.(page, scanned)
      yield page
    }
  }

  async resolveRelativePath(folderId: string, rootId: string): Promise<string | null> {
    if (folderId === rootId) return ''
    if (!this.isUnder(folderId, rootId)) return null
    await this.call('get')
    return this.pathOf(folderId, rootId)
  }

  async getStartPageToken(): Promise<string> {
    await this.call('startPageToken')
    return String(this.changeLog.length)
  }

  async listChanges(pageToken: string): Promise<{ changed: RemoteFile[]; removedFileIds: string[]; newPageToken: string; hasMore: boolean }> {
    await this.call('changes')
    const from = Number(pageToken) || 0
    const slice = this.changeLog.slice(from)
    const changed: RemoteFile[] = []
    const removedFileIds: string[] = []
    for (const c of slice) {
      const n = this.nodes.get(c.id)
      if (c.removed || !n || n.trashed) removedFileIds.push(c.id)
      else changed.push(this.toRemote(n))
    }
    return { changed, removedFileIds, newPageToken: String(this.changeLog.length), hasMore: false }
  }

  async refreshThumbnailLinks(fileIds: string[]): Promise<Map<string, string>> {
    await this.call('thumbLinks')
    return new Map(fileIds.filter((id) => this.nodes.has(id)).map((id) => [id, `mock://thumb/${id}?fresh=${++this.seq}`]))
  }

  async fetchThumbnail(file: Pick<RemoteFile, 'fileId' | 'thumbnailLink'>): Promise<Buffer> {
    await this.governor?.pace()
    this.calls.push('thumb')
    if (this.faults.expireThumbs && this.faults.expireThumbs-- > 0) throw new CloudError('E_FORBIDDEN', 'thumbnail link expired', 403)
    this.node(file.fileId)
    return this.thumbBytes
  }

  async streamRange(fileId: string, start: number, end: number | null, signal?: AbortSignal): Promise<RangeStream> {
    await this.call('range', true)
    const data = this.node(fileId).data ?? Buffer.alloc(0)
    const total = data.length
    const full = this.faults.ignoreRange
    const s = full ? 0 : start
    const e = full ? total - 1 : Math.min(end ?? total - 1, total - 1)
    const body = data.subarray(s, e + 1)
    let cancelled = false
    const stream = new ReadableStream<Uint8Array>({
      pull(ctrl) {
        if (cancelled || signal?.aborted) return ctrl.close()
        ctrl.enqueue(new Uint8Array(body))
        ctrl.close()
      }
    })
    return { status: full ? 200 : 206, stream, start: s, end: e, totalSize: total, contentType: this.node(fileId).mimeType, cancel: () => { cancelled = true } }
  }

  async downloadFile(fileId: string, destPath: string, opts: DownloadOptions = {}): Promise<{ bytes: number; md5: string | null }> {
    await this.call('download', true)
    const n = this.node(fileId)
    const data = n.data ?? Buffer.alloc(0)
    const limit = this.faults.dropAfterBytes
    const out = createWriteStream(destPath)
    const part = limit !== undefined ? data.subarray(0, limit) : data
    await new Promise<void>((resolve, reject) => {
      out.on('error', reject)
      out.end(part, () => resolve())
    })
    opts.onProgress?.(part.length, data.length)
    if (limit !== undefined) {
      this.faults.dropAfterBytes = undefined
      throw new CloudError('E_OFFLINE', 'connection dropped')
    }
    return { bytes: data.length, md5: this.toRemote(n).md5 }
  }

  async readFile(fileId: string): Promise<Buffer> {
    await this.call('read')
    return Buffer.from(this.node(fileId).data ?? Buffer.alloc(0))
  }

  async uploadFile(src: string | Buffer, remoteFolderId: string, name: string, mimeType?: string): Promise<RemoteFile> {
    await this.call('upload')
    const data = typeof src === 'string' ? await readFile(src) : src
    const id = `f${++this.seq}`
    const t = Date.now()
    const n: MockNode = { id, name, parentId: remoteFolderId, folder: false, data, mimeType: mimeType ?? mimeOf(name), modifiedTime: t, createdTime: t, trashed: false }
    this.nodes.set(id, n)
    this.changeLog.push({ id, removed: false })
    return this.toRemote(n)
  }

  async updateFile(fileId: string, data: string | Buffer, mimeType?: string): Promise<RemoteFile> {
    await this.call('update')
    const n = this.node(fileId)
    n.data = Buffer.from(data)
    n.modifiedTime = Date.now()
    if (mimeType) n.mimeType = mimeType
    this.changeLog.push({ id: fileId, removed: false })
    return this.toRemote(n)
  }

  async renameFile(fileId: string, name: string): Promise<void> {
    await this.call('rename')
    this.node(fileId).name = name
  }

  async moveFile(fileId: string, newParentId: string): Promise<void> {
    await this.call('move')
    this.node(fileId).parentId = newParentId
  }

  async deleteFile(fileId: string): Promise<void> {
    await this.call('delete')
    this.node(fileId)
    this.trash(fileId)
  }

  async findChild(parentId: string, name: string): Promise<RemoteFile | null> {
    await this.call('find')
    const n = [...this.nodes.values()].find((x) => x.parentId === parentId && x.name === name && !x.trashed)
    return n ? this.toRemote(n) : null
  }

  async listChildren(parentId: string): Promise<RemoteFile[]> {
    await this.call('children')
    return [...this.nodes.values()].filter((x) => x.parentId === parentId && !x.trashed).map((x) => this.toRemote(x))
  }

  async getMetadata(fileId: string): Promise<RemoteFile | null> {
    await this.call('get')
    const n = this.nodes.get(fileId)
    return n && !n.trashed ? this.toRemote(n) : null
  }

  async ensureFolder(parentId: string, name: string): Promise<string> {
    const hit = await this.findChild(parentId, name)
    if (hit) return hit.fileId
    await this.call('mkdir')
    const id = `d${++this.seq}`
    this.nodes.set(id, { id, name, parentId, folder: true, mimeType: 'folder', modifiedTime: Date.now(), createdTime: Date.now(), trashed: false })
    return id
  }

  webLink(fileId: string): string {
    return `mock://open/${fileId}`
  }

  getQuotaState(): QuotaState {
    return this.governor?.state() ?? { usedMinute: 0, perMinute: 325_000, perMinuteProject: 1_000_000, conserveMode: false, blocked: false }
  }
}
