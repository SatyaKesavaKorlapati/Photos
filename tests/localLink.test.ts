import { describe, expect, it } from 'vitest'
import { listAssets } from '../src/main/queries'
import { applyDiskLinks } from '../src/main/services/localLink'
import { addConnection, addLocal, freshDb, row } from './helpers'

describe('a Drive photo that is also on disk', () => {
  it('keeps one row and tags it as on this computer and in that account', () => {
    const d = freshDb()
    addConnection(d, 1)
    const id = addLocal(d, 'IMG_9729.HEIC', 2810452)
    d.prepare("UPDATE assets SET local_present = 0, cloud_state = 'cloud_only', original_path = 'cloud://1/file' WHERE id = ?").run(id)
    d.prepare(`INSERT INTO cloud_asset_sources (asset_id, cloud_connection_id, cloud_file_id, remote_path, remote_size, role)
      VALUES (?, 1, 'file', 'Photos/IMG_9729.HEIC', 2810452, 'primary')`).run(id)
    const only = addLocal(d, 'IMG_0002.HEIC', 10)
    d.prepare("UPDATE assets SET local_present = 0, cloud_state = 'cloud_only', original_path = 'cloud://1/other' WHERE id = ?").run(only)

    const n = applyDiskLinks(new Map([['img_9729.heic|2810452', { path: 'D:/Phone/202612_a/IMG_9729.HEIC', mtime: 5 }]]))
    expect(n).toBe(1)
    expect(row(d, 'SELECT original_path, local_present, cloud_state, dir FROM assets WHERE id = ?', id)).toMatchObject({
      original_path: 'D:/Phone/202612_a/IMG_9729.HEIC',
      local_present: 1,
      cloud_state: 'synced',
      dir: 'D:/Phone/202612_a'
    })
    expect(listAssets('library').find((a) => a.id === id)).toMatchObject({ cs: 'synced', drive: 'a1@example.com' })
    expect(row(d, 'SELECT cloud_state, local_present FROM assets WHERE id = ?', only).cloud_state).toBe('cloud_only')
  })

  it('prefers the library file over a downloaded cache copy', () => {
    const d = freshDb()
    addConnection(d, 1)
    const id = addLocal(d, 'IMG_9729.HEIC', 100, { original_path: 'C:/Users/korla/AppData/Roaming/Photos/Library/Cache/cloud/1k/file/IMG_9729.HEIC' })
    d.prepare("UPDATE assets SET cloud_state = 'synced' WHERE id = ?").run(id)
    d.prepare(`INSERT INTO cloud_asset_sources (asset_id, cloud_connection_id, cloud_file_id, remote_path, remote_size, role)
      VALUES (?, 1, 'file', 'Photos/IMG_9729.HEIC', 100, 'primary')`).run(id)
    const n = applyDiskLinks(new Map([
      ['img_9729.heic|100', { path: 'C:/Users/korla/AppData/Roaming/Photos/Library/Cache/cloud/1k/file/IMG_9729.HEIC', mtime: 1 }],
      ['img_9729.heic|100', { path: 'D:/Phone/202612_a/IMG_9729.HEIC', mtime: 2 }]
    ]))
    expect(n).toBe(1)
    expect(row(d, 'SELECT original_path, dir, cloud_state FROM assets WHERE id = ?', id)).toMatchObject({
      original_path: 'D:/Phone/202612_a/IMG_9729.HEIC',
      dir: 'D:/Phone/202612_a',
      cloud_state: 'synced'
    })
  })

  it('does not take a path that already belongs to another photo', () => {
    const d = freshDb()
    const local = addLocal(d, 'IMG_0001.HEIC', 64, { original_path: 'D:/Phone/IMG_0001.HEIC' })
    const cloud = addLocal(d, 'IMG_0001.HEIC', 64)
    d.prepare("UPDATE assets SET local_present = 0, cloud_state = 'cloud_only', original_path = 'cloud://1/file' WHERE id = ?").run(cloud)
    expect(applyDiskLinks(new Map([['img_0001.heic|64', { path: 'D:/Phone/IMG_0001.HEIC', mtime: 1 }]]))).toBe(0)
    expect(row(d, 'SELECT local_present FROM assets WHERE id = ?', local).local_present).toBe(1)
    expect(row(d, 'SELECT cloud_state FROM assets WHERE id = ?', cloud).cloud_state).toBe('cloud_only')
  })
})
