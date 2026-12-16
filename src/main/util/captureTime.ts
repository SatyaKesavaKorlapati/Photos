/** When a photo was actually taken, from Drive's EXIF field, the file name, or a year-month folder. */

const MONTH = /^(20\d{2})(0[1-9]|1[0-2])(?:_([a-z0-9]))?$/i

export function driveTime(s: string | undefined | null): number | null {
  if (!s) return null
  const m = s.match(/^(\d{4})[:-](\d{2})[:-](\d{2})(?:[ T](\d{2}):(\d{2}):(\d{2}))?/)
  if (m) {
    const y = +m[1]
    const mo = +m[2]
    const d = +m[3]
    if (y < 1971 || y > 2100 || mo < 1 || mo > 12 || d < 1 || d > 31) return null
    return new Date(y, mo - 1, d, m[4] ? +m[4] : 12, m[5] ? +m[5] : 0, m[6] ? +m[6] : 0).getTime()
  }
  const iso = Date.parse(s)
  return Number.isNaN(iso) || iso < Date.UTC(1971, 0, 1) ? null : iso
}

/** Dates written into a file name, such as IMG_20240315 or Screenshot 2024-03-15. */
export function nameDate(name: string): number | null {
  const m = name.match(/(20\d{2})[-_. ]?([01]\d)[-_. ]?([0-3]\d)(?:[-_. ]?([0-2]\d)([0-5]\d)([0-5]\d))?/)
  if (!m) return null
  const y = +m[1]
  const mo = +m[2]
  const d = +m[3]
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null
  return new Date(y, mo - 1, d, m[4] ? +m[4] : 12, m[5] ? +m[5] : 0, m[6] ? +m[6] : 0).getTime()
}

/** Mid-month instant for dump folders named 202612 or 202612_a. */
export function folderMonthDate(dir: string): number | null {
  const base = dir.split('/').filter(Boolean).pop() ?? ''
  const m = base.match(MONTH)
  if (!m) return null
  return new Date(+m[1], +m[2] - 1, 15, 12, 0, 0).getTime()
}

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']

/** Sidebar label for a Drive folder. Date dumps read as a month; real album names stay as they are. */
export function folderLabel(name: string, siblings: string[]): string {
  const m = name.match(MONTH)
  if (!m) return name
  const nice = `${MONTHS[+m[2] - 1]} ${m[1]}`
  const twins = siblings.filter((s) => s.startsWith(`${m[1]}${m[2]}`))
  return twins.length > 1 && m[3] ? `${nice} · ${m[3].toUpperCase()}` : nice
}

export function isDateFolder(name: string): boolean {
  return MONTH.test(name)
}

/**
 * Prefer the camera time. Upload time (Drive created/modified, almost the same instant) is only
 * used when nothing else is known — callers can still replace it once the file itself is read.
 */
export function bestCaptureTime(o: {
  imageTime?: string | null
  name: string
  dir: string
  modifiedTime?: number
  createdTime?: number
  now?: number
}): number {
  const shot = driveTime(o.imageTime) ?? nameDate(o.name)
  if (shot) return shot
  const created = o.createdTime || 0
  const modified = o.modifiedTime || 0
  const uploaded = created && modified && Math.abs(created - modified) < 2 * 60_000
  if (modified && !uploaded && modified < (o.now ?? Date.now()) - 2 * 86_400_000) return modified
  return folderMonthDate(o.dir) ?? (modified || created || o.now || Date.now())
}
