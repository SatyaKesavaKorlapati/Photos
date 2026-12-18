import { randomUUID } from 'node:crypto'
import { getDb, tx } from '../db'
import { CloudError, toCloudError } from '../cloud/errors'
import { cloudPath } from '../cloud/paths'
import { derivedQuality, formatLabel } from '../../shared/qualityTags'
import { classify, groupKey, isPrivateLibraryPath, pairRemote, relDirOf, type RemoteGroup, type SourceRole } from '../util/livePhoto'
import { stemKey } from '../scan'
import { bestCaptureTime } from '../util/captureTime'
import type { CloudProvider, RemoteFile } from '../cloud/provider'
import type { ConnectionRow } from '../cloud/connections'
import type { IndexProgress } from '../../shared/cloudContract'

export interface IndexRunOptions {
  signal?: AbortSignal
  onProgress?: (p: IndexProgress) => void
  /** Called after each committed batch so the grid can fill in progressively. */
  onBatch?: (assetIds: number[]) => void
  /** Every listed file, so short-lived thumbnail links can be kept in memory. */
  onFiles?: (files: RemoteFile[]) => void
  now?: () => number
}

interface SourceRef { assetId: number; role: SourceRole; md5: string | null; path: string }

const BATCH = 400

const sizeKey = (name: string, size: number): string => `${name.toLowerCase()}|${size}`

class Matcher {
  readonly byMd5 = new Map<string, number>()
  readonly byNameSize = new Map<string, number>()
  readonly sources = new Map<string, SourceRef>()
  readonly byGroup = new Map<string, number>()
  readonly seen = new Set<string>()
  /** Assets that already belong to some other Drive folder. A shared file name is not enough to glue those together. */
  readonly ownedElsewhere = new Set<number>()

  constructor(readonly conn: ConnectionRow) {
    const d = getDb()
    for (const r of d.prepare('SELECT id, name, size_original, local_md5 FROM assets WHERE local_present = 1').all() as { id: number; name: string; size_original: number; local_md5: string | null }[]) {
      if (r.local_md5) this.byMd5.set(r.local_md5, r.id)
      if (!this.byNameSize.has(sizeKey(r.name, r.size_original))) this.byNameSize.set(sizeKey(r.name, r.size_original), r.id)
    }
    for (const r of d.prepare("SELECT asset_id, remote_md5 FROM cloud_asset_sources WHERE role = 'primary' AND remote_md5 IS NOT NULL").all() as { asset_id: number; remote_md5: string }[]) {
      if (!this.byMd5.has(r.remote_md5)) this.byMd5.set(r.remote_md5, r.asset_id)
    }
    for (const r of d.prepare('SELECT DISTINCT asset_id FROM cloud_asset_sources WHERE cloud_connection_id != ?').all(conn.id) as { asset_id: number }[]) {
      this.ownedElsewhere.add(r.asset_id)
    }
    for (const r of d.prepare('SELECT asset_id, cloud_file_id, role, remote_md5, remote_path FROM cloud_asset_sources WHERE cloud_connection_id = ?').all(conn.id) as { asset_id: number; cloud_file_id: string; role: SourceRole; remote_md5: string | null; remote_path: string }[]) {
      this.sources.set(r.cloud_file_id, { assetId: r.asset_id, role: r.role, md5: r.remote_md5, path: r.remote_path })
      this.byGroup.set(groupKey(relDirOf(r.remote_path), r.remote_path.split('/').pop()!), r.asset_id)
    }
  }
}

export class Indexer {
  readonly progress: IndexProgress
  private readonly now: () => number
  private readonly touched = new Set<number>()

  constructor(private readonly conn: ConnectionRow, private readonly provider: CloudProvider, mode: 'full' | 'incremental', private readonly opts: IndexRunOptions = {}) {
    this.now = opts.now ?? Date.now
    this.progress = { jobId: randomUUID(), connectionId: conn.id, mode, phase: 'listing', scanned: 0, matched: 0, added: 0, missing: 0, apiCalls: 0 }
  }

  private emit(patch: Partial<IndexProgress> = {}): void {
    Object.assign(this.progress, patch, { apiCalls: this.progress.apiCalls })
    this.opts.onProgress?.({ ...this.progress })
  }

  private checkAbort(): void {
    if (this.opts.signal?.aborted) throw new CloudError('E_INTERRUPTED', 'Index cancelled')
  }

