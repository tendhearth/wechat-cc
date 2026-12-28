import { describe, expect, it } from 'vitest'
import { CLEAR_AFTER_MS, judgeHealth, stepWatch, watchMessage, type WatchInputs, type WatchState } from './health-watch'
import { repeatedDaily } from './repeated-failures'

const NOW = Date.parse('2026-12-21T12:00:00Z'), H = 3_600_000, D = 24 * H
const inputs = (o: Partial<WatchInputs> = {}): WatchInputs => ({ now: NOW, turns: [], acts: [], undelivered: [], repeated: [], ...o })
const runs = (...s: string[]) => s.map((x, i) => ({ at: NOW - i * D, status: x === 'ok' ? 'completed' : x === 'cut' ? 'interrupted' : x === 'now' ? 'running' : 'failed', errorCode: x === 'bad' ? 'over_cap' : x.startsWith('!') ? x.slice(1) : null }))
const acts = (...s: string[]) => judgeHealth(inputs({ acts: [{ who: 'memory', title: '记忆整理', runs: runs(...s) }] })).map(f => f.text)
const turns = (...sec: number[]) => sec.map((s, i) => ({ at: NOW - i * D, firstMs: s * 1000 }))

describe('judgeHealth', () => {
  it('都正常 ⇒ 什么都不说', () => {
    expect(judgeHealth(inputs({ turns: turns(6, 9, 13, 6, 25), acts: [{ who: 'memory', title: '记忆整理', runs: runs('ok', 'bad', 'bad', 'bad') }] }))).toEqual([])
  })
  it('主脑 12-17 → 12-21 的真数:95 / 148 / 6 / 102 秒 ⇒ 说慢了', () => {
    expect(judgeHealth(inputs({ turns: turns(101.79, 6.139, 148.234, 95.37) }))).toEqual([{ key: 'slow_replies', text: '回你话变慢了：最近 4 次里有 3 次等了 45 秒以上才开口，最久 148 秒' }])
  })
  it('慢的只有两次、或者都是一周以前的 ⇒ 不说', () => {
    expect(judgeHealth(inputs({ turns: turns(100, 6, 100, 6, 6) }))).toEqual([])
    expect(judgeHealth(inputs({ turns: turns(100, 100, 100).map(t => ({ ...t, at: t.at - 8 * D })) }))).toEqual([])
  })
  it('固定的事连着三次没做成才说;做成一次就清零;正在跑 / 被重启打断的不算数', () => {
    expect(acts('bad', 'bad')).toEqual([])
    expect(acts('bad', 'bad', 'bad', 'ok')).toEqual(['记忆整理连着 3 次没做成'])
    expect(acts('now', 'bad', 'cut', 'bad', 'bad', 'ok')).toEqual(['记忆整理连着 3 次没做成'])
    expect(acts('ok', 'bad', 'bad', 'bad')).toEqual([])
  })
  it('今天一次中断不会把一个月前的失败翻出来', () => {
    const old = runs('cut', 'bad', 'bad', 'bad').map((r, i) => i ? { ...r, at: r.at - 30 * D } : r)
    expect(judgeHealth(inputs({ acts: [{ who: 'hunt', title: '打猎', runs: old }] }))).toEqual([])
  })
  it('前 60 个字一样的两个错误:谁多谁少换了位,键也不变', () => {
    const a = { tag: 'T', signature: `${'x'.repeat(70)}a`, perDay: [20, 20, 20], lastAt: NOW }, b = { ...a, signature: `${'x'.repeat(70)}b` }
    const one = judgeHealth(inputs({ repeated: [a, b] })), two = judgeHealth(inputs({ repeated: [b, a] }))
    expect(one).toHaveLength(1)
    expect(two[0]!.key).toBe(one[0]!.key)
  })
  it('六小时没再出现的错误 ⇒ 多半修好了,不说', () => {
    expect(judgeHealth(inputs({ repeated: [{ tag: 'CLI_UPGRADE', signature: 'x', perDay: [27, 47, 47], lastAt: NOW - 16 * H }] }))).toEqual([])
  })
  it('没有值得带的、没网络保护、主人改过 ⇒ 不是毛病', () => {
    expect(acts('!nothing_sent', '!network_unprotected', '!owner_edited')).toEqual([])
  })
  it('没送到的话给几句、是哪几种', () => {
    expect(judgeHealth(inputs({ undelivered: ['定时任务', '定时任务', '一件事的回报'] }))[0]!.text).toBe('最近一天有 3 句话没送到你手里（定时任务、一件事的回报）')
  })
  it('同一个原因的两种错误只说一次;认不出的带标签', () => {
    const r = (tag: string, signature = 'x failed') => ({ tag, signature, perDay: [12, 30, 11], lastAt: NOW - H })
    expect(judgeHealth(inputs({ repeated: [r('EVAL_FALLBACK'), r('EVAL_FALLBACK', 'y failed'), r('NEW_THING')] })).map(f => f.text)).toEqual([
      '后台整理时模型没给出答案，换了一个重来，连着 3 天、每天至少 11 次',
      '日志里同一个错误反复出现（NEW_THING：x failed），连着 3 天、每天至少 11 次',
    ])
  })
})

