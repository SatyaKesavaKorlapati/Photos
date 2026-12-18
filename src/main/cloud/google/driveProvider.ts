import { createWriteStream } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createHash } from 'node:crypto'
import { CloudError, fromHttp, toCloudError } from '../errors'
import { withBackoff } from '../../util/backoff'
import { ABOUT_FIELDS, CHANGE_FIELDS, FILE_FIELDS, FOLDER_FIELDS, FOLDER_MIME, LIST_FIELDS } from './fields'
import type { DriveAbout, DriveChangeList, DriveFile, DriveList } from './driveTypes'
import type { AccountInfo, CloudProvider, DownloadOptions, ListTreeOptions, RangeStream, RemoteFile, RemoteFolder } from '../provider'
import type { GoogleAuth } from './oauth'
import { driveQuotaUnits, type QuotaGovernor } from '../quota'
import type { QuotaState } from '../../../shared/cloudContract'

const API = 'https://www.googleapis.com/drive/v3'
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3'
const ALL_DRIVES = { supportsAllDrives: 'true' }
const LIST_DRIVES = { supportsAllDrives: 'true', includeItemsFromAllDrives: 'true' }
/** Folder ids OR-ed into one `files.list` query. Keeps a deep tree at a handful of calls. */
const PARENTS_PER_QUERY = 40

interface Req {
  method?: string
  query?: Record<string, string>
  headers?: Record<string, string>
  body?: BodyInit
  foreground?: boolean
  signal?: AbortSignal
}

