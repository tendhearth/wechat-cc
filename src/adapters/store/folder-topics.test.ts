import { describe, expect, it } from 'vitest'
import { openTestDb } from '../../lib/db'
import { makeFolderTopics, topicRoot, TOPIC_ROOT } from './folder-topics'

const link = (root: string, topicId: string, extra: Partial<{ title: string; private: boolean }> = {}) =>
  ({ root, topicId, title: extra.title ?? topicId, private: extra.private ?? false, how: 'auto' as const, at: 1 })

describe('folder-topics(v133):文件夹挂在哪个话题上', () => {
  it('挂、改名刷新、改挂、拒绝', () => {
    const f = makeFolderTopics(openTestDb())
    f.link(link('/w/ranu', 't1', { title: 'ranu' }))
    expect(f.list()).toEqual([link('/w/ranu', 't1', { title: 'ranu' })])
    f.retitle('t1', 'lifelot', true)
    expect(f.list()[0]).toMatchObject({ title: 'lifelot', private: true })
    f.repoint('t1', 't2')
    expect(f.list()[0]!.topicId).toBe('t2')
    expect(f.refused('/w/ranu', 't2')).toBe(false)
    f.refuse('/w/ranu', 't2', 5)
    expect(f.refused('/w/ranu', 't2')).toBe(true)
    f.unlink('/w/ranu')
    expect(f.list()).toEqual([])
  })

  it('话题的虚拟根', () => {
    expect(topicRoot('thr_abc')).toBe(`${TOPIC_ROOT}thr_abc`)
    expect(TOPIC_ROOT).toBe('/.cc-topics/')
  })
})
