import { describe, expect, it } from 'vitest'
import { MockCloudProvider } from '../src/main/cloud/mockProvider'
import { QuotaGovernor } from '../src/main/cloud/quota'

describe('MockCloudProvider', () => {
  it('lists a tree with relative paths and md5s, routing every call through the governor', async () => {
    let used = 0
    const g = new QuotaGovernor({ ceiling: () => 3000, load: () => ({ used: 0, day: '' }), save: (u) => { used = u } })
    const p = new MockCloudProvider(1, undefined, g)
    const root = p.mkdirp('Photos')
    p.addFile('Photos/2024/IMG_0001.HEIC', 'heic-bytes')
    p.addFile('Photos/2024/IMG_0001.MOV', 'mov-bytes')
    p.addFile('Other/IMG_9.JPG', 'x')
    const files = []
    for await (const page of p.listTree(root)) files.push(...page)
    expect(files.map((f) => f.relativePath).sort()).toEqual(['2024/IMG_0001.HEIC', '2024/IMG_0001.MOV'])
    expect(files.every((f) => /^[0-9a-f]{32}$/.test(f.md5 ?? ''))).toBe(true)
    g.flush()
    expect(used).toBe(p.calls.length)
  })

  it('serves byte ranges and can be told to ignore them', async () => {
    const p = new MockCloudProvider()
    const id = p.addFile('v.mov', '0123456789')
    const r = await p.streamRange(id, 2, 5)
    expect(r.status).toBe(206)
    expect(Buffer.from(await new Response(r.stream).arrayBuffer()).toString()).toBe('2345')
    p.faults.ignoreRange = true
    const full = await p.streamRange(id, 2, 5)
    expect(full.status).toBe(200)
    expect(full.totalSize).toBe(10)
  })

  it('reports incremental changes since a cursor', async () => {
    const p = new MockCloudProvider()
    const a = p.addFile('a.jpg', 'a')
    const cursor = await p.getStartPageToken()
    p.addFile('b.jpg', 'b')
    p.trash(a)
    const d = await p.listChanges(cursor)
    expect(d.changed.map((f) => f.name)).toEqual(['b.jpg'])
    expect(d.removedFileIds).toEqual([a])
  })
})
