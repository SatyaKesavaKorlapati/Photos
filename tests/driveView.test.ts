import { describe, expect, it } from 'vitest'
import { listAssets, sidebarCounts } from '../src/main/queries'
import { addConnection, addLocal, freshDb } from './helpers'

describe('one photo, local and Drive', () => {
  it('keeps a single library row, tags the account, and lists that drive in its own view', () => {
    const d = freshDb()
    addConnection(d, 1, 'root', 'satya@example.com')
    const both = addLocal(d, 'IMG_0001.HEIC', 64)
    d.prepare("UPDATE assets SET cloud_state = 'synced' WHERE id = ?").run(both)
    d.prepare(`INSERT INTO cloud_asset_sources (asset_id, cloud_connection_id, cloud_file_id, remote_path, remote_size, remote_md5, role)
      VALUES (?, 1, 'f1', 'Photos/IMG_0001.HEIC', 64, 'abc', 'primary')`).run(both)
    const local = addLocal(d, 'IMG_0002.HEIC', 10)

    const library = listAssets('library')
    expect(library).toHaveLength(2)
    expect(library.find((r) => r.id === both)).toMatchObject({ cs: 'synced', drive: 'satya@example.com' })
    expect(library.find((r) => r.id === local)?.cs).toBe('')
    expect(listAssets('drive:1').map((r) => r.id)).toEqual([both])
    expect(sidebarCounts()['drive:1']).toBe(1)
  })
})
