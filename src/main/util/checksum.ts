import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'

/** Streaming MD5 in lowercase hex, the same form as Drive's `md5Checksum`. Memory use stays flat for any file size. */
export function md5File(path: string, signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    const h = createHash('md5')
    const s = createReadStream(path, { highWaterMark: 1 << 20, signal })
    s.on('data', (chunk) => h.update(chunk))
    s.on('end', () => resolve(h.digest('hex')))
    s.on('error', reject)
  })
}

export const md5Buffer = (b: Buffer | string): string => createHash('md5').update(b).digest('hex')
