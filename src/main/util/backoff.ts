/** `min(32s, 2^attempt * 500ms) * random(0.5, 1.5)` — exponential backoff with full jitter. */
export function backoffDelay(attempt: number, rand: () => number = Math.random): number {
  const base = Math.min(32_000, 2 ** Math.max(0, attempt) * 500)
  return Math.round(base * (0.5 + rand()))
}

const defaultSleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms)
    signal?.addEventListener('abort', () => {
      clearTimeout(t)
      reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
    }, { once: true })
  })

export interface BackoffOptions {
  maxAttempts?: number
  shouldRetry: (e: unknown, attempt: number) => boolean
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
  rand?: () => number
  signal?: AbortSignal
  onRetry?: (e: unknown, attempt: number, delay: number) => void
}

export async function withBackoff<T>(fn: (attempt: number) => Promise<T>, opts: BackoffOptions): Promise<T> {
  const max = opts.maxAttempts ?? 5
  const sleep = opts.sleep ?? defaultSleep
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn(attempt)
    } catch (e) {
      if (attempt + 1 >= max || !opts.shouldRetry(e, attempt)) throw e
      const delay = backoffDelay(attempt, opts.rand)
      opts.onRetry?.(e, attempt, delay)
      await sleep(delay, opts.signal)
    }
  }
}

export { defaultSleep as sleep }