const esc = (s: string): string => s.replace(/\\/g, '\\\\').replace(/'/g, "\\'")

const retryableHttp = (e: unknown): boolean => {
  if (!(e instanceof CloudError)) return false
  if (e.code === 'E_OFFLINE') return true
  if (e.code === 'E_QUOTA_EXCEEDED') return e.status !== undefined
  return e.code === 'E_UNKNOWN' && (e.status ?? 0) >= 500
}

/** Swaps Google's `=s220` size suffix for the requested size. */
export function sizedThumbLink(link: string, size: number): string {
  return /=s\d+(-[a-z0-9-]+)?$/i.test(link) ? link.replace(/=s\d+(-[a-z0-9-]+)?$/i, `=s${size}`) : `${link}=s${size}`
}

export class GoogleDriveProvider implements CloudProvider {
  readonly id = 'google-drive'
  private readonly folderCache = new Map<string, { name: string; parent: string | null }>()

  constructor(
    readonly connectionId: number,
    private readonly auth: GoogleAuth,
    private readonly governor: QuotaGovernor,
    private readonly http: typeof fetch = fetch
  ) {}

  /** One authorised Drive request. A 401 forces a single token refresh and repeats the same request. */
  private async send(url: string, r: Req = {}, retried = false): Promise<Response> {
    await this.governor.acquire(driveQuotaUnits(url, r.method, r.query), r.foreground)
    const token = await this.auth.getAccessToken()
    const u = new URL(url)
    for (const [k, v] of Object.entries(r.query ?? {})) u.searchParams.set(k, v)
    let res: Response
    try {
      res = await this.http(u, { method: r.method ?? 'GET', headers: { ...r.headers, authorization: `Bearer ${token}` }, body: r.body, signal: r.signal })
    } catch (e) {
      throw toCloudError(e)
    }
    if (res.status === 401 && !retried) {
      await res.body?.cancel().catch(() => undefined)
      await this.auth.getAccessToken(true)
      return this.send(url, r, true)
    }
    if (!res.ok) throw fromHttp(res.status, await res.text().catch(() => ''))
    return res
  }

  private json<T>(url: string, r: Req = {}): Promise<T> {
    return withBackoff(async () => (await this.send(url, r)).json() as Promise<T>, { shouldRetry: retryableHttp, signal: r.signal })
  }

  private toRemote(f: DriveFile, relativeDir: string | null): RemoteFile {
    const im = f.imageMediaMetadata
    const vm = f.videoMediaMetadata
    return {
      fileId: f.id,
      name: f.name,
      relativePath: relativeDir === null ? '' : relativeDir ? `${relativeDir}/${f.name}` : f.name,
      parentId: f.parents?.[0] ?? '',
      size: Number(f.size ?? 0),
      md5: f.md5Checksum ?? null,
      mimeType: f.mimeType,
      modifiedTime: f.modifiedTime ? Date.parse(f.modifiedTime) : 0,
      createdTime: f.createdTime ? Date.parse(f.createdTime) : 0,
      thumbnailLink: f.thumbnailLink ?? null,
      imageMeta: im && {
        width: im.width, height: im.height, cameraMake: im.cameraMake, cameraModel: im.cameraModel, time: im.time,
        latitude: im.location?.latitude, longitude: im.location?.longitude, altitude: im.location?.altitude,
        rotation: im.rotation, iso: im.isoSpeed, exposureTime: im.exposureTime, focalLength: im.focalLength, aperture: im.aperture
      },
      videoMeta: vm && { width: vm.width, height: vm.height, durationMillis: vm.durationMillis ? Number(vm.durationMillis) : undefined },
      trashed: !!f.trashed,
      isFolder: f.mimeType === FOLDER_MIME
    }
  }

  async testConnection(): Promise<{ ok: boolean; email?: string; error?: CloudError }> {
    try {
      const a = await this.getAccount()
      return { ok: true, email: a.email }
    } catch (e) {
      return { ok: false, error: toCloudError(e) }
    }
  }

  async getAccount(): Promise<AccountInfo> {
    const a = await this.json<DriveAbout>(`${API}/about`, { query: { fields: ABOUT_FIELDS }, foreground: true })
    return { email: a.user.emailAddress, accountId: a.user.permissionId, displayName: a.user.displayName ?? null }
  }

  async listFolders(parentId: string | null): Promise<RemoteFolder[]> {
    const pid = parentId ?? 'root'
    const out: RemoteFolder[] = []
    let pageToken: string | undefined
    const parentPath = pid === 'root' ? '' : (await this.folderPath(pid)) ?? ''
    do {
      const page = await this.json<DriveList>(`${API}/files`, {
        foreground: true,
        query: {
          q: `'${esc(pid)}' in parents and mimeType='${FOLDER_MIME}' and trashed=false`,
          fields: FOLDER_FIELDS, pageSize: '1000', orderBy: 'name', ...LIST_DRIVES, ...(pageToken ? { pageToken } : {})
        }
      })
      for (const f of page.files) {
        this.folderCache.set(f.id, { name: f.name, parent: f.parents?.[0] ?? null })
        out.push({ id: f.id, name: f.name, path: parentPath ? `${parentPath}/${f.name}` : f.name, hasChildren: true })
      }
      pageToken = page.nextPageToken
    } while (pageToken)
    return out
  }

  private async folderPath(id: string): Promise<string | null> {
    const parts: string[] = []
    let cur: string | null = id
    for (let depth = 0; cur && depth < 64; depth++) {
      let f = this.folderCache.get(cur)
      if (!f) {
        const m: DriveFile = await this.json<DriveFile>(`${API}/files/${encodeURIComponent(cur)}`, { query: { fields: 'id,name,parents', ...ALL_DRIVES } })
        f = { name: m.name, parent: m.parents?.[0] ?? null }
        this.folderCache.set(cur, f)
      }
      if (!f.parent) break
      parts.unshift(f.name)
      cur = f.parent
    }
    return parts.join('/')
  }

  async resolveRelativePath(folderId: string, rootId: string): Promise<string | null> {
    const parts: string[] = []
    let cur: string | null = folderId
    for (let depth = 0; cur && depth < 64; depth++) {
      if (cur === rootId) return parts.join('/')
      let f = this.folderCache.get(cur)
      if (!f) {
        try {
          const m: DriveFile = await this.json<DriveFile>(`${API}/files/${encodeURIComponent(cur)}`, { query: { fields: 'id,name,parents', ...ALL_DRIVES } })
          f = { name: m.name, parent: m.parents?.[0] ?? null }
          this.folderCache.set(cur, f)
        } catch (e) {
          if (e instanceof CloudError && e.code === 'E_NOT_FOUND') return null
          throw e
        }
      }
      parts.unshift(f.name)
      cur = f.parent
    }
    return null
  }

  /**
   * Breadth-first by depth: every folder discovered at one level is OR-ed into a few `files.list` queries for the
   * next, so a Year/Month layout of 6,800 files costs single-digit calls. Pages stream out as they arrive.
   */
  async *listTree(rootId: string, opts: ListTreeOptions = {}): AsyncIterable<RemoteFile[]> {
    const dirs = new Map<string, string>([[rootId, '']])
    let level = [rootId]
    let scanned = 0
    while (level.length) {
      const next: string[] = []
      for (let i = 0; i < level.length; i += PARENTS_PER_QUERY) {
        const chunk = level.slice(i, i + PARENTS_PER_QUERY)
        const q = `(${chunk.map((id) => `'${esc(id)}' in parents`).join(' or ')}) and trashed=false`
        let pageToken: string | undefined
        do {
          if (opts.signal?.aborted) throw new CloudError('E_INTERRUPTED', 'Index cancelled')
          const page = await this.json<DriveList>(`${API}/files`, {
            signal: opts.signal,
            query: { q, fields: LIST_FIELDS, pageSize: '1000', ...LIST_DRIVES, ...(pageToken ? { pageToken } : {}) }
          })
          const files: RemoteFile[] = []
          for (const f of page.files) {
            const parent = f.parents?.find((p) => dirs.has(p)) ?? f.parents?.[0] ?? rootId
            const dir = dirs.get(parent) ?? ''
            if (f.mimeType === FOLDER_MIME) {
              if (f.name.startsWith('.photosapp')) continue
              const path = dir ? `${dir}/${f.name}` : f.name
              dirs.set(f.id, path)
              this.folderCache.set(f.id, { name: f.name, parent })
              next.push(f.id)
            } else {
              files.push(this.toRemote({ ...f, parents: [parent] }, dir))
            }
          }
          scanned += files.length
          if (files.length) {
            opts.onPage?.(files, scanned)
            yield files
          }
          pageToken = page.nextPageToken
        } while (pageToken)
      }
      level = next
    }
  }

  async getStartPageToken(): Promise<string> {
    const r = await this.json<{ startPageToken: string }>(`${API}/changes/startPageToken`, { query: ALL_DRIVES })
    return r.startPageToken
  }

  async listChanges(pageToken: string): Promise<{ changed: RemoteFile[]; removedFileIds: string[]; newPageToken: string; hasMore: boolean }> {
    const r = await this.json<DriveChangeList>(`${API}/changes`, {
      query: { pageToken, fields: CHANGE_FIELDS, pageSize: '1000', includeRemoved: 'true', spaces: 'drive', ...LIST_DRIVES }
    })
    const changed: RemoteFile[] = []
    const removedFileIds: string[] = []
    for (const c of r.changes) {
      if (c.removed || !c.file || c.file.trashed) removedFileIds.push(c.fileId)
      else if (c.file.mimeType === FOLDER_MIME) this.folderCache.set(c.file.id, { name: c.file.name, parent: c.file.parents?.[0] ?? null })
      else changed.push(this.toRemote(c.file, null))
    }
    return { changed, removedFileIds, newPageToken: r.newStartPageToken ?? r.nextPageToken ?? pageToken, hasMore: !r.newStartPageToken && !!r.nextPageToken }
  }

  async refreshThumbnailLinks(fileIds: string[]): Promise<Map<string, string>> {
    const out = new Map<string, string>()
    for (const id of fileIds.slice(0, 100)) {
      try {
        const f = await this.json<DriveFile>(`${API}/files/${encodeURIComponent(id)}`, { query: { fields: 'id,thumbnailLink', ...ALL_DRIVES } })
        if (f.thumbnailLink) out.set(id, f.thumbnailLink)
      } catch (e) {
        if (!(e instanceof CloudError) || e.code !== 'E_NOT_FOUND') throw e
      }
    }
    return out
  }

  /** Thumbnail links are pre-signed: they are fetched without the Drive bearer token and cost no API quota. */
  async fetchThumbnail(file: Pick<RemoteFile, 'fileId' | 'thumbnailLink'>, size = 512, signal?: AbortSignal): Promise<Buffer> {
    if (!file.thumbnailLink) throw new CloudError('E_FORBIDDEN', 'No thumbnail link', 403)
    let res: Response
    await this.governor.pace()
    try {
      res = await this.http(sizedThumbLink(file.thumbnailLink, size), { signal })
    } catch (e) {
      throw toCloudError(e)
    }
    if (res.status === 403 || res.status === 404) throw new CloudError('E_FORBIDDEN', 'Thumbnail link expired', 403)
    if (!res.ok) throw fromHttp(res.status, '')
    return Buffer.from(await res.arrayBuffer())
  }

  async streamRange(fileId: string, start: number, end: number | null, signal?: AbortSignal): Promise<RangeStream> {
    const res = await this.send(`${API}/files/${encodeURIComponent(fileId)}`, {
      query: { alt: 'media', ...ALL_DRIVES },
      headers: { range: `bytes=${start}-${end ?? ''}` },
      foreground: true,
      signal
    })
    const len = Number(res.headers.get('content-length') ?? 0)
    const cr = /bytes (\d+)-(\d+)\/(\d+|\*)/.exec(res.headers.get('content-range') ?? '')
    const total = cr && cr[3] !== '*' ? Number(cr[3]) : res.status === 200 ? len : 0
    return {
      status: res.status === 206 ? 206 : 200,
      stream: res.body as ReadableStream<Uint8Array>,
      start: cr ? Number(cr[1]) : 0,
      end: cr ? Number(cr[2]) : Math.max(0, len - 1),
      totalSize: total,
      contentType: res.headers.get('content-type') ?? 'application/octet-stream',
      cancel: () => { res.body?.cancel().catch(() => undefined) }
    }
  }

  async downloadFile(fileId: string, destPath: string, opts: DownloadOptions = {}): Promise<{ bytes: number; md5: string | null }> {
    const res = await this.send(`${API}/files/${encodeURIComponent(fileId)}`, { query: { alt: 'media', ...ALL_DRIVES }, foreground: true, signal: opts.signal })
    if (!res.body) throw new CloudError('E_UNKNOWN', 'Empty download')
    const total = Number(res.headers.get('content-length') ?? 0)
    const h = createHash('md5')
    let received = 0
    let lastTick = 0
    const meter = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        received += chunk.length
        h.update(chunk)
        const now = Date.now()
        if (now - lastTick > 200) {
          lastTick = now
          opts.onProgress?.(received, total)
        }
        cb(null, chunk)
      }
    })
    try {
      await pipeline(Readable.fromWeb(res.body as import('node:stream/web').ReadableStream), meter, createWriteStream(destPath), { signal: opts.signal })
    } catch (e) {
      throw toCloudError(e)
    }
    opts.onProgress?.(received, total)
    return { bytes: received, md5: h.digest('hex') }
  }

  async readFile(fileId: string): Promise<Buffer> {
    const res = await withBackoff(() => this.send(`${API}/files/${encodeURIComponent(fileId)}`, { query: { alt: 'media', ...ALL_DRIVES } }), { shouldRetry: retryableHttp })
    return Buffer.from(await res.arrayBuffer())
  }

  private async multipart(url: string, method: string, meta: Record<string, unknown>, data: Buffer, mimeType: string): Promise<DriveFile> {
    const boundary = `photos${Date.now().toString(36)}`
    const body = Buffer.concat([
      Buffer.from(`--${boundary}\r\ncontent-type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n--${boundary}\r\ncontent-type: ${mimeType}\r\n\r\n`),
      data,
      Buffer.from(`\r\n--${boundary}--`)
    ])
    const res = await this.send(url, {
      method,
      query: { uploadType: 'multipart', fields: FILE_FIELDS, ...ALL_DRIVES },
      headers: { 'content-type': `multipart/related; boundary=${boundary}` },
      body: new Uint8Array(body)
    })
    return (await res.json()) as DriveFile
  }

  async uploadFile(src: string | Buffer, remoteFolderId: string, name: string, mimeType = 'application/octet-stream'): Promise<RemoteFile> {
    const data = typeof src === 'string' ? await readFile(src) : src
    return this.toRemote(await this.multipart(`${UPLOAD}/files`, 'POST', { name, parents: [remoteFolderId] }, data, mimeType), null)
  }

  async updateFile(fileId: string, data: string | Buffer, mimeType = 'application/octet-stream'): Promise<RemoteFile> {
    return this.toRemote(await this.multipart(`${UPLOAD}/files/${encodeURIComponent(fileId)}`, 'PATCH', {}, Buffer.from(data), mimeType), null)
  }

  async renameFile(fileId: string, name: string): Promise<void> {
    await this.send(`${API}/files/${encodeURIComponent(fileId)}`, {
      method: 'PATCH', query: { fields: 'id', ...ALL_DRIVES }, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name })
    })
  }

  async moveFile(fileId: string, newParentId: string): Promise<void> {
    const meta = await this.getMetadata(fileId)
    const old = meta?.parentId
    if (!old || old === newParentId) return
    await this.send(`${API}/files/${encodeURIComponent(fileId)}`, {
      method: 'PATCH',
      query: { addParents: newParentId, removeParents: old, fields: 'id,parents', ...ALL_DRIVES },
      headers: { 'content-type': 'application/json' },
      body: '{}'
    })
  }

  /** Only used on files this app created inside `.photosapp/` (drive.file scope). */
  async deleteFile(fileId: string): Promise<void> {
    await this.send(`${API}/files/${encodeURIComponent(fileId)}`, { method: 'DELETE', query: ALL_DRIVES })
  }

  async findChild(parentId: string, name: string): Promise<RemoteFile | null> {
    const r = await this.json<DriveList>(`${API}/files`, {
      query: { q: `'${esc(parentId)}' in parents and name='${esc(name)}' and trashed=false`, fields: LIST_FIELDS, pageSize: '10', ...LIST_DRIVES }
    })
    return r.files[0] ? this.toRemote(r.files[0], null) : null
  }

  async listChildren(parentId: string): Promise<RemoteFile[]> {
    const out: RemoteFile[] = []
    let pageToken: string | undefined
    do {
      const r = await this.json<DriveList>(`${API}/files`, {
        query: { q: `'${esc(parentId)}' in parents and trashed=false`, fields: LIST_FIELDS, pageSize: '1000', ...LIST_DRIVES, ...(pageToken ? { pageToken } : {}) }
      })
      out.push(...r.files.map((f) => this.toRemote(f, null)))
      pageToken = r.nextPageToken
    } while (pageToken)
    return out
  }

  async getMetadata(fileId: string): Promise<RemoteFile | null> {
    try {
      const f = await this.json<DriveFile>(`${API}/files/${encodeURIComponent(fileId)}`, { query: { fields: FILE_FIELDS, ...ALL_DRIVES }, foreground: true })
      return this.toRemote(f, null)
    } catch (e) {
      if (e instanceof CloudError && e.code === 'E_NOT_FOUND') return null
      throw e
    }
  }

  async ensureFolder(parentId: string, name: string): Promise<string> {
    const hit = await this.findChild(parentId, name)
    if (hit) return hit.fileId
    const res = await this.send(`${API}/files`, {
      method: 'POST', query: { fields: 'id', ...ALL_DRIVES }, headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name, mimeType: FOLDER_MIME, parents: [parentId] })
    })
    return ((await res.json()) as { id: string }).id
  }

  webLink(fileId: string): string {
    return `https://drive.google.com/file/d/${encodeURIComponent(fileId)}/view`
  }

  getQuotaState(): QuotaState {
    return this.governor.state()
  }
}
