import { CloudError } from './errors'
import type { QuotaState } from '../../shared/cloudContract'

export interface QuotaStore {
  ceiling(): number
  load(): { used: number; day: string }
  save(used: number, day: string): void
}

export interface QuotaOptions {
  capacity?: number
  refillPerSecond?: number
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  onChange?: (s: QuotaState) => void
}

export const localDay = (t: number): string => {
  const d = new Date(t)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

/**
 * Every Drive HTTP call goes through `acquire()`. A token bucket keeps bursts under the per-minute limit; a
 * daily counter switches to conserve mode at 80% of the ceiling and admits only foreground requests at 100%.
 */
export class QuotaGovernor {
  private tokens: number
  private last: number
  private used: number
  private day: string
  private readonly capacity: number
  private readonly refill: number
  private readonly now: () => number
  private readonly sleep: (ms: number) => Promise<void>
  private flushTimer: NodeJS.Timeout | null = null
  private lastBand = 0

  constructor(private readonly store: QuotaStore, private readonly opts: QuotaOptions = {}) {
    this.capacity = opts.capacity ?? 100
    this.refill = opts.refillPerSecond ?? 10
    this.now = opts.now ?? Date.now
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)))
    this.tokens = this.capacity
    this.last = this.now()
    const saved = store.load()
    this.day = saved.day
    this.used = saved.used
    this.rollDay()
  }

  private rollDay(): void {
    const today = localDay(this.now())
    if (today !== this.day) {
      this.day = today
      this.used = 0
      this.lastBand = 0
      this.store.save(0, today)
    }
  }

  private refillTokens(): void {
    const t = this.now()
    const add = ((t - this.last) / 1000) * this.refill
    if (add > 0) {
      this.tokens = Math.min(this.capacity, this.tokens + add)
      this.last = t
    }
  }

  get ceiling(): number {
    return Math.max(1, this.store.ceiling())
  }

  state(): QuotaState {
    this.rollDay()
    const ceiling = this.ceiling
    return { usedToday: this.used, ceiling, conserveMode: this.used >= ceiling * 0.8, blocked: this.used >= ceiling }
  }

  private async take(cost: number): Promise<void> {
    for (;;) {
      this.refillTokens()
      if (this.tokens >= cost) {
        this.tokens -= cost
        return
      }
      await this.sleep(Math.ceil(((cost - this.tokens) / this.refill) * 1000))
    }
  }

  /** Burst limit only: for pre-signed links (thumbnails), which Google does not count against the daily API quota. */
  pace(): Promise<void> {
    return this.take(1)
  }

  /** Waits for `cost` tokens. Background work is refused once the daily ceiling is reached. */
  async acquire(cost = 1, foreground = false): Promise<void> {
    this.rollDay()
    if (!foreground && this.used + cost > this.ceiling) {
      throw new CloudError('E_QUOTA_EXCEEDED', 'Daily Drive request budget reached; only actions you start will run until midnight.')
    }
    await this.take(cost)
    this.used += cost
    this.scheduleFlush()
    const s = this.state()
    const band = s.blocked ? 2 : s.conserveMode ? 1 : 0
    if (band !== this.lastBand) {
      this.lastBand = band
      this.opts.onChange?.(s)
    }
  }

  private scheduleFlush(): void {
    if (this.flushTimer) return
    this.flushTimer = setTimeout(() => this.flush(), 2000)
    this.flushTimer.unref?.()
  }

  flush(): void {
    if (this.flushTimer) clearTimeout(this.flushTimer)
    this.flushTimer = null
    this.store.save(this.used, this.day)
  }
}
