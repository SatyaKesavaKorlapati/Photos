const FORMAT_LABEL: Record<string, string> = {
  heic: 'HEIF', heif: 'HEIF', jpg: 'JPEG', jpeg: 'JPEG', png: 'PNG', dng: 'RAW', webp: 'WebP',
  gif: 'GIF', avif: 'AVIF', tif: 'TIFF', tiff: 'TIFF', bmp: 'BMP', mov: 'MOV', mp4: 'MP4', m4v: 'M4V'
}

export function formatLabel(name: string): string {
  const ext = name.split('.').pop()?.toLowerCase() ?? ''
  return FORMAT_LABEL[ext] ?? (ext ? ext.toUpperCase() : '')
}

function resolutionLabel(w = 0, h = 0): string | undefined {
  const long = Math.max(w, h)
  const short = Math.min(w, h)
  if (long >= 3800 || short >= 2100) return '4K'
  if (short >= 1400) return '1440p'
  if (short >= 1000) return '1080p'
  if (short >= 700) return '720p'
  if (short > 0) return `${short}p`
  return undefined
}

/** Format, size, and effect labels we can show without opening the file. */
export function derivedQuality(o: {
  name: string
  kind: 'photo' | 'video'
  width?: number | null
  height?: number | null
  subtypes?: string[] | string
}): string[] {
  const subs = Array.isArray(o.subtypes) ? o.subtypes : (o.subtypes ?? '').split(',').filter(Boolean)
  const format = formatLabel(o.name)
  const w = o.width || 0
  const h = o.height || 0
  const tags: string[] = []
  if (o.kind === 'video') {
    const res = resolutionLabel(w, h)
    if (res) tags.push(res)
    if (format) tags.push(format)
    if (subs.includes('hdr')) tags.push('HDR')
    if (subs.includes('cinematic')) tags.push('Cinematic')
    if (subs.includes('slomo')) tags.push('Slo-mo')
    if (subs.includes('spatial')) tags.push('Spatial')
    return tags
  }
  if (format) tags.push(format)
  if (w && h) {
    const mp = Math.round((w * h) / 1e6)
    if (mp) tags.push(`${mp} MP`)
    else if (w * h >= 100000) tags.push('1 MP')
  }
  if (subs.includes('hdr')) tags.push('HDR')
  if (subs.includes('live')) tags.push('Live')
  if (subs.includes('portrait')) tags.push('Portrait')
  if (subs.includes('raw') && format !== 'RAW') tags.push('RAW')
  return tags
}

/** Stored labels when metadata has been read, otherwise the labels we can already see. */
export function visibleQuality(o: {
  quality?: string[] | null
  name: string
  kind: 'photo' | 'video'
  width?: number | null
  height?: number | null
  subtypes?: string[] | string
}): string[] {
  const stored = (o.quality ?? []).map((s) => s.trim()).filter(Boolean)
  return stored.length ? stored : derivedQuality(o)
}
