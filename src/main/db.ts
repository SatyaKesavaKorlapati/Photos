import { DatabaseSync } from 'node:sqlite'
import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'

export type DB = DatabaseSync

let db: DatabaseSync | null = null

export const SCHEMA = `
CREATE TABLE IF NOT EXISTS assets (
  id INTEGER PRIMARY KEY,
  group_key TEXT NOT NULL UNIQUE,
  dir TEXT NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  original_path TEXT NOT NULL,
  edited_path TEXT,
  live_path TEXT,
  live_edited_path TEXT,
  aae_path TEXT,
  sidecars TEXT NOT NULL DEFAULT '[]',
  size_original INTEGER NOT NULL DEFAULT 0,
  size_total INTEGER NOT NULL DEFAULT 0,
  width INTEGER, height INTEGER, duration REAL,
  taken_at INTEGER NOT NULL DEFAULT 0,
  tz TEXT,
  mtime INTEGER NOT NULL DEFAULT 0,
  imported_at INTEGER NOT NULL DEFAULT 0,
  import_id INTEGER,
  make TEXT, model TEXT, lens TEXT, software TEXT,
  iso INTEGER, fnumber REAL, exposure REAL, focal REAL, focal35 REAL, ev REAL, flash INTEGER,
  lat REAL, lon REAL, alt REAL,
  subtypes TEXT NOT NULL DEFAULT '',
  live_style TEXT,
  content_id TEXT,
  edits TEXT,
  quality TEXT,
  tech TEXT,
  favorite INTEGER NOT NULL DEFAULT 0,
  hidden INTEGER NOT NULL DEFAULT 0,
  deleted_at INTEGER,
  rotation INTEGER NOT NULL DEFAULT 0,
  title TEXT, caption TEXT, keywords TEXT,
  ai_caption TEXT, ai_tags TEXT,
  meta_done INTEGER NOT NULL DEFAULT 0,
  thumb_done INTEGER NOT NULL DEFAULT 0,
  copied INTEGER NOT NULL DEFAULT 0,
  sha256 TEXT
);
CREATE INDEX IF NOT EXISTS idx_assets_taken ON assets(taken_at);
CREATE INDEX IF NOT EXISTS idx_assets_meta ON assets(meta_done);
CREATE INDEX IF NOT EXISTS idx_assets_thumb ON assets(thumb_done);
CREATE INDEX IF NOT EXISTS idx_assets_dir ON assets(dir);

CREATE TABLE IF NOT EXISTS imports (
  id INTEGER PRIMARY KEY,
  source TEXT NOT NULL,
  mode TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  added INTEGER NOT NULL DEFAULT 0,
  skipped INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS albums (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  parent_id INTEGER,
  is_folder INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  sort INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS album_assets (
  album_id INTEGER NOT NULL,
  asset_id INTEGER NOT NULL,
  added_at INTEGER NOT NULL,
  PRIMARY KEY (album_id, asset_id)
);
`

const CLOUD_TABLES = `
CREATE TABLE IF NOT EXISTS cloud_connections (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  provider            TEXT    NOT NULL,
  account_email       TEXT    NOT NULL,
  account_id          TEXT    NOT NULL,
  display_name        TEXT,
  root_folder_id      TEXT    NOT NULL,
  root_folder_path    TEXT    NOT NULL,
  priority            INTEGER NOT NULL DEFAULT 100,
  status              TEXT    NOT NULL DEFAULT 'active',
  changes_page_token  TEXT,
  catalog_enabled     INTEGER NOT NULL DEFAULT 0,
  catalog_file_id     TEXT,
  last_indexed_at     INTEGER,
  last_error          TEXT,
  created_at          INTEGER NOT NULL,
  UNIQUE(provider, account_id, root_folder_id)
);

CREATE TABLE IF NOT EXISTS cloud_asset_sources (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  asset_id            INTEGER NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  cloud_connection_id INTEGER NOT NULL REFERENCES cloud_connections(id) ON DELETE CASCADE,
  cloud_file_id       TEXT    NOT NULL,
  remote_path         TEXT    NOT NULL,
  remote_size         INTEGER NOT NULL,
  remote_md5          TEXT,
  remote_modified_at  INTEGER,
  role                TEXT    NOT NULL DEFAULT 'primary',
  verified_at         INTEGER,
  UNIQUE(cloud_connection_id, cloud_file_id)
);
CREATE INDEX IF NOT EXISTS idx_cas_asset ON cloud_asset_sources(asset_id);
CREATE INDEX IF NOT EXISTS idx_cas_md5   ON cloud_asset_sources(remote_md5);

CREATE TABLE IF NOT EXISTS cloud_operations (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  operation           TEXT    NOT NULL,
  asset_id            INTEGER REFERENCES assets(id) ON DELETE CASCADE,
  cloud_connection_id INTEGER REFERENCES cloud_connections(id) ON DELETE CASCADE,
  priority            INTEGER NOT NULL DEFAULT 50,
  status              TEXT    NOT NULL DEFAULT 'pending',
  retries             INTEGER NOT NULL DEFAULT 0,
  max_retries         INTEGER NOT NULL DEFAULT 5,
  payload             TEXT,
  last_error_code     TEXT,
  last_error          TEXT,
  created_at          INTEGER NOT NULL,
  last_attempted_at   INTEGER,
  next_attempt_at     INTEGER NOT NULL DEFAULT 0,
  completed_at        INTEGER
);
CREATE INDEX IF NOT EXISTS idx_ops_runnable ON cloud_operations(status, next_attempt_at, priority);

CREATE TABLE IF NOT EXISTS cache_entries (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  asset_id       INTEGER NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  variant        TEXT    NOT NULL,
  file_path      TEXT    NOT NULL,
  bytes          INTEGER NOT NULL,
  pinned         INTEGER NOT NULL DEFAULT 0,
  created_at     INTEGER NOT NULL,
  last_access_at INTEGER NOT NULL,
  access_count   INTEGER NOT NULL DEFAULT 1,
  UNIQUE(asset_id, variant)
);
CREATE INDEX IF NOT EXISTS idx_cache_lru ON cache_entries(pinned, last_access_at);
`

