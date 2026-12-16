import { describe, expect, it } from 'vitest'
import { DRIVE_PER_PROJECT_PER_MINUTE, DRIVE_PER_USER_PER_MINUTE, QuotaGovernor, driveQuotaUnits } from '../src/main/cloud/quota'

function harness(perMinute = DRIVE_PER_USER_PER_MINUTE, start = new Date(2026, 11, 7, 12).getTime()) {
  let t = start
  const warnings: unknown[] = []
  const g = new QuotaGovernor({
    perMinute,
    now: () => t,
    sleep: async (ms) => { t += ms },
    onChange: (s) => warnings.push(s)
  })
  return { g, warnings, now: () => t }
}

describe('driveQuotaUnits', () => {
  it('matches the published per-method costs', () => {
    expect(driveQuotaUnits('https://www.googleapis.com/drive/v3/files', 'GET')).toBe(100)
    expect(driveQuotaUnits('https://www.googleapis.com/drive/v3/changes', 'GET')).toBe(100)
    expect(driveQuotaUnits('https://www.googleapis.com/drive/v3/files/abc', 'GET')).toBe(5)
    expect(driveQuotaUnits('https://www.googleapis.com/drive/v3/files/abc', 'GET', { alt: 'media' })).toBe(200)
    expect(driveQuotaUnits('https://www.googleapis.com/drive/v3/files/abc', 'PATCH')).toBe(50)
    expect(driveQuotaUnits('https://www.googleapis.com/drive/v3/about', 'GET')).toBe(5)
    expect(driveQuotaUnits('https://www.googleapis.com/drive/v3/changes/startPageToken', 'GET')).toBe(5)
  })
})

describe('QuotaGovernor', () => {
  it('uses the published per-minute ceilings', () => {
    const h = harness()
    const s = h.g.state()
    expect(s.perMinute).toBe(325_000)
    expect(s.perMinuteProject).toBe(DRIVE_PER_PROJECT_PER_MINUTE)
    expect(s.perMinuteProject).toBe(1_000_000)
  })

  it('lets foreground use the last 20% and makes background work wait for the next minute', async () => {
    const full = harness(100)
    await full.g.acquire(80)
    expect(full.g.state().conserveMode).toBe(true)
    expect(full.warnings).toHaveLength(1)
    const t0 = full.now()
    await full.g.acquire(20, true)
    expect(full.now()).toBe(t0)
    expect(full.g.state().blocked).toBe(true)

    const next = harness(100)
    const start = next.now()
    await next.g.acquire(80)
    await next.g.acquire(5)
    expect(next.now() - start).toBeGreaterThanOrEqual(60_000)
    expect(next.g.state().usedMinute).toBe(5)
    expect(next.g.state().blocked).toBe(false)
  })

  it('paces thumbnail links without spending Drive units', async () => {
    const h = harness(5)
    const t0 = h.now()
    for (let i = 0; i < 101; i++) await h.g.pace()
    expect(h.now() - t0).toBe(100)
    expect(h.g.state().usedMinute).toBe(0)
    await h.g.acquire(5)
    expect(h.g.state().conserveMode).toBe(true)
    await h.g.pace()
  })
})
