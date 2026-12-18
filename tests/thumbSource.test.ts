import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { freshDb } from './helpers'
import { cachedThumbIsCurrent, rememberThumbSource } from '../src/main/services/thumbSource'

describe('thumbnail source', () => {
  const dirs: string[] = []
  afterEach(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true })
    dirs.length = 0
  })

  it('keeps a saved thumbnail and only rebuilds one known to be from another file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'thumb-src-'))
    dirs.push(dir)
    const d = freshDb()
    const id = Number(
      d.prepare(`INSERT INTO assets (group_key, dir, name, kind, original_path, sidecars)
        VALUES ('k', 'Drive', 'notes.jpg', 'photo', 'cloud://2/galaxy-file', '[]')`).run().lastInsertRowid
    )
    const file = join(dir, 'thumb.jpg')
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, 'saved-thumbnail')

    expect(await cachedThumbIsCurrent(id, file)).toBe(true)
    expect(existsSync(file)).toBe(true)

    d.prepare('UPDATE assets SET original_path = ? WHERE id = ?').run('cloud://2/other-file', id)
    expect(await cachedThumbIsCurrent(id, file)).toBe(false)
    expect(existsSync(file)).toBe(false)

    writeFileSync(file, 'galaxy-thumbnail')
    rememberThumbSource(id)
    expect(await cachedThumbIsCurrent(id, file)).toBe(true)
  })
})