const CLOUD_COLUMNS: [string, string][] = [
  ['local_present', 'INTEGER NOT NULL DEFAULT 1'],
  ['keep_offline', 'INTEGER NOT NULL DEFAULT 0'],
  ['cloud_state', "TEXT NOT NULL DEFAULT 'local_only'"],
  ['cloud_verified_at', 'INTEGER'],
  ['local_md5', 'TEXT'],
  ['thumb_cached', 'INTEGER NOT NULL DEFAULT 0'],
  ['offloaded_at', 'INTEGER'],
  ['offloaded_bytes', 'INTEGER']
]

const columnsOf = (d: DatabaseSync, table: string): Set<string> =>
  new Set((d.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name))

/** Forward-only migrations. Each runs once, inside a transaction, after a full copy of the database is taken. */
const MIGRATIONS: { version: number; up: (d: DatabaseSync) => void }[] = [
  { version: 1, up: () => undefined },
  {
    version: 2,
    up: (d) => {
      d.exec(CLOUD_TABLES)
      const cols = columnsOf(d, 'assets')
      for (const [name, type] of CLOUD_COLUMNS) {
        if (!cols.has(name)) d.exec(`ALTER TABLE assets ADD COLUMN ${name} ${type}`)
      }
      d.exec('CREATE INDEX IF NOT EXISTS idx_assets_cloud_state ON assets(cloud_state, local_present)')
      d.exec('CREATE INDEX IF NOT EXISTS idx_assets_local_md5 ON assets(local_md5)')
    }
  },
  {
    // "Keep Local" on a conflict remembers which Drive version was turned down; a newer one raises the conflict again.
    version: 3,
    up: (d) => {
      if (!columnsOf(d, 'assets').has('cloud_rejected_md5')) d.exec('ALTER TABLE assets ADD COLUMN cloud_rejected_md5 TEXT')
    }
  },
  {
    // Which file a cached thumbnail was made from. A Drive folder removal must not keep showing the old picture.
    version: 4,
    up: (d) => {
      if (!columnsOf(d, 'assets').has('thumb_source')) d.exec('ALTER TABLE assets ADD COLUMN thumb_source TEXT')
    }
  },
  {
    // 0 means the saved thumbnail was never fetched for the file now on screen.
    version: 5,
    up: (d) => {
      if (!columnsOf(d, 'assets').has('thumb_gen')) d.exec('ALTER TABLE assets ADD COLUMN thumb_gen INTEGER NOT NULL DEFAULT 0')
    }
  }
]

export const SCHEMA_VERSION = MIGRATIONS[MIGRATIONS.length - 1].version

export function runMigrations(d: DatabaseSync, file: string | null): number {
  d.exec('CREATE TABLE IF NOT EXISTS schema_version (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL)')
  const row = d.prepare('SELECT MAX(version) AS v FROM schema_version').get() as { v: number | null }
  const current = row.v ?? 0
  const pending = MIGRATIONS.filter((m) => m.version > current)
  if (!pending.length) return current
  const hasData = (d.prepare('SELECT COUNT(*) AS n FROM assets').get() as { n: number }).n > 0
  if (file && hasData) {
    const bak = `${file}.bak-v${Math.max(1, current)}-${new Date().toISOString().replace(/[:.]/g, '-')}`
    if (!existsSync(bak)) d.exec(`VACUUM INTO '${bak.replace(/'/g, "''")}'`)
  }
  for (const m of pending) {
    d.exec('BEGIN')
    try {
      m.up(d)
      d.prepare('INSERT INTO schema_version (version, applied_at) VALUES (?, ?)').run(m.version, Date.now())
      d.exec('COMMIT')
    } catch (e) {
      d.exec('ROLLBACK')
      throw e
    }
  }
  return SCHEMA_VERSION
}

export function initSchema(d: DatabaseSync, file: string | null): void {
  d.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;')
  d.exec(SCHEMA)
  const cols = columnsOf(d, 'assets')
  // In-app edits: the recipe, its rendered still/movie, and the Live Photo motion render. Originals are never touched.
  for (const [name, type] of [['user_edits', 'TEXT'], ['user_render', 'TEXT'], ['user_live_render', 'TEXT'], ['user_edit_at', 'INTEGER']]) {
    if (!cols.has(name)) d.exec(`ALTER TABLE assets ADD COLUMN ${name} ${type}`)
  }
  runMigrations(d, file)
}

export function openDb(libraryDir: string): DatabaseSync {
  mkdirSync(libraryDir, { recursive: true })
  const file = join(libraryDir, 'photos.db')
  db = new DatabaseSync(file)
  initSchema(db, file)
  return db
}

/** Swaps in a database for tests. */
export function useDb(d: DatabaseSync): void {
  db = d
}

export function getDb(): DatabaseSync {
  if (!db) throw new Error('database not open')
  return db
}

export function tx<T>(fn: () => T): T {
  const d = getDb()
  d.exec('BEGIN')
  try {
    const r = fn()
    d.exec('COMMIT')
    return r
  } catch (e) {
    d.exec('ROLLBACK')
    throw e
  }
}
