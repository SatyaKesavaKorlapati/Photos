import type { QuotaState } from '../../shared/cloudContract'

export interface QuotaOptions {
  /** Override the per-user per-minute ceiling. Tests use a small value. */
  perMinute?: number
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  onChange?: (s: QuotaState) => void
}

/**
 * Drive API quotas, from Google's quotas guide (updated 2026-12-04).
 * https://developers.google.com/workspace/drive/api/guides/quotas
 *
 * The API counts quota units per minute, not requests per day. Staying inside the per-minute
 * limits means there is no daily or hourly request cap. The 1 TiB daily egress figure is published
 * and is not enforced yet.
 */
export const DRIVE_PER_USER_PER_MINUTE = 325_000
export const DRIVE_PER_PROJECT_PER_MINUTE = 1_000_000
export const DRIVE_DAILY_EGRESS_BYTES = 1024 ** 4
export const DRIVE_UPLOAD_PER_DAY_BYTES = 750 * 1024 ** 3
export const DRIVE_MAX_UPLOAD_BYTES = 5 * 1024 ** 4

const MINUTE = 60_000

/** Quota units for one Drive HTTP call. Lists cost 100, downloads 200, writes 50, reads 5. */
export function driveQuotaUnits(url: string, method = 'GET', query?: Record<string, string>): number {
  const verb = method.toUpperCase()
  let path = url
  try {
    path = new URL(url).pathname
  } catch { /* relative or already a path */ }
  if (query?.alt === 'media' || path.endsWith('/download') || path.endsWith('/export')) return 200
  if (verb !== 'GET' && verb !== 'HEAD') return 50
  if (path.endsWith('/startPageToken')) return 5
  if (/\/files\/?$/.test(path) || /\/changes\/?$/.test(path)) return 100
  return 5
}

/**
 * Holds Drive calls to Google's per-minute per-user quota. Background work leaves the top 20% free
 * so opening a photo still gets through. Thumbnail links are not Drive API calls and only use `pace()`.
 */
export class QuotaGovernor {
  private readonly perMinute: number
  private readonly now: () => number
  private readonly sleep: (ms: number) => Promise<void>
  private readonly events: { t: number; cost: number }[] = []
  private tokens: number
  private last: number
  private lastBand = 0
  private readonly capacity = 100
  private readonly refill = 10

  constructor(private readonly opts: QuotaOptions = {}) {
    this.perMinute = Math.max(1, opts.perMinute ?? DRIVE_PER_USER_PER_MINUTE)
    this.now = opts.now ?? Date.now
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)))
    this.tokens = this.capacity
    this.last = this.now()
  }

  private usedInWindow(): number {
    const cutoff = this.now() - MINUTE
    while (this.events.length && this.events[0].t <= cutoff) this.events.shift()
    return this.events.reduce((s, e) => s + e.cost, 0)
  }

  state(): QuotaState {
    const usedMinute = this.usedInWindow()
    return {
      usedMinute,
      perMinute: this.perMinute,
      perMinuteProject: DRIVE_PER_PROJECT_PER_MINUTE,
      conserveMode: usedMinute >= this.perMinute * 0.8,
      blocked: usedMinute >= this.perMinute
    }
  }

  private note(cost: number): void {
    this.events.push({ t: this.now(), cost })
    const s = this.state()
    const band = s.blocked ? 2 : s.conserveMode ? 1 : 0
    if (band !== this.lastBand) {
      this.lastBand = band
      this.opts.onChange?.(s)
    }
  }

  /** Burst limit for pre-signed thumbnail links, which Google does not count as Drive API quota. */
  async pace(): Promise<void> {
    for (;;) {
      const t = this.now()
      const add = ((t - this.last) / 1000) * this.refill
      if (add > 0) {
        this.tokens = Math.min(this.capacity, this.tokens + add)
        this.last = t
      }
      if (this.tokens >= 1) {
        this.tokens -= 1
        return
      }
      await this.sleep(Math.ceil(((1 - this.tokens) / this.refill) * 1000))
    }
  }

  /**
   * Waits until this account's rolling minute can afford `cost` units.
   * Background work waits at 80% so the rest stays available for something you just opened.
   */
  async acquire(cost = 5, foreground = false): Promise<void> {
    const room = foreground ? this.perMinute : Math.floor(this.perMinute * 0.8)
    const need = Math.min(cost, room)
    for (;;) {
      if (this.usedInWindow() + need <= room) {
        this.note(need)
        return
      }
      const wait = this.events.length ? this.events[0].t + MINUTE - this.now() + 1 : 250
      await this.sleep(Math.max(1, wait))
    }
  }
}
