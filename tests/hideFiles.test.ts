import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { freshDb } from './helpers'
import { parkPath, unparkPath, relocateHidden, HIDDEN_DIR } from '../src/main/services/hideFiles'

describe('hidden folder paths', () => {
  it('mirrors the path under the library root and restores it', () => {
    const root = 'D:\\Dump'
    const file = join(root, '202407_a', 'IMG_0001.jpg')
    const parked = parkPath(file, [root])
    expect(parked).toBe(join(root, HIDDEN_DIR, '202407_a', 'IMG_0001.jpg'))
    expect(unparkPath(parked)).toBe(file)
    expect(parkPath(parked, [root])).toBe(parked)
  })

  it('falls back to the file folder when no library root matches', () => {
    const file = join('D:\\Loose', 'shot.jpg')
    expect(parkPath(file, [])).toBe(join('D:\\Loose', HIDDEN_DIR, 'shot.jpg'))
  })
})

describe('relocateHidden', () => {
  const dirs: string[] = []
  afterEach(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true })
    dirs.length = 0
  })

  it('moves the photo and its sidecar into the mirrored folder, then back', async () => {
    const root = mkdtempSync(join(tmpdir(), 'photos-hide-'))
    dirs.push(root)
    const folder = join(root, '202407_a')
    mkdirSync(folder)
    const photo = join(folder, 'IMG_0001.jpg')
    const live = join(folder, 'IMG_0001.mov')
    const aae = join(folder, 'IMG_0001.aae')
    writeFileSync(photo, 'photo')
    writeFileSync(live, 'live')
    writeFileSync(aae, 'aae')

    const d = freshDb()
    d.prepare('INSERT INTO imports (source, mode, started_at) VALUES (?, ?, ?)').run(root, 'reference', 1)
    const id = Number(
      d.prepare(`INSERT INTO assets (group_key, dir, name, kind, original_path, live_path, aae_path, sidecars, size_original, size_total)
        VALUES (?, ?, ?, 'photo', ?, ?, ?, '[]', 5, 5)`).run('k', folder, 'IMG_0001.jpg', photo, live, aae).lastInsertRowid
    )

    expect(await relocateHidden([id], true)).toBe(1)
    const parked = join(root, HIDDEN_DIR, '202407_a', 'IMG_0001.jpg')
    expect(existsSync(parked)).toBe(true)
    expect(existsSync(join(root, HIDDEN_DIR, '202407_a', 'IMG_0001.mov'))).toBe(true)
    expect(existsSync(join(root, HIDDEN_DIR, '202407_a', 'IMG_0001.aae'))).toBe(true)
    expect(existsSync(photo)).toBe(false)

    const row = d.prepare('SELECT original_path, live_path, aae_path, dir, name FROM assets WHERE id = ?').get(id) as {
      original_path: string
      live_path: string
      aae_path: string
      dir: string
      name: string
    }
    expect(row.original_path).toBe(parked)
    expect(row.dir).toBe(join(root, HIDDEN_DIR, '202407_a'))
    expect(row.name).toBe('IMG_0001.jpg')

    expect(await relocateHidden([id], false)).toBe(1)
    expect(existsSync(photo)).toBe(true)
    expect(existsSync(live)).toBe(true)
    expect(existsSync(aae)).toBe(true)
    expect(existsSync(join(root, HIDDEN_DIR))).toBe(false)
    const back = d.prepare('SELECT original_path, dir FROM assets WHERE id = ?').get(id) as { original_path: string; dir: string }
    expect(back.original_path).toBe(photo)
    expect(back.dir).toBe(folder)
  })
})