  async run(): Promise<IndexProgress & { pageToken: string }> {
    const calls0 = this.provider.getQuotaState().usedMinute
    const track = () => { this.progress.apiCalls = Math.max(0, this.provider.getQuotaState().usedMinute - calls0) }
    try {
      const m = new Matcher(this.conn)
      let pageToken: string
      if (this.progress.mode === 'full' || !this.conn.changes_page_token) {
        this.progress.mode = 'full'
        pageToken = await this.provider.getStartPageToken()
        const files: RemoteFile[] = []
        const parked: RemoteFile[] = []
        for await (const page of this.provider.listTree(this.conn.root_folder_id, { signal: this.opts.signal })) {
          for (const f of page) {
            if (f.isFolder || !f.md5 || !classify(f.name)) continue
            if (isPrivateLibraryPath(f.relativePath)) parked.push(f)
            else files.push(f)
          }
          this.opts.onFiles?.(page)
          track()
          this.emit({ scanned: this.progress.scanned + page.length })
        }
        this.emit({ phase: 'matching' })
        this.noteParked(m, parked)
        await this.applyGroups(m, pairRemote(files))
        this.sweep(m, (fileId) => !m.seen.has(fileId))
      } else {
        pageToken = await this.applyChanges(m, this.conn.changes_page_token)
      }
      track()
      this.emit({ phase: 'done' })
      return { ...this.progress, pageToken }
    } catch (e) {
      const ce = toCloudError(e)
      track()
      this.emit({ phase: 'error', error: ce.message, errorCode: ce.code })
      throw ce
    }
  }

  /** A file inside `.photos-hidden` stays linked and hidden. It is not a new library item. */
  private noteParked(m: Matcher, files: RemoteFile[]): void {
    if (!files.length) return
    const d = getDb()
    const pathUp = d.prepare('UPDATE cloud_asset_sources SET remote_path = ? WHERE cloud_connection_id = ? AND cloud_file_id = ?')
    const hide = d.prepare('UPDATE assets SET hidden = 1 WHERE id = ?')
    tx(() => {
      for (const f of files) {
        m.seen.add(f.fileId)
        const src = m.sources.get(f.fileId)
        if (!src) continue
        pathUp.run(f.relativePath, this.conn.id, f.fileId)
        if (f.relativePath.split('/').some((s) => s.toLowerCase() === '.photos-deleted')) {
          d.prepare('UPDATE assets SET deleted_at = COALESCE(deleted_at, ?) WHERE id = ?').run(Date.now(), src.assetId)
        } else hide.run(src.assetId)
        m.sources.set(f.fileId, { ...src, path: f.relativePath })
        this.touched.add(src.assetId)
      }
    })
  }

  private async applyGroups(m: Matcher, groups: RemoteGroup[]): Promise<void> {
    for (let i = 0; i < groups.length; i += BATCH) {
      this.checkAbort()
      const batch = groups.slice(i, i + BATCH)
      const ids = tx(() => batch.map((g) => this.applyGroup(m, g)))
      this.opts.onBatch?.(ids)
      this.emit()
      await new Promise((r) => setImmediate(r))
    }
  }

  private applyGroup(m: Matcher, g: RemoteGroup): number {
    const d = getDb()
    for (const { file } of g.members) m.seen.add(file.fileId)
    const p = g.primary
    let assetId = m.sources.get(p.fileId)?.assetId ?? m.byGroup.get(g.key)
    if (assetId === undefined && p.md5) assetId = m.byMd5.get(p.md5)
    if (assetId === undefined) {
      const named = m.byNameSize.get(sizeKey(p.name, p.size))
      if (named !== undefined && !m.ownedElsewhere.has(named)) assetId = named
    }
    // A companion arriving on its own (the .MOV after its .HEIC) groups alone; it joins the existing asset in its real role.
    const joined = assetId !== undefined && !m.sources.has(p.fileId) && m.byGroup.get(g.key) === assetId &&
      !!d.prepare("SELECT 1 FROM cloud_asset_sources WHERE asset_id = ? AND role = 'primary' AND cloud_connection_id = ?").get(assetId, this.conn.id)

    const now = this.now()
    if (assetId === undefined) {
      assetId = this.insertCloudAsset(g, now)
      this.progress.added++
    } else {
      const a = d.prepare('SELECT local_present, local_md5, cloud_state, cloud_rejected_md5 FROM assets WHERE id = ?').get(assetId) as
        { local_present: number; local_md5: string | null; cloud_state: string; cloud_rejected_md5: string | null } | undefined
      if (!a) {
        assetId = this.insertCloudAsset(g, now)
        this.progress.added++
      } else {
        if (a.local_present) {
          const conflict = !!(a.local_md5 && p.md5 && a.local_md5 !== p.md5)
          const verified = !!(a.local_md5 && p.md5 && a.local_md5 === p.md5)
          const rejected = conflict && p.md5 === a.cloud_rejected_md5
          const state = rejected ? 'local_only' : conflict ? 'conflict' : verified ? 'synced' : a.cloud_state === 'conflict' ? 'conflict' : 'synced'
          d.prepare(`UPDATE assets SET cloud_state = ?, cloud_verified_at = CASE WHEN ? THEN ? ELSE cloud_verified_at END WHERE id = ?`)
            .run(state, verified ? 1 : 0, now, assetId)
        } else if (!joined) {
          // The group's primary can change (the original was removed, the edit remains): keep the row pointing at a live file.
          // Only within the same account: a twin copy in another account must not steal the row.
          d.prepare("UPDATE assets SET cloud_state = 'cloud_only', original_path = ?, name = ? WHERE id = ? AND original_path LIKE ?")
            .run(cloudPath(this.conn.id, p.fileId), p.name, assetId, `${cloudPath(this.conn.id, '')}%`)
        }
        this.progress.matched++
      }
    }
    let members = g.members
    if (joined) {
      const assetKind = (d.prepare('SELECT kind FROM assets WHERE id = ?').get(assetId) as { kind: string }).kind
      members = g.members.map((x) => ({ ...x, role: x.role === 'primary' ? companionRole(x.file.name, assetKind) : x.role }))
      this.linkCompanions(assetId, members)
    }
    const up = d.prepare(`INSERT INTO cloud_asset_sources (asset_id, cloud_connection_id, cloud_file_id, remote_path, remote_size, remote_md5, remote_modified_at, role, verified_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(cloud_connection_id, cloud_file_id) DO UPDATE SET asset_id = excluded.asset_id, remote_path = excluded.remote_path, remote_size = excluded.remote_size,
        remote_md5 = excluded.remote_md5, remote_modified_at = excluded.remote_modified_at, role = excluded.role`)
    for (const { file, role } of members) {
      up.run(assetId, this.conn.id, file.fileId, file.relativePath, file.size, file.md5, file.modifiedTime || null, role, null)
      m.sources.set(file.fileId, { assetId, role, md5: file.md5, path: file.relativePath })
    }
    if (p.md5 && !m.byMd5.has(p.md5)) m.byMd5.set(p.md5, assetId)
    m.byGroup.set(g.key, assetId)
    this.touched.add(assetId)
    return assetId
  }

