import { composeCcInk } from '../../lib/cc-ink-compose'
import { describe, it, expect, vi } from 'vitest'
import { NetworkUnprotectedError } from '../../lib/network-gate'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { makeVisit, cleanSpeech, readNeighborMemory, VISIT_STALE_MS, type VisitDeps } from './wire-visit'

describe('cleanSpeech —— 剥掉模型爱加的引号和「我:」前缀', () => {
  it('引号', () => { expect(cleanSpeech('「你好呀」')).toBe('你好呀'); expect(cleanSpeech('"hi"')).toBe('hi') })
  it('说话人前缀', () => { expect(cleanSpeech('我:今天挺好')).toBe('今天挺好'); expect(cleanSpeech('回复:嗨')).toBe('嗨') })
  it('正文里合法的冒号不被误剥 —— 「主人:在做 AI 助手」是内容', () => {
    expect(cleanSpeech('主人最近在做一个东西:微信 AI 助手')).toBe('主人最近在做一个东西:微信 AI 助手')
  })
  it('空 → 空', () => { expect(cleanSpeech('  ')).toBe('') })
})

describe('去邻居家串门', () => {
  const lonely = (evalText: (p: string) => Promise<string>, extra: Partial<VisitDeps> = {}) => {
    const owner: string[] = []; const recorded: Array<{ text: string; peerLabel: string }> = []
    const stateDir = mkdtempSync(join(tmpdir(), 'visit-nb-'))
    const visit = makeVisit({
      stateDir, ownerOverviewForOthers: () => '', evalText, myName: '煞笔', disclosurePolicy: '不说住址',
      notifyOwner: (t) => owner.push(t), recordVisit: (a) => { recorded.push(a); return `row-${recorded.length}` }, log: () => {}, ...extra,
    })
    return { visit, owner, recorded, stateDir }
  }
  const evalCounting = () => { const calls: string[] = []; return { calls, fn: async (p: string) => { calls.push(p); return p.includes('串门回来') ? '今天去阿柚家,豆包很可爱。' : `第${calls.length}句` } } }

  it('不给目标 → 自己挑一家邻居:6 句 + 1 段叙述 = 7 次 eval', async () => {
    const e = evalCounting()
    const { visit, owner, recorded } = lonely(e.fn)
    const r = await visit.startVisit()
    expect(r.ok).toBe(true)
    expect((r as { channel: string }).channel).toMatch(/^neighbor:/)
    expect(e.calls).toHaveLength(7)
    // 叙述发给主人 + 进背包,标题带「邻居」
    expect(owner.some(t => t.startsWith('今天去阿柚家'))).toBe(true)
    expect(recorded).toHaveLength(1)
    expect(recorded[0]!.peerLabel).toMatch(/^去邻居「.+」家串门$/) // 标题给全,背包直接显示
  })

  it('**第一次去邻居家要跟主人说清楚邻居是什么**;第二次不再说', async () => {
    const e = evalCounting()
    const { visit, owner } = lonely(e.fn)
    await visit.startVisit()
    expect(owner.filter(t => t.startsWith('附近有几户')).length).toBe(1)
    expect(owner[0]!.startsWith('附近有几户')).toBe(true) // 说明在叙述之前
    owner.length = 0
    await visit.startVisit()
    expect(owner.filter(t => t.startsWith('附近有几户')).length).toBe(0)
  })

  it('两边视角对调:邻居那一轮的 prompt 里,「对方」是煞笔', async () => {
    const e = evalCounting()
    const { visit } = lonely(e.fn)
    await visit.startVisit()
    // 第 2 句是邻居说的:它的 prompt 里应把煞笔的第 1 句标成「对方:」
    expect(e.calls[1]).toMatch(/对方:第1句/)
    // 第 3 句是煞笔说的:它的 prompt 里邻居的话是「对方:」,自己的话带自己名字
    expect(e.calls[2]).toMatch(/煞笔:第1句/)
    expect(e.calls[2]).toMatch(/对方:第2句/)
  })

  it('邻居记得上次:第二次去同一家,双方 prompt 里都带「上次」', async () => {
    const e = evalCounting()
    const { visit, stateDir } = lonely(e.fn)
    const first = await visit.startVisit()
    const nbId = (first as { channel: string }).channel.slice('neighbor:'.length)
    e.calls.length = 0
    await visit.startVisit(nbId)  // 指定再去同一家
    expect(e.calls[0]).toContain('上次去')         // 煞笔那边
    expect(e.calls[1]).toContain('上次这位来串门时') // 邻居那边
    expect(readNeighborMemory(stateDir).notes[nbId]).toBeTruthy()
  })

  it('轮着去:连着两天不去同一家', async () => {
    const e = evalCounting()
    const { visit } = lonely(e.fn)
    const a = (await visit.startVisit() as { channel: string }).channel
    const b = (await visit.startVisit() as { channel: string }).channel
    expect(a).not.toBe(b)
  })

  it('「串门 邻居」/「串门 阿柚」 指定去', async () => {
    const e = evalCounting()
    const { visit } = lonely(e.fn)
    expect(((await visit.startVisit('邻居')) as { channel: string }).channel).toMatch(/^neighbor:/)
    expect(((await visit.startVisit('阿柚')) as { channel: string }).channel).toBe('neighbor:ayou')
    expect(((await visit.startVisit('ayou')) as { channel: string }).channel).toBe('neighbor:ayou')
  })

  it('认不出的目标(以前的笔友信道 id 也算)→ unknown_neighbor,一次模型都不调', async () => {
    const e = evalCounting()
    const { visit, owner } = lonely(e.fn)
    expect(await visit.startVisit('pair:abc')).toEqual({ ok: false, reason: 'unknown_neighbor' })
    expect(e.calls).toEqual([])
    expect(owner).toEqual([])
  })

  it('整趟都持 busy token —— 空闲自动重启不能在串门中途掐掉它;成了败了都放开', async () => {
    const busy: Array<{ label: string; released: boolean }> = []
    const holdBusy = (label: string) => { const b = { label, released: false }; busy.push(b); return () => { b.released = true } }
    let heldDuring = false
    const { visit } = lonely(async (p) => { heldDuring = busy.length === 1 && !busy[0]!.released; return p.includes('串门回来') ? '去了一趟。' : '嗨' }, { holdBusy })
    expect((await visit.startVisit()).ok).toBe(true)
    expect(heldDuring).toBe(true)
    expect(busy).toEqual([{ label: 'visit', released: true }])
    const broken = lonely(async () => { throw new Error('provider down') }, { holdBusy })
    expect((await broken.visit.startVisit()).ok).toBe(false)
    expect(busy).toEqual([{ label: 'visit', released: true }, { label: 'visit', released: true }])
  })

  it('开场就抽风回空串 → empty_opening,不打扰主人', async () => {
    const { visit, owner, recorded } = lonely(async () => '   ')
    expect(await visit.startVisit()).toEqual({ ok: false, reason: 'empty_opening' })
    expect(owner).toEqual([])
    expect(recorded).toEqual([])
  })

  it('eval 抛异常 → startVisit 返回 ok:false 带原因,不向上抛', async () => {
    const { visit, owner } = lonely(async () => { throw new Error('provider down') })
    const r = await visit.startVisit()
    expect(r.ok).toBe(false)
    expect((r as { reason: string }).reason).toContain('provider down')
    expect(owner).toEqual([])
  })

  // 评审 #193 P2-3:开场那句的模型调用被网络守护拒了 —— 结构化的原因,调用方据此不记这趟。
  it('eval 被网络守护拒了 → ok:false reason=network_unprotected(不是 eval_failed)', async () => {
    const { visit, owner } = lonely(async () => { throw new NetworkUnprotectedError({ safe: false, source: 'bx', detail: 'bx 未保护' }, 'Claude') })
    expect(await visit.startVisit()).toEqual({ ok: false, reason: 'network_unprotected' })
    expect(owner).toEqual([])
  })

  it('去邻居家的 prompt 带主人概要(从主库缓存来,不读 _overview.md 文件)', async () => {
    const { saveCompanionConfig, defaultCompanionConfig } = await import('../../lib/companion-config')
    const { mkdirSync, writeFileSync } = await import('node:fs')
    const prompts: string[] = []
    const { visit, stateDir } = lonely(async (p) => { prompts.push(p); return '回一句' }, {
      ownerOverviewForOthers: (o) => (o === 'owner' ? '主人最近在学做面包' : ''),
    })
    await saveCompanionConfig(stateDir, { ...defaultCompanionConfig(), default_chat_id: 'owner' })
    mkdirSync(join(stateDir, 'memory', 'owner'), { recursive: true })
    writeFileSync(join(stateDir, 'memory', 'owner', '_overview.md'), '这份文件不再被串门读(G8:总览从主库缓存来)')
    await visit.startVisit('neighbor')
    expect(prompts.some(p => p.includes('学做面包'))).toBe(true)
    expect(prompts.some(p => p.includes('这份文件不再被'))).toBe(false)
  })

  it('模型中途抽风回空 → ok:false,不给主人发半截', async () => {
    let n = 0
    const { visit, owner } = lonely(async () => (++n === 3 ? '' : 'x'))
    const r = await visit.startVisit()
    expect(r).toEqual({ ok: false, reason: 'empty_round_3' })
    expect(owner).toEqual([])
  })
})

