import { describe, it, expect } from 'vitest'
import { parseOps, applyNightly, daysBetween, type NightlyOps } from './nightly-ops'
import { emptyDoc, type MemoryDoc } from './curated-doc'

function doc(): MemoryDoc {
  const d = emptyDoc()
  d.sections['关于你'] = [{ id: 'a001', text: '做 wechat-cc', seen: '2026-09-01' }]
  d.sections['偏好'] = [{ id: 'b001', text: '先打磨再上线', seen: '2026-09-01' }, { id: 'b002', text: '回复直接', seen: '2026-09-01' }]
  d.sections['承诺'] = [{ id: 'c001', text: '给 X 回话(期限 2026-09-10)', seen: '2026-09-05' }]
  d.sections['近况'] = [{ id: 'd001', text: '在赶发版', seen: '2026-09-05' }, { id: 'd002', text: '最近睡得晚', seen: '2026-09-24' }]
  return d
}
const none: NightlyOps = { add: [], update: [], confirm: [], remove: [] }
let n = 0
const opts = { today: '2026-09-25', newId: () => `e${String(n++).padStart(3, '0')}` }

describe('parseOps', () => {
  it('strips the m: label the model sometimes copies into ids (10-13: unknown_id:m:110648 failed four nights)', () => {
    expect(parseOps('{"add":[],"update":[{"id":"m:110648","text":"x","reversal":false}],"confirm":["m:cfc37c","404991"],"remove":[{"id":" M:aae2f4 ","reason":"r"}]}'))
      .toEqual({ add: [], update: [{ id: '110648', text: 'x', reversal: false }], confirm: ['cfc37c', '404991'], remove: [{ id: 'aae2f4', reason: 'r' }] })
  })
  it('accepts a fenced JSON object with all four keys', () => {
    expect(parseOps('```json\n{"add":[{"section":"承诺","text":"周五回话"}],"update":[],"confirm":["a001"],"remove":[]}\n```'))
      .toEqual({ add: [{ section: '承诺', text: '周五回话' }], update: [], confirm: ['a001'], remove: [] })
  })
  it('rejects missing keys, unknown sections and non-JSON', () => {
    expect(parseOps('{"add":[],"update":[],"confirm":[]}')).toBeNull()
    expect(parseOps('{"add":[{"section":"杂项","text":"x"}],"update":[],"confirm":[],"remove":[]}')).toBeNull()
    expect(parseOps('我觉得没什么要改的')).toBeNull()
  })
  it('finds the JSON even when the prose around it has braces', () => {
    expect(parseOps('我先想一下 {大概是这个意思} 然后给出结果:\n```json\n{"add":[],"update":[],"confirm":["a001"],"remove":[]}\n```'))
      .toEqual({ add: [], update: [], confirm: ['a001'], remove: [] })
    expect(parseOps('结果 {"add":[],"update":[],"confirm":[],"remove":[]} 以上')).toEqual({ add: [], update: [], confirm: [], remove: [] })
  })
})

