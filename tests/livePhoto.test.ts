import { describe, expect, it } from 'vitest'
import { pairRemote } from '../src/main/util/livePhoto'
import type { RemoteFile } from '../src/main/cloud/provider'

let n = 0
const f = (relativePath: string, size = 10): RemoteFile => ({
  fileId: `id${++n}`, name: relativePath.split('/').pop()!, relativePath, parentId: 'p', size, md5: 'x'.repeat(32),
  mimeType: '', modifiedTime: 0, createdTime: 0, thumbnailLink: null, trashed: false
})

describe('pairRemote', () => {
  it('pairs HEIC + MOV + AAE into one live photo and IMG_E edits onto the original', () => {
    const groups = pairRemote([
      f('2024/IMG_1234.HEIC'), f('2024/img_1234.mov'), f('2024/IMG_1234.AAE'),
      f('2024/IMG_5678.HEIC'), f('2024/IMG_E5678.HEIC'),
      f('2024/IMG_9000.MOV'),
      f('2023/IMG_1234.HEIC'),
      f('2024/notes.txt'), f('.photosapp/thumbs/ab.jpg'), f('.photos-hidden/2024/IMG_1111.HEIC')
    ])
    const byName = Object.fromEntries(groups.map((g) => [g.primary.relativePath, g]))
    expect(Object.keys(byName).sort()).toEqual(['2023/IMG_1234.HEIC', '2024/IMG_1234.HEIC', '2024/IMG_5678.HEIC', '2024/IMG_9000.MOV'])
    expect(byName['2024/IMG_1234.HEIC'].kind).toBe('photo')
    expect(byName['2024/IMG_1234.HEIC'].members.map((m) => m.role).sort()).toEqual(['live_video', 'primary', 'sidecar_aae'])
    expect(byName['2024/IMG_5678.HEIC'].members.map((m) => [m.file.name, m.role])).toEqual([['IMG_5678.HEIC', 'primary'], ['IMG_E5678.HEIC', 'edited']])
    expect(byName['2024/IMG_9000.MOV'].kind).toBe('video')
    expect(byName['2023/IMG_1234.HEIC'].members).toHaveLength(1)
  })

  it('accepts the four-letter Windows prefix variant', () => {
    const groups = pairRemote([f('a/TVVD0254.JPG'), f('a/TVVDE0254.JPG'), f('a/TVVD0254.MOV')])
    expect(groups).toHaveLength(1)
    expect(groups[0].members.map((m) => m.role).sort()).toEqual(['edited', 'live_video', 'primary'])
  })
})