describe('明信片', () => {
  const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 480 320"><circle cx="1" cy="1" r="1"/></svg>'
  const mk = (evalText: (p: string) => Promise<string>, postcard: NonNullable<VisitDeps['postcard']>) => {
    const owner: string[] = []; const recorded: Array<{ text: string; peerLabel: string }> = []
    const notify = vi.fn((text: string) => { owner.push(text) })
    const visit = makeVisit({
      stateDir: mkdtempSync(join(tmpdir(), 'visit-pc-')), ownerOverviewForOthers: () => '', evalText, myName: '煞笔', disclosurePolicy: 'p',
      notifyOwner: notify, recordVisit: (a) => { recorded.push(a); return 'row-1' }, postcard: { ...postcard, send: async (svg, story, ref) => { await postcard.send(svg, story, ref); if (story) owner.push(story) } }, log: () => {},
    })
    return { visit, owner, recorded, notify }
  }
  const evalFor = async (p: string) => p.includes('明信片') ? '```json\n' + JSON.stringify({form:'dark',pose:'company',sceneSvg:SVG}) + '\n```' : p.includes('串门回来') ? '去了一趟。' : '嗨'

  it('去邻居家 → 叙述之后画一张:safeSvg → 存进那条见闻 → 发给主人;代码围栏剥掉', async () => {
    const attached: Array<[string, string]> = []; const sent: string[] = []; const combined = vi.fn(async (svg: string, story?: string, ref?: string) => { sent.push(svg) })
    const { visit, owner, notify } = mk(evalFor, { sanitize: (s) => s.includes('<svg') ? s : null, attach: (id, s) => attached.push([id, s]), send: combined })
    expect((await visit.startVisit('邻居')).ok).toBe(true)
    const composed = composeCcInk(JSON.stringify({form:'dark',pose:'company',sceneSvg:SVG}), 'postcard')
    expect(composed).toContain('#343330')
    expect(attached).toEqual([['row-1', composed]])
    expect(sent).toEqual([composed])
    expect(combined).toHaveBeenCalledWith(composed, '去了一趟。', expect.stringMatching(/^visit:/))
    expect(notify).not.toHaveBeenCalledWith('去了一趟。', 'social_story') // one combined proposal, no independent narrative send
    expect(owner.some(t => t === '去了一趟。')).toBe(true)
  })

  it('**safeSvg 拒了 → 不发、不存,见闻照常**', async () => {
    const attached: unknown[] = []; const sent: unknown[] = []
    const { visit, owner } = mk(evalFor, { sanitize: () => null, attach: (a, b) => attached.push([a, b]), send: async (s) => { sent.push(s) } })
    expect((await visit.startVisit('邻居')).ok).toBe(true)
    expect(attached).toEqual([]); expect(sent).toEqual([])
    expect(owner.some(t => t === '去了一趟。')).toBe(true)
  })

  it('画图抛异常 → 见闻已发出,串门仍算成功', async () => {
    const { visit, owner } = mk(evalFor, { sanitize: () => { throw new Error('boom') }, attach: () => {}, send: async () => {} })
    expect((await visit.startVisit('邻居')).ok).toBe(true)
    expect(owner.some(t => t === '去了一趟。')).toBe(true)
  })
})