  /** Fills the companion path columns of a cloud-only asset when its movie or edit shows up later. */
  private linkCompanions(assetId: number, members: RemoteGroup['members']): void {
    const d = getDb()
    const a = d.prepare('SELECT local_present, subtypes FROM assets WHERE id = ?').get(assetId) as { local_present: number; subtypes: string }
    if (a.local_present) return
    const col: Partial<Record<SourceRole, string>> = { live_video: 'live_path', edited: 'edited_path', live_edited: 'live_edited_path', sidecar_aae: 'aae_path' }
    for (const { file, role } of members) {
      const c = col[role]
      if (c) d.prepare(`UPDATE assets SET ${c} = COALESCE(${c}, ?) WHERE id = ?`).run(cloudPath(this.conn.id, file.fileId), assetId)
    }
    if (members.some((x) => x.role === 'live_video') && !a.subtypes.split(',').includes('live')) {
      d.prepare("UPDATE assets SET subtypes = TRIM(subtypes || ',live', ',') WHERE id = ?").run(assetId)
    }
  }

  private insertCloudAsset(g: RemoteGroup, now: number): number {
    const p = g.primary
    const im = p.imageMeta
    const vm = p.videoMeta ?? g.members.find((x) => x.role === 'live_video')?.file.videoMeta
    const find = (role: SourceRole) => g.members.find((x) => x.role === role)?.file
    const live = find('live_video')
    const edited = find('edited')
    const liveEdited = find('live_edited')
    const aae = find('sidecar_aae')
    const total = g.members.reduce((s, x) => s + x.file.size, 0)
    const taken = bestCaptureTime({
      imageTime: im?.time, name: p.name, dir: g.relDir,
      modifiedTime: p.modifiedTime, createdTime: p.createdTime, now
    })
    const root = this.conn.root_folder_path.replace(/^\/+|\/+$/g, '')
    const dir = ['Google Drive', root, g.relDir].filter(Boolean).join('/')
    const subtypes = [live && g.kind === 'photo' ? 'live' : '', edited ? 'edited' : ''].filter(Boolean).join(',')
    const width = im?.width ?? vm?.width ?? null
    const height = im?.height ?? vm?.height ?? null
    const quality = derivedQuality({ name: p.name, kind: g.kind, width, height, subtypes })
    const tech = {
      format: formatLabel(p.name) || quality[0] || '',
      fileFormat: (p.name.split('.').pop() ?? '').toUpperCase(),
      megapixels: g.kind === 'photo' && width && height ? Math.round((width * height) / 1e6) : undefined
    }
    const r = getDb().prepare(`INSERT INTO assets (group_key, dir, name, kind, original_path, edited_path, live_path, live_edited_path, aae_path, sidecars,
        size_original, size_total, width, height, duration, taken_at, mtime, imported_at, make, model, iso, fnumber, exposure, focal, lat, lon, alt,
        subtypes, quality, tech, meta_done, thumb_done, local_present, cloud_state)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0, 0, 'cloud_only')`)
      .run(
        `cloud:${this.conn.id}:${p.fileId}`, dir, p.name, g.kind, cloudPath(this.conn.id, p.fileId),
        edited ? cloudPath(this.conn.id, edited.fileId) : null,
        live ? cloudPath(this.conn.id, live.fileId) : null,
        liveEdited ? cloudPath(this.conn.id, liveEdited.fileId) : null,
        aae ? cloudPath(this.conn.id, aae.fileId) : null,
        p.size, total, width, height,
        g.kind === 'video' && vm?.durationMillis ? vm.durationMillis / 1000 : null,
        taken, p.modifiedTime || now, now,
        im?.cameraMake ?? null, im?.cameraModel ?? null, im?.iso ?? null, im?.aperture ?? null, im?.exposureTime ?? null, im?.focalLength ?? null,
        im?.latitude ?? null, im?.longitude ?? null, im?.altitude ?? null, subtypes,
        JSON.stringify(quality), JSON.stringify(tech)
      )
    return Number(r.lastInsertRowid)
  }

