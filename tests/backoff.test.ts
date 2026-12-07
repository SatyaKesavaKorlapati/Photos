import { describe, expect, it } from 'vitest'
import { backoffDelay, withBackoff } from '../src/main/util/backoff'

describe('backoff', () => {
  it('stays within the jitter bounds and caps the base at 32 s', () => {
    for (let attempt = 0; attempt < 12; attempt++) {
      const base = Math.min(32_000, 2 ** attempt * 500)
      expect(backoffDelay(attempt, () => 0)).toBe(Math.round(base * 0.5))
      expect(backoffDelay(attempt, () => 0.999999)).toBeLessThanOrEqual(Math.round(base * 1.5))
    }
    expect(backoffDelay(20, () => 0.5)).toBe(32_000)
  })

  it('retries at most 5 times and only when told to', async () => {
    const slept: number[] = []
    let calls = 0
    await expect(
      withBackoff(async () => { calls++; throw new Error('x') }, { shouldRetry: () => true, sleep: async (ms) => { slept.push(ms) }, rand: () => 0.5 })
    ).rejects.toThrow('x')
    expect(calls).toBe(5)
    expect(slept).toEqual([500, 1000, 2000, 4000])

    calls = 0
    await expect(withBackoff(async () => { calls++; throw new Error('fatal') }, { shouldRetry: () => false, sleep: async () => undefined })).rejects.toThrow('fatal')
    expect(calls).toBe(1)

    const ok = await withBackoff(async (a) => { if (a < 2) throw new Error('flaky'); return 'done' }, { shouldRetry: () => true, sleep: async () => undefined })
    expect(ok).toBe('done')
  })
})
