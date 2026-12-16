import { describe, expect, it } from 'vitest'
import { derivedQuality, visibleQuality } from '../src/shared/qualityTags'

describe('quality tags', () => {
  it('labels a cloud HEIC from its name and pixel size', () => {
    expect(derivedQuality({ name: 'IMG_9729.HEIC', kind: 'photo', width: 4032, height: 3024 })).toEqual(['HEIF', '12 MP'])
  })

  it('keeps a full metadata read instead of replacing it', () => {
    expect(visibleQuality({
      quality: ['HEIF', '12 MP', 'HDR'],
      name: 'IMG_1.HEIC',
      kind: 'photo',
      width: 4032,
      height: 3024
    })).toEqual(['HEIF', '12 MP', 'HDR'])
  })

  it('still names a cloud photo that has no dimensions yet', () => {
    expect(visibleQuality({ quality: [], name: 'clip.MOV', kind: 'video', subtypes: 'hdr' })).toEqual(['MOV', 'HDR'])
  })
})