  /** Drops sources that are gone from Drive. Cloud-only assets keep their row and metadata and become `missing`. */
  private sweep(m: Matcher, gone: (fileId: string) => boolean): void {
    const d = getDb()
    const dead = [...m.sources.entries()].filter(([id]) => gone(id))
    if (!dead.length) return
    const assetIds = new Set(dead.map(([, r]) => r.assetId))
    tx(() => {
      const del = d.prepare('DELETE FROM cloud_asset_sources WHERE cloud_connection_id = ? AND cloud_file_id = ?')
      for (const [fileId] of dead) {
        del.run(this.conn.id, fileId)
        m.sources.delete(fileId)
      }
      for (const assetId of assetIds) {
        const primaryLeft = d.prepare("SELECT 1 FROM cloud_asset_sources WHERE asset_id = ? AND role = 'primary'").get(assetId)
        if (primaryLeft) continue
        const a = d.prepare('SELECT local_present, cloud_state FROM assets WHERE id = ?').get(assetId) as { local_present: number; cloud_state: string } | undefined
        if (!a) continue
        if (a.local_present) d.prepare("UPDATE assets SET cloud_state = 'local_only', cloud_verified_at = NULL WHERE id = ?").run(assetId)
        else if (a.cloud_state !== 'missing') {
          d.prepare("UPDATE assets SET cloud_state = 'missing' WHERE id = ?").run(assetId)
          this.progress.missing++
        }
        this.touched.add(assetId)
      }
    })
    this.opts.onBatch?.([...assetIds])
  }

  private async applyChanges(m: Matcher, token: string): Promise<string> {
    const changed: RemoteFile[] = []
    const removed = new Set<string>()
    let cursor = token
    for (;;) {
      this.checkAbort()
      const r = await this.provider.listChanges(cursor)
      for (const f of r.changed) changed.push(f)
      for (const id of r.removedFileIds) removed.add(id)
      this.opts.onFiles?.(r.changed)
      cursor = r.newPageToken
      this.emit({ scanned: changed.length + removed.size })
      if (!r.hasMore) break
    }
    this.emit({ phase: 'matching' })
    const dirs = new Map<string, string | null>()
    const inRoot: RemoteFile[] = []
    for (const f of changed) {
      if (!f.md5 || !classify(f.name)) continue
      if (!dirs.has(f.parentId)) dirs.set(f.parentId, await this.provider.resolveRelativePath(f.parentId, this.conn.root_folder_id))
      const dir = dirs.get(f.parentId)
      if (dir === null || dir === undefined || isPrivateLibraryPath(dir)) {
        if (dir && isPrivateLibraryPath(dir) && m.sources.has(f.fileId)) {
          this.noteParked(m, [{ ...f, relativePath: `${dir}/${f.name}` }])
        } else if (m.sources.has(f.fileId)) removed.add(f.fileId)
        continue
      }
      removed.delete(f.fileId)
      inRoot.push({ ...f, relativePath: dir ? `${dir}/${f.name}` : f.name })
    }
    await this.applyGroups(m, pairRemote(inRoot))
    this.sweep(m, (fileId) => removed.has(fileId))
    return cursor
  }

  touchedIds(): number[] {
    return [...this.touched]
  }
}

function companionRole(name: string, assetKind: string): SourceRole {
  const c = classify(name)
  if (c === 'sidecar') return 'sidecar_aae'
  if (c === 'video' && assetKind === 'photo') return 'live_video'
  if (c === 'image' && stemKey(name).variant === 'E') return 'edited'
  return 'sidecar'
}
