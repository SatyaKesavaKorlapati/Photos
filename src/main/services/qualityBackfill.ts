import { getDb, tx } from '../db'
import { derivedQuality, formatLabel } from '../../shared/qualityTags'

/**
 * Drive indexing marks a photo done without reading the file, so format tags were never stored.
 * Fill those labels from the name and the dimensions Drive already sent.
 * A copy that is now on this computer is queued for a full read, which can add HDR and the rest.
 */
export function backfillQuality(): number {
  const d = getDb()
  const rows = d.prepare(`SELECT id, name, kind, width, height, subtypes, original_path, local_present
    FROM assets WHERE deleted_at IS NULL AND (quality IS NULL OR quality = '' OR quality = '[]')`).all() as {
    id: number
    name: string
    kind: 'photo' | 'video'
    width: number | null
    height: number | null
    subtypes: string | null
    original_path: string
    local_present: number
  }[]
  if (!rows.length) return 0
  let n = 0
  tx(() => {
    const upd = d.prepare(`UPDATE assets SET quality = ?, tech = COALESCE(tech, ?),
      meta_done = CASE WHEN ? = 1 AND original_path NOT LIKE 'cloud:%' THEN 0 ELSE meta_done END
      WHERE id = ?`)
    for (const r of rows) {
      const tags = derivedQuality({ ...r, subtypes: r.subtypes ?? '' })
      if (!tags.length) continue
      const w = r.width || 0
      const h = r.height || 0
      const tech = {
        format: formatLabel(r.name) || tags[0],
        fileFormat: (r.name.split('.').pop() ?? '').toUpperCase(),
        megapixels: r.kind === 'photo' && w && h ? Math.round((w * h) / 1e6) : undefined
      }
      n += Number(upd.run(JSON.stringify(tags), JSON.stringify(tech), r.local_present, r.id).changes)
    }
  })
  return n
}
