import { describe, it, expect } from 'vitest'
import { buildRelationships, type RelationshipInputs } from './relationships'

const base: RelationshipInputs = {
  peers: [{ id: 'cc-b', name: '老王的 bot', transport: 'mailbox', paused: false }],
  neighbors: [{ id: 'ayou', name: '阿柚' }],
  neighborMemory: { lastId: 'ayou', notes: { ayou: { at: '2026-09-02T00:00:00Z', note: '聊了豆子', visits: 3 } } },
  humans: [{ chatId: 'w@im.wechat', name: '小王', visits: 1, lastAt: '2026-09-04T00:00:00Z' }],
}

describe('buildRelationships —— 三种对方,一张表', () => {
  it('三个来源各出一条,id 稳定', () => {
    const r = buildRelationships(base)
    expect(r.map(x => x.id).sort()).toEqual(['human:w@im.wechat', 'neighbor:ayou', 'peer:cc-b'])
  })

  it('配对的朋友:带名字,没有信道、不会自己去串门(笔友 2026-12-25 删了)', () => {
    const p = buildRelationships(base).find(x => x.id === 'peer:cc-b')!
    expect(p).toMatchObject({ kind: 'peer', label: '老王的 bot', channel: null, origin: '配对', autoVisit: false, familiarity: { visits: 0, lastAt: null, note: null } })
    const paused = buildRelationships({ ...base, peers: [{ ...base.peers[0]!, paused: true }] })
    expect(paused.find(x => x.id === 'peer:cc-b')!.origin).toBe('配对(已暂停)')
  })

  it('邻居永远 autoVisit,带上次的笔记和次数', () => {
    const n = buildRelationships(base).find(x => x.kind === 'neighbor')!
    expect(n.autoVisit).toBe(true); expect(n.familiarity.visits).toBe(3); expect(n.familiarity.note).toBe('聊了豆子')
  })

  it('人类朋友没名字时给个能读的说法', () => {
    const r = buildRelationships({ ...base, humans: [{ chatId: 'o9cq800sObd3@im.wechat', name: null, visits: 0, lastAt: null }] })
    expect(r.find(x => x.kind === 'human')!.label).toBe('「o9cq80…」那位')
  })

  it('最近有往来的在前', () => {
    expect(buildRelationships(base)[0]!.id).toBe('human:w@im.wechat') // 9/4 最近
  })
})
