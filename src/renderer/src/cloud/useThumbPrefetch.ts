import { useEffect, useRef } from 'react'
import { cloud, useCloud } from './client'
import type { GridAsset } from '../types'

const MARGIN_PX = 1200
const requested = new Set<number>()

/**
 * Warms cloud thumbnails for the rows within 1200 px of the viewport, so tiles are ready before they scroll in.
 * Only cloud-only items are sent; conserve mode is enforced in the main process.
 */
export function useThumbPrefetch(items: GridAsset[], firstRow: number, lastRow: number, cols: number, rowHeight: number): void {
  const enabled = useCloud((s) => s.connections.length > 0)
  const timer = useRef(0)
  useEffect(() => {
    if (!enabled || !rowHeight || lastRow < 0) return
    window.clearTimeout(timer.current)
    timer.current = window.setTimeout(() => {
      const extra = Math.ceil(MARGIN_PX / rowHeight)
      const from = Math.max(0, (firstRow - extra) * cols)
      const to = Math.min(items.length, (lastRow + extra + 1) * cols)
      const ids: number[] = []
      for (let i = from; i < to && ids.length < 60; i++) {
        const a = items[i]
        if (a.cs === 'cloud' && !requested.has(a.id)) ids.push(a.id)
      }
      if (!ids.length) return
      ids.forEach((id) => requested.add(id))
      cloud.prefetchThumbs(ids).catch(() => ids.forEach((id) => requested.delete(id)))
    }, 120)
    return () => window.clearTimeout(timer.current)
  }, [enabled, items, firstRow, lastRow, cols, rowHeight])
}
