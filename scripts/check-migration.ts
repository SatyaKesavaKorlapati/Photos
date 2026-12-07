// Runs the schema migration against a copy of a real library database. The source file is opened read-only.
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { initSchema } from '../src/main/db'

const src = process.argv[2]
if (!src) throw new Error('usage: check-migration <photos.db>')
const dir = mkdtempSync(join(tmpdir(), 'photos-mig-real-'))
const copy = join(dir, 'photos.db')
const ro = new DatabaseSync(src, { readOnly: true })
ro.exec(`VACUUM INTO '${copy.replace(/'/g, "''")}'`)
const before = (ro.prepare('SELECT COUNT(*) n FROM assets').get() as { n: number }).n
ro.close()

const d = new DatabaseSync(copy)
const t0 = Date.now()
initSchema(d, copy)
const ms = Date.now() - t0
const after = (d.prepare('SELECT COUNT(*) n FROM assets').get() as { n: number }).n
const states = d.prepare('SELECT cloud_state, local_present, COUNT(*) n FROM assets GROUP BY 1, 2').all()
const albums = (d.prepare('SELECT COUNT(*) n FROM albums').get() as { n: number }).n
const version = (d.prepare('SELECT MAX(version) v FROM schema_version').get() as { v: number }).v
d.close()
console.log(JSON.stringify({ before, after, albums, version, ms, states, backups: readdirSync(dir).filter((f) => f.includes('.bak-')) }))
