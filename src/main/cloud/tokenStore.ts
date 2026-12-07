import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { CloudError } from './errors'

export interface OAuthTokens {
  access_token: string
  refresh_token: string
  expiry_date: number
  scope: string
}

/** Electron's `safeStorage`, injected so the store can be tested outside Electron. */
export interface Encryptor {
  isEncryptionAvailable(): boolean
  encryptString(plain: string): Buffer
  decryptString(cipher: Buffer): string
}

/** OAuth tokens are encrypted with the OS keychain (DPAPI / Keychain / libsecret) before they touch disk. */
export class TokenStore {
  constructor(private readonly dir: string, private readonly enc: Encryptor) {}

  private file(key: string | number): string {
    if (!/^[\w-]+$/.test(String(key))) throw new Error('invalid token key')
    return join(this.dir, `${key}.bin`)
  }

  assertAvailable(): void {
    if (!this.enc.isEncryptionAvailable()) {
      throw new CloudError('E_SECURE_STORAGE_UNAVAILABLE', 'Secure storage is not available, so the account cannot be saved.')
    }
  }

  async save(key: string | number, tokens: OAuthTokens): Promise<void> {
    this.assertAvailable()
    await mkdir(this.dir, { recursive: true })
    const path = this.file(key)
    await writeFile(path, this.enc.encryptString(JSON.stringify(tokens)), { mode: 0o600 })
    await chmod(path, 0o600).catch(() => undefined)
  }

  async load(key: string | number): Promise<OAuthTokens | null> {
    let buf: Buffer
    try {
      buf = await readFile(this.file(key))
    } catch {
      return null
    }
    this.assertAvailable()
    try {
      return JSON.parse(this.enc.decryptString(buf)) as OAuthTokens
    } catch {
      return null
    }
  }

  async move(from: string | number, to: string | number): Promise<void> {
    const t = await this.load(from)
    if (!t) return
    await this.save(to, t)
    await this.remove(from)
  }

  async remove(key: string | number): Promise<void> {
    await rm(this.file(key), { force: true })
  }
}