describe('applyNightly', () => {
  it('splitting one crowded entry via update + adds is accepted and removes nothing', () => {
    const d = emptyDoc()
    d.sections['身边的人'] = [{ id: 'd77a', text: '猪大哥:女友;莫秀文:视觉;黄灵希:搭档', seen: '2026-09-26' }]
    const r = applyNightly(d, {
      add: [{ section: '身边的人', text: '莫秀文 —— 帮 app 把视觉关' }, { section: '身边的人', text: '黄灵希 —— 事务上的搭档' }],
      update: [{ id: 'd77a', text: '猪大哥 —— 女友,最亲', reversal: false }],
      confirm: [], remove: [],
    }, opts)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.doc.sections['身边的人'].map(e => e.text)).toEqual(['猪大哥 —— 女友,最亲', '莫秀文 —— 帮 app 把视觉关', '黄灵希 —— 事务上的搭档'])
    expect(r.applied.some(a => a.kind === 'remove')).toBe(false)
  })
  it('applies confirm/update/remove/add and records what happened', () => {
    const r = applyNightly(doc(), {
      add: [{ section: '承诺', text: '周五前给 Y 回话(期限 2026-09-26)' }],
      update: [{ id: 'b001', text: '先上线再优化', reversal: true }],
      confirm: ['a001'],
      remove: [{ id: 'b002', reason: '主人说不对' }],
    }, opts)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.doc.sections['偏好']).toEqual([{ id: 'b001', text: '先上线再优化', seen: '2026-09-25' }])
    expect(r.doc.sections['关于你'][0]!.seen).toBe('2026-09-25')
    expect(r.applied.map(a => a.kind)).toEqual(['update', 'remove', 'add', 'expire', 'expire'])
    expect(r.applied[0]).toMatchObject({ kind: 'update', before: '先打磨再上线', reversal: true, section: '偏好' })
  })
  it('expires commitments >7 days past due and 近况 unconfirmed >14 days', () => {
    const r = applyNightly(doc(), none, opts)
    expect(r.ok && r.applied).toEqual([
      { kind: 'expire', id: 'c001', section: '承诺', text: '给 X 回话(期限 2026-09-10)', reason: 'commitment_past_due' },
      { kind: 'expire', id: 'd001', section: '近况', text: '在赶发版', reason: 'recent_stale' },
    ])
  })
  it('rejects unknown ids, over-long text and mass removal without touching the input', () => {
    const d = doc()
    expect(applyNightly(d, { ...none, confirm: ['zzzz'] }, opts)).toEqual({ ok: false, reason: 'unknown_id:zzzz' })
    expect(applyNightly(d, { ...none, add: [{ section: '偏好', text: 'x'.repeat(201) }] }, opts)).toEqual({ ok: false, reason: 'bad_text' })
    expect(applyNightly(d, { ...none, remove: ['a001', 'b001', 'b002'].map(id => ({ id, reason: 'x' })) }, opts))
      .toEqual({ ok: false, reason: 'too_many_removals' })
    expect(d.sections['偏好'][0]!.text).toBe('先打磨再上线')
  })
  it('fades the oldest 近况 to fit the cap but keeps some 近况, then reports how far over it is', () => {
    const d = emptyDoc()
    d.sections['近况'] = Array.from({ length: 5 }, (_, i) => ({ id: `r00${i}`, text: String(i).repeat(200), seen: `2026-09-2${i}` }))
    for (let i = 0; i < 11; i++) d.sections['关于你'].push({ id: `f${String(i).padStart(3, '0')}`, text: 'z'.repeat(200), seen: '2026-09-24' })
    const r = applyNightly(d, none, opts)   // 11×200 + 5×200 = 3200 > 3000
    expect(r.ok && r.applied).toEqual([{ kind: 'expire', id: 'r000', section: '近况', text: '0'.repeat(200), reason: 'over_cap' }])
    // 再加 400 字:淡到只剩 600 字近况还是超 ⇒ 不再淡,报超了多少
    d.sections['关于你'].push({ id: 'f998', text: 'v'.repeat(200), seen: '2026-09-24' }, { id: 'f999', text: 'w'.repeat(200), seen: '2026-09-24' })
    expect(applyNightly(d, none, opts)).toEqual({ ok: false, reason: 'over_cap', chars: 3600 })
  })
  it('one bad op only loses that op', () => {
    const r = applyNightly(doc(), {
      add: [{ section: '偏好', text: 'x'.repeat(201) }, { section: '近况', text: '在搬家' }],
      update: [{ id: 'b001', text: 'a', reversal: false }, { id: 'b001', text: 'b', reversal: false }], confirm: ['a001', 'zzzz'], remove: [],
    }, opts)
    expect(r).toMatchObject({ ok: true, dropped: ['unknown_id:zzzz', 'duplicate_update:b001', 'bad_text'], left: [] })
    if (!r.ok) return
    expect(r.doc.sections['偏好'].map(e => e.text)).toEqual(['a', '回复直接'])
    expect(r.doc.sections['近况'].map(e => e.text)).toContain('在搬家')
  })
  it('fit: removals and shortening go first, new entries go in while there is room, nothing else is deleted', () => {
    const d = emptyDoc()
    for (let i = 0; i < 15; i++) d.sections['承诺'].push({ id: `c${String(i).padStart(3, '0')}`, text: String(i % 10).repeat(200), seen: '2026-09-24' })
    const ops: NightlyOps = {
      add: [{ section: '承诺', text: 'a'.repeat(150) }, { section: '近况', text: '在搬家' }, { section: '承诺', text: 'b'.repeat(150) }],
      update: [{ id: 'c001', text: '短', reversal: false }], confirm: [], remove: [],
    }
    expect(applyNightly(d, ops, opts)).toMatchObject({ ok: false, reason: 'over_cap' })
    const r = applyNightly(d, ops, { ...opts, fit: true })
    expect(r).toMatchObject({ ok: true, left: ['b'.repeat(150)] })
    if (!r.ok) return
    expect(r.doc.sections['承诺']).toHaveLength(16)
    expect(r.doc.sections['近况'].map(e => e.text)).toEqual(['在搬家'])
    expect(r.applied.filter(a => a.kind === 'remove' || a.kind === 'expire')).toEqual([])
    // 一个字都放不进去 ⇒ 还是失败(告警照响),不装作整理过
    d.sections['承诺'][0]!.text = 'x'.repeat(200)
    expect(applyNightly(d, { ...none, add: [{ section: '近况', text: '在搬家' }] }, { ...opts, fit: true })).toMatchObject({ ok: false, reason: 'over_cap' })
  })
  it('a merge whose new text is not written keeps the entry it would have removed; removals that stand on their own still happen', () => {
    const d = emptyDoc()
    for (const id of ['c001', 'c002', 'c003', 'c004', 'c005', 'c006', 'c007']) d.sections['承诺'].push({ id, text: id, seen: '2026-09-24' })
    const remove = [{ id: 'c002', reason: '并进 c001' }, { id: 'c003', reason: '已经办完' }]
    const kept = (r: ReturnType<typeof applyNightly>) => r.ok && r.doc.sections['承诺'].map(e => e.id)
    expect(kept(applyNightly(d, { ...none, update: [{ id: 'c001', text: 'x'.repeat(201), reversal: false }], remove }, opts))).toEqual(['c001', 'c002', 'c004', 'c005', 'c006', 'c007'])
    expect(kept(applyNightly(d, { ...none, update: [{ id: 'c001', text: '合好的', reversal: false }], remove }, opts))).toEqual(['c001', 'c004', 'c005', 'c006', 'c007'])
  })
  it('fit: expiry alone is not a tidy, and a long-past commitment is not taken in', () => {
    const d = emptyDoc()
    for (let i = 0; i < 15; i++) d.sections['关于你'].push({ id: `f${String(i).padStart(3, '0')}`, text: 'z'.repeat(200), seen: '2026-09-24' })
    d.sections['承诺'].push({ id: 'c001', text: '回话(期限 2026-09-01)', seen: '2026-09-24' })
    expect(applyNightly(d, { ...none, add: [{ section: '近况', text: '在搬家' }] }, { ...opts, fit: true })).toMatchObject({ ok: false, reason: 'over_cap' })
    const r = applyNightly(doc(), { ...none, add: [{ section: '承诺', text: '旧事(期限 2026-09-01)' }] }, { ...opts, fit: true })
    expect(r.ok && r.applied.some(a => a.kind === 'add')).toBe(false)
  })
  it('counts days between local dates', () => {
    expect(daysBetween('2026-09-10', '2026-09-25')).toBe(15)
  })
  it('dedupes repeated remove/confirm ids', () => {
    const r = applyNightly(doc(), { ...none, remove: [{ id: 'b002', reason: 'x' }, { id: 'b002', reason: 'y' }], confirm: ['a001', 'a001'] }, opts)
    expect(r.ok && r.applied.filter(a => a.kind === 'remove')).toEqual([{ kind: 'remove', id: 'b002', section: '偏好', text: '回复直接', reason: 'x' }])
  })
})

describe('parseOps × src(10-20)', () => {
  it('keeps up to 3 string tokens per add / update; junk is dropped, never fatal', async () => {
    const { parseOps } = await import('./nightly-ops')
    const o = parseOps(JSON.stringify({ add: [{ section: '偏好', text: 'x', src: ['c1', 'c2', 'c3', 'c4'] }, { section: '偏好', text: 'y', src: 'c1' }], update: [{ id: 'ab', text: 'z', src: ['c2', 5] }], confirm: [], remove: [] }))!
    expect(o.add[0]!.src).toEqual(['c1', 'c2', 'c3'])
    expect(o.add[1]!.src).toBeUndefined()
    expect(o.update[0]!.src).toEqual(['c2'])
  })
})
