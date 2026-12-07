import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { OperationQueue, type OperationHandler } from '../src/main/services/operationQueue'
import { CloudError } from '../src/main/cloud/errors'
import type { CloudEvent } from '../src/shared/cloudContract'
import { addLocal, freshDb, row, rows } from './helpers'

const dir = mkdtempSync(join(tmpdir(), 'photos-queue-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

let d: DatabaseSync
let clock: number
let online: boolean
let events: CloudEvent[]

const settle = () => new Promise((r) => setTimeout(r, 5))

function deferred() {
  let resolve!: () => void
  let reject!: (e: unknown) => void
  const promise = new Promise<void>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

function makeQueue(handlers: Record<string, OperationHandler>, root?: string): OperationQueue {
  return new OperationQueue({ handlers, online: async () => online, emit: (e) => events.push(e), now: () => clock, cacheRoot: root ? () => root : undefined })
}

const status = (id: number) => row(d, 'SELECT status, retries, next_attempt_at, last_error_code FROM cloud_operations WHERE id = ?', id)

beforeEach(() => {
  d = freshDb()
  clock = 1_000_000
  online = true
  events = []
})

describe('operation queue', () => {
  it('runs by priority, three transfers and one catalog sync at a time', async () => {
    const gates = new Map<number, ReturnType<typeof deferred>>()
    const started: number[] = []
    const h: OperationHandler = (op) => {
      started.push(op.id)
      const g = deferred()
      gates.set(op.id, g)
      return g.promise
    }
    const q = makeQueue({ DOWNLOAD_FULL: h, SYNC_CATALOG: h })
    const ids = [50, 10, 30, 20, 40].map((p) => q.enqueue('DOWNLOAD_FULL', { assetId: addLocal(d, `a${p}.jpg`, 1), priority: p }))
    const c1 = q.enqueue('SYNC_CATALOG', { connectionId: null, payload: { n: 1 } })
    const c2 = q.enqueue('SYNC_CATALOG', { connectionId: null, payload: { n: 2 } })
    await q.tick()
    expect(started).toEqual([c1, ids[1], ids[3], ids[2]])
    gates.get(ids[1])!.resolve()
    await settle()
    expect(status(ids[1]).status).toBe('done')
    await q.tick()
    expect(started.at(-1)).toBe(ids[4])
    expect(started).not.toContain(c2)
    gates.get(c1)!.resolve()
    await settle()
    await q.tick()
    expect(started.at(-1)).toBe(c2)
  })

  it('does not start or burn retries while offline', async () => {
    let calls = 0
    const q = makeQueue({ DOWNLOAD_FULL: async () => { calls++ } })
    const id = q.enqueue('DOWNLOAD_FULL', { assetId: addLocal(d, 'x.jpg', 1) })
    online = false
    await q.tick()
    expect(calls).toBe(0)
    expect(status(id)).toMatchObject({ status: 'pending', retries: 0 })
    expect(events).toContainEqual({ type: 'online', online: false })
    online = true
    await q.tick()
    expect(calls).toBe(0)
    clock += 31_000
    await q.tick()
    await settle()
    expect(calls).toBe(1)
    expect(status(id).status).toBe('done')
  })

  it('pauses on offline, quota and reauth errors without using a retry', async () => {
    const codes = ['E_OFFLINE', 'E_QUOTA_EXCEEDED', 'E_REAUTH_REQUIRED'] as const
    for (const code of codes) {
      const q = makeQueue({ VERIFY: async () => { throw new CloudError(code, code) } })
      const id = q.enqueue('VERIFY', { assetId: addLocal(d, `${code}.jpg`, 1) })
      await q.tick()
      await settle()
      expect(status(id)).toMatchObject({ status: 'pending', retries: 0, last_error_code: code })
      expect(status(id).next_attempt_at).toBeGreaterThan(clock)
    }
  })

  it('backs off on other errors, fails at max_retries, and Retry starts over', async () => {
    let fail = true
    const q = makeQueue({ DOWNLOAD_FULL: async () => { if (fail) throw new CloudError('E_CHECKSUM_MISMATCH', 'bad bytes') } })
    const id = q.enqueue('DOWNLOAD_FULL', { assetId: addLocal(d, 'y.jpg', 1), maxRetries: 3 })
    for (let i = 1; i <= 3; i++) {
      await q.tick()
      await settle()
      const s = status(id)
      expect(s.retries).toBe(i)
      expect(s.status).toBe(i < 3 ? 'pending' : 'failed')
      clock = s.next_attempt_at + 1
    }
    expect(q.list()).toContainEqual(expect.objectContaining({ id, status: 'failed', lastErrorCode: 'E_CHECKSUM_MISMATCH', assetName: 'y.jpg' }))
    fail = false
    q.retry(id)
    await q.tick()
    await settle()
    expect(status(id)).toMatchObject({ status: 'done' })
  })

  it('recovers in-flight work and deletes partial downloads after a crash', async () => {
    const root = mkdtempSync(join(dir, 'root-'))
    const sub = join(root, 'cloud', 'ab', 'abc')
    mkdirSync(sub, { recursive: true })
    writeFileSync(join(sub, 'IMG_1.MOV.part'), 'x')
    writeFileSync(join(sub, 'IMG_2.HEIC'), 'y')
    const q = makeQueue({}, root)
    const id = q.enqueue('DOWNLOAD_FULL', { assetId: addLocal(d, 'z.jpg', 1) })
    d.prepare("UPDATE cloud_operations SET status = 'in_flight' WHERE id = ?").run(id)
    expect(await q.recover()).toBe(1)
    expect(status(id).status).toBe('pending')
    expect(existsSync(join(sub, 'IMG_1.MOV.part'))).toBe(false)
    expect(existsSync(join(sub, 'IMG_2.HEIC'))).toBe(true)
  })

  it('de-duplicates waiting work and cancels a running transfer', async () => {
    let aborted = false
    const q = makeQueue({
      DOWNLOAD_FULL: (_op, ctx) => new Promise((_res, rej) => ctx.signal.addEventListener('abort', () => { aborted = true; rej(new CloudError('E_INTERRUPTED', 'stop')) }))
    })
    const asset = addLocal(d, 'w.jpg', 1)
    const a = q.enqueue('DOWNLOAD_FULL', { assetId: asset, priority: 50 })
    expect(q.enqueue('DOWNLOAD_FULL', { assetId: asset, priority: 10 })).toBe(a)
    expect(row(d, 'SELECT priority FROM cloud_operations WHERE id = ?', a).priority).toBe(10)
    await q.tick()
    q.cancel(a)
    await settle()
    expect(aborted).toBe(true)
    expect(status(a).status).toBe('cancelled')
    expect(rows(d, 'SELECT id FROM cloud_operations')).toHaveLength(1)
  })
})
