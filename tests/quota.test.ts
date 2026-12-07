import { describe, expect, it } from 'vitest'
import { QuotaGovernor, localDay, type QuotaStore } from '../src/main/cloud/quota'
import { CloudError } from '../src/main/cloud/errors'

function harness(ceiling = 3000, start = new Date(2026, 11, 7, 12).getTime()) {
  let t = start
  const saved = { used: 0, day: '' }
  const store: QuotaStore = { ceiling: () => ceiling, load: () => ({ ...saved }), save: (used, day) => Object.assign(saved, { used, day }) }
  const warnings: unknown[] = []
  const g = new QuotaGovernor(store, {
    now: () => t,
    sleep: async (ms) => { t += ms },
    onChange: (s) => warnings.push(s)
  })
  return { g, saved, warnings, advance: (ms: number) => { t += ms }, now: () => t }
}

describe('QuotaGovernor', () => {
  it('enforces the 100-token bucket refilling at 10/s', async () => {
    const h = harness()
    const t0 = h.now()
    for (let i = 0; i < 100; i++) await h.g.acquire()
    expect(h.now()).toBe(t0)
    await h.g.acquire()
    expect(h.now() - t0).toBe(100)
    for (let i = 0; i < 10; i++) await h.g.acquire()
    expect(h.now() - t0).toBe(1100)
  })

  it('enters conserve mode at 80% and blocks background work at the ceiling', async () => {
    const h = harness(10)
    for (let i = 0; i < 8; i++) await h.g.acquire()
    expect(h.g.state().conserveMode).toBe(true)
    expect(h.warnings).toHaveLength(1)
    await h.g.acquire()
    await h.g.acquire()
    expect(h.g.state().blocked).toBe(true)
    await expect(h.g.acquire()).rejects.toBeInstanceOf(CloudError)
    await expect(h.g.acquire()).rejects.toMatchObject({ code: 'E_QUOTA_EXCEEDED' })
    await h.g.acquire(1, true)
    expect(h.g.state().usedToday).toBe(11)
  })

  it('resets at local midnight and persists the counter', async () => {
    const h = harness(5)
    for (let i = 0; i < 5; i++) await h.g.acquire()
    h.g.flush()
    expect(h.saved).toEqual({ used: 5, day: localDay(h.now()) })
    h.advance(24 * 3600_000)
    expect(h.g.state().usedToday).toBe(0)
    await h.g.acquire()
    expect(h.g.state().blocked).toBe(false)
  })

  it('paces thumbnail links by the burst limit without spending the daily budget', async () => {
    const h = harness(5)
    const t0 = h.now()
    for (let i = 0; i < 101; i++) await h.g.pace()
    expect(h.now() - t0).toBe(100)
    expect(h.g.state().usedToday).toBe(0)
    for (let i = 0; i < 5; i++) await h.g.acquire()
    expect(h.g.state().blocked).toBe(true)
    await h.g.pace()
  })
})