describe('repeatedDaily', () => {
  const line = (hoursAgo: number, body: string) => `${new Date(NOW - hoursAgo * H).toISOString()} ${body}`
  const EXHAUSTED = '[EVAL_FALLBACK] openai cheapEval: eval_output_exhausted: DeepSeek spent the whole 4000-token output budget thinking and returned no answer — retrying once with the default model'
  const days = (perDay: number[], body = EXHAUSTED) => perDay.flatMap((n, d) => Array.from({ length: n }, (_, i) => line(d * 24 + 1 + i / 10, body)))
  const run = (lines: string[]) => repeatedDaily({ lines, now: NOW, days: 3, minPerDay: 10 })
  it('「想满了一个字没答」以前的词表认不出来;连着三天每天够数才算', () => {
    expect(run(days([10, 12, 23]))).toMatchObject([{ tag: 'EVAL_FALLBACK', perDay: [10, 12, 23] }])
    expect(run(days([10, 9, 200]))).toEqual([])
    expect(run(days([50, 50]))).toEqual([])
  })
  it('不是失败的行、三天以前的、点名不看的标签都不算', () => {
    expect(run(days([20, 20, 20], '[CARE] skip reason=cooldown'))).toEqual([])
    expect(repeatedDaily({ lines: days([20, 20, 20]), now: NOW, days: 3, minPerDay: 10, ignoreTags: new Set(['EVAL_FALLBACK']) })).toEqual([])
  })
})

describe('stepWatch', () => {
  const f = { key: 'act:letters', text: '信连着 3 次没做成' }
  const start = stepWatch({ active: {} }, [f], NOW)
  it('新出现的说一次,还在就不再说,说法跟着更新', () => {
    expect(start.tell).toEqual([f.text])
    const next = stepWatch(start.state, [{ ...f, text: '信连着 4 次没做成' }], NOW + 6 * H)
    expect(next.tell).toEqual([])
    expect(next.state.active[f.key]).toEqual({ text: '信连着 4 次没做成', since: NOW, lastSeen: NOW + 6 * H, toldAt: NOW })
  })
  it('一周没再出现才清掉(门槛上下跳不重复说);清掉之后又坏 ⇒ 再说', () => {
    const quiet = stepWatch(start.state, [], NOW + 6 * H)
    expect(quiet.state).toEqual(start.state)
    expect(stepWatch(quiet.state, [f], NOW + 6 * D).tell).toEqual([])
    const gone = stepWatch(quiet.state, [], NOW + CLEAR_AFTER_MS)
    expect(gone.state.active).toEqual({})
    expect(stepWatch(gone.state, [f], NOW + 8 * D).tell).toEqual([f.text])
  })
  it('上次那句排到过期、主人没收到 ⇒ 再说一次;说完不再重复', () => {
    const lost = { at: [NOW + 24 * H], keptMs: 24 * H }
    const again = stepWatch(start.state, [f], NOW + 25 * H, lost)
    expect(again.tell).toEqual([f.text])
    expect(stepWatch(again.state, [f], NOW + 30 * H, lost).tell).toEqual([])
  })
  it('过期的是后一句 ⇒ 前一句里说过的不跟着重说', () => {
    const g = { key: 'slow_replies', text: '慢了' }
    const both = stepWatch(start.state, [f, g], NOW + 2 * D)
    expect(both.tell).toEqual([g.text])
    const lost = { at: [NOW + 3 * D], keptMs: 24 * H }
    const again = stepWatch(both.state, [f, g], NOW + 3 * D + H, lost)
    expect(again.tell).toEqual([g.text])
    expect(stepWatch(again.state, [f, g], NOW + 3 * D + 7 * H, lost).tell).toEqual([])
  })
  it('一次说几样,合成一条', () => {
    const s: WatchState = { active: {} }
    expect(watchMessage(stepWatch(s, [f, { key: 'b', text: '乙' }], NOW).tell)).toBe('我自查了一下，有几样比平时差：\n· 信连着 3 次没做成\n· 乙\n同一件事我只说这一次，好没好可以在电脑上的「CC 现在怎么样」里看。')
  })
})
