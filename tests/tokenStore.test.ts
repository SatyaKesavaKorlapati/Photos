import { afterAll, describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TokenStore, type Encryptor } from '../src/main/cloud/tokenStore'

const dir = mkdtempSync(join(tmpdir(), 'photos-tok-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

const xor = (b: Buffer): Buffer => Buffer.from(b.map((x) => x ^ 0x5a))
const fake = (available = true): Encryptor => ({
  isEncryptionAvailable: () => available,
  encryptString: (s) => xor(Buffer.from(s, 'utf8')),
  decryptString: (b) => xor(b).toString('utf8')
})
const tokens = { access_token: 'ya29.secret-access', refresh_token: '1//secret-refresh', expiry_date: 1, scope: 'drive.readonly' }

describe('TokenStore', () => {
  it('round-trips without writing plaintext to disk', async () => {
    const s = new TokenStore(dir, fake())
    await s.save(7, tokens)
    const raw = readFileSync(join(dir, '7.bin'))
    expect(raw.includes('secret-refresh')).toBe(false)
    expect(await s.load(7)).toEqual(tokens)
    if (process.platform !== 'win32') expect(statSync(join(dir, '7.bin')).mode & 0o777).toBe(0o600)
    await s.move(7, 8)
    expect(await s.load(7)).toBeNull()
    expect(await s.load(8)).toEqual(tokens)
    await s.remove(8)
    expect(await s.load(8)).toBeNull()
  })

  it('refuses to save when secure storage is unavailable', async () => {
    const s = new TokenStore(dir, fake(false))
    await expect(s.save('pending-x', tokens)).rejects.toMatchObject({ code: 'E_SECURE_STORAGE_UNAVAILABLE' })
  })

  it('rejects keys that could escape the directory', async () => {
    const s = new TokenStore(dir, fake())
    await expect(s.save('../evil', tokens)).rejects.toThrow('invalid token key')
  })
})
