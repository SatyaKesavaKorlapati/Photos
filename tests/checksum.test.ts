import { afterAll, describe, expect, it } from 'vitest'
import { createHash, randomBytes } from 'node:crypto'
import { mkdtempSync, openSync, rmSync, writeFileSync, writeSync, closeSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { md5Buffer, md5File } from '../src/main/util/checksum'

const dir = mkdtempSync(join(tmpdir(), 'photos-md5-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

describe('md5File', () => {
  it('matches the known digest form Drive reports', async () => {
    const f = join(dir, 'abc.txt')
    writeFileSync(f, 'abc')
    expect(await md5File(f)).toBe('900150983cd24fb0d6963f7d28e17f72')
    expect(md5Buffer('abc')).toBe('900150983cd24fb0d6963f7d28e17f72')
  })

  it('streams large files without loading them into memory', async () => {
    const f = join(dir, 'big.bin')
    const chunk = randomBytes(8 << 20)
    const fd = openSync(f, 'w')
    const h = createHash('md5')
    for (let i = 0; i < 64; i++) {
      writeSync(fd, chunk)
      h.update(chunk)
    }
    closeSync(fd)
    const expected = h.digest('hex')
    global.gc?.()
    const before = process.memoryUsage().rss
    let peak = before
    const timer = setInterval(() => { peak = Math.max(peak, process.memoryUsage().rss) }, 5)
    const got = await md5File(f)
    clearInterval(timer)
    expect(got).toBe(expected)
    expect(peak - before).toBeLessThan(100 << 20)
  })
})
