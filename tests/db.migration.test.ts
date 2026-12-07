import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { initSchema, SCHEMA, SCHEMA_VERSION } from '../src/main/db'

const cols = (d: DatabaseSync, t: string): Set<string> =>
  new Set((d.prepare(`PRAGMA table_info(${t})`).all() as { name: string }[]).map((c) => c.name))

const tables = (d: DatabaseSync): Set<string> =>
  new Set((d.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((r) => r.name))

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

describe('v2 cloud migration', () => {
  it('creates every cloud table and column on a fresh database', () => {
    const d = new DatabaseSync(':memory:')
    initSchema(d, null)
    const t = tables(d)
    for (const name of ['schema_version', 'cloud_connections', 'cloud_asset_sources', 'cloud_operations', 'cache_entries']) expect(t.has(name)).toBe(true)
    const a = cols(d, 'assets')
    for (const name of ['local_present', 'keep_offline', 'cloud_state', 'cloud_verified_at', 'local_md5', 'thumb_cached', 'offloaded_at', 'offloaded_bytes']) {
      expect(a.has(name)).toBe(true)
    }
    const v = d.prepare('SELECT MAX(version) v FROM schema_version').get() as { v: number }
    expect(v.v).toBe(SCHEMA_VERSION)
  })

  it('keeps existing rows working with local defaults and is idempotent', () => {
    const dir = mkdtempSync(join(tmpdir(), 'photos-mig-'))
    dirs.push(dir)
    const file = join(dir, 'photos.db')
    const old = new DatabaseSync(file)
    old.exec(SCHEMA)
    old.prepare("INSERT INTO assets (group_key, dir, name, kind, original_path) VALUES ('k', 'd', 'IMG_1.HEIC', 'photo', 'd/IMG_1.HEIC')").run()
    old.close()

    const d = new DatabaseSync(file)
    try {
      initSchema(d, file)
      initSchema(d, file)
      const row = d.prepare('SELECT local_present, keep_offline, cloud_state, thumb_cached FROM assets').get() as Record<string, unknown>
      expect({ ...row }).toEqual({ local_present: 1, keep_offline: 0, cloud_state: 'local_only', thumb_cached: 0 })
      const versions = d.prepare('SELECT COUNT(*) n FROM schema_version').get() as { n: number }
      expect(versions.n).toBe(SCHEMA_VERSION)
    } finally {
      d.close()
    }
    expect(readdirSync(dir).filter((f) => f.startsWith('photos.db.bak-v1')).length).toBe(1)
  })
})