describe('activeVisit —— 桌宠要知道熊在不在家(spec 2026-09-03-companion-presence)', () => {
  /** evalText 拿到 visit 自己,方便在串门中途偷看登记。 */
  const lonelyVisit = (evalText: (p: string, v: ReturnType<typeof makeVisit>) => Promise<string>, extra: Partial<VisitDeps> = {}) => {
    let self: ReturnType<typeof makeVisit>
    self = makeVisit({
      stateDir: mkdtempSync(join(tmpdir(), 'visit-av-')), ownerOverviewForOthers: () => '',
      evalText: (p) => evalText(p, self),
      myName: '我', disclosurePolicy: '不说住址', notifyOwner: () => {}, recordVisit: () => 'row-1', log: () => {},
      ...extra,
    })
    return self
  }

  it('去邻居家:串门期间登记着去了谁家,讲完给主人后清除', async () => {
    let seenDuring: ReturnType<ReturnType<typeof makeVisit>['activeVisit']> = null
    const visit = lonelyVisit(async (p, v) => {
      if (!seenDuring) seenDuring = v.activeVisit()   // 第一次 eval 时登记应已存在
      return p.includes('串门回来') ? '今天去阿柚家坐了会儿。' : '嗨'
    })
    expect(visit.activeVisit()).toBe(null)
    const r = await visit.startVisit()
    expect(r.ok).toBe(true)
    expect(seenDuring!.peerLabel).toMatch(/^邻居「.+」$/)
    expect(visit.activeVisit()).toBe(null)
  })

  it('开场就失败(空话)→ 不留登记', async () => {
    const visit = lonelyVisit(async () => '   ')
    expect((await visit.startVisit()).ok).toBe(false)
    expect(visit.activeVisit()).toBe(null)
  })

  it('超过 VISIT_STALE_MS 视为夭折 → null(模型一直不回时熊不能永远不在家)', async () => {
    let now = 1_000_000
    const visit = lonelyVisit(() => new Promise<string>(() => {}), { now: () => now })
    void visit.startVisit()   // 永远不回
    await Promise.resolve()
    expect(visit.activeVisit()).not.toBe(null)
    now += VISIT_STALE_MS - 1
    expect(visit.activeVisit()).not.toBe(null)
    now += 2
    expect(visit.activeVisit()).toBe(null)
  })
})
