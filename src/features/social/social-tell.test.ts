import { describe, expect, it } from 'vitest'
import { openTestDb } from '../../lib/db'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { makeSpeechPolicy } from '../../daemon/speech/policy'
import { makePendingNotices } from '../../daemon/speech/pending-notices'
import type { ProactiveOutbound } from '../../daemon/companion/proactive-channel'
import { makeTellOwner, makeTellOwnerAs, type TellOwnerDeps } from './social-tell'
import type { SpeechKind } from '../../domain/speech/kinds'

const OWNER = 'owner@im.wechat'
function setup(o: { care?: 'off' | 'low'; quiet?: () => boolean; noSpeech?: boolean; stateDir?: string; db?: ReturnType<typeof openTestDb> } = {}) {
  const sent: string[] = [], logs: string[] = []
  const quiet = o.quiet ?? (() => false)
  const stateDir = o.stateDir ?? mkdtempSync(join(tmpdir(), 'social-tell-'))
  const db = o.db ?? openTestDb()
  // 补说走 say 开的那一轮(这里记进 sent);当时说走 sendAssistantText(也记进 sent)
  const outbound: ProactiveOutbound = { appDeliverable: () => false, canDeliver: () => true, sendOnce: async () => ({ ok: true }), open: () => ({ sendText: async (_c, t) => { sent.push(t); return { msgId: 'm' } }, channel: () => 'wechat', textOnly: () => false, sendAttachment: async () => false, sendSticker: async () => false, finish: () => {} }) }
  const speech = makeSpeechPolicy({ care: () => o.care ?? 'low', quietEndsAt: (_c, n) => (quiet() ? n + 3600_000 : null), outbound, log: () => {}, pending: makePendingNotices({ db, log: (_t, l) => logs.push(l) }) })
  const deps: TellOwnerDeps = { resolveOperatorChatId: () => OWNER, sendAssistantText: async (_c, t) => { sent.push(t) }, speech: () => (o.noSpeech ? null : speech), log: (_t, l) => logs.push(l) }
  // 串门见闻走 makeTellOwner;别的种类(捎话 / 等拍板 / 结果)走 makeTellOwnerAs —— 同一个出口
  const tell = (kind: SpeechKind, text: string) => kind === 'social_story' ? makeTellOwner(deps)(kind, text) : makeTellOwnerAs(kind, deps)(text)
  return { tell, flush: () => speech.flushPending(), sent, logs, stateDir, db }
}

describe('社交通知走 CC 开口那道门(第三批 3a)', () => {
  it('照常 ⇒ 经 sendAssistantText 发', async () => {
    const s = setup()
    await s.tell('social_story', '去老王家串门了')
    expect(s.sent).toEqual(['去老王家串门了'])
  })
  it('**别烦我 ⇒ 串门见闻不说**;等主人拍板的照说', async () => {
    const s = setup({ care: 'off' })
    await s.tell('social_story', '去老王家串门了')
    await s.tell('guest_request', '小李想跟我说话。回「允许 123456」或「拒绝 123456」')
    expect(s.sent).toEqual(['小李想跟我说话。回「允许 123456」或「拒绝 123456」'])
  })
  it('门还没接上 ⇒ 不发、记一行(不退回直接发)', async () => {
    const s = setup({ noSpeech: true })
    await s.tell('a2a_notify', 'x')
    expect(s.sent).toEqual([])
    expect(s.logs[0]).toContain('speech policy not wired yet')
  })
})

describe('**report / blocking 推后不是不送**:门的「待说」队列接住(整合者评审 #528)', () => {
  it('免打扰里别的 agent 捎来一句 ⇒ 当时不说;时段一过的下一拍 ⇒ 说一次;再下一拍不重复', async () => {
    let q = true
    const s = setup({ quiet: () => q })
    await s.tell('a2a_notify', '老王的 CC 捎来一句')
    expect(s.sent).toEqual([])
    await s.flush()
    expect(s.sent).toEqual([])
    q = false
    await s.flush()
    expect(s.sent).toEqual(['老王的 CC 捎来一句'])
    await s.flush()
    expect(s.sent).toHaveLength(1)
  })
  it('几条一起压着 ⇒ 合成一句说', async () => {
    let q = true
    const s = setup({ quiet: () => q })
    await s.tell('a2a_notify', '老王的 CC 捎来一句')
    await s.tell('matter_report', '小李那件事做完了')
    q = false
    await s.flush()
    expect(s.sent).toHaveLength(1)
    expect(s.sent[0]).toContain('老王的 CC 捎来一句')
    expect(s.sent[0]).toContain('小李那件事做完了')
  })
  it('落了盘(主库 speech_pending):重启以后(新的一份)照样说得出来', async () => {
    let q = true
    const a = setup({ quiet: () => q })
    await a.tell('matter_report', '那件事做完了')
    q = false
    const b = setup({ quiet: () => q, stateDir: a.stateDir, db: a.db })
    await b.flush()
    expect(b.sent).toEqual(['那件事做完了'])
  })
  it('CC 自己的见闻(initiative)推后 ⇒ 也排队(S2c,24 小时),过了免打扰单独补说,不并进「刚才没顾上」那一句', async () => {
    let q = true
    const s = setup({ quiet: () => q })
    await s.tell('social_story', '去老王家串门了')
    await s.tell('a2a_notify', '老王的 CC 捎来一句')
    q = false
    await s.flush()
    expect(s.sent).toEqual(['老王的 CC 捎来一句', '去老王家串门了'])
  })
  it('见闻一次补说最多一条:留最新的,更早的留在背包(不补说)', async () => {
    let q = true
    const s = setup({ quiet: () => q })
    await s.tell('social_story', '去老王家串门了')
    await s.tell('social_story', '又去小李家串门了')
    q = false
    await s.flush()
    await s.flush()
    expect(s.sent).toEqual(['又去小李家串门了'])
    expect(s.db.query('SELECT COUNT(*) AS n FROM speech_pending').get()).toEqual({ n: 0 })   // 更早那条不留着等下一拍
  })
  it('超过 20 条 ⇒ 丢最老的、记日志;说的时候带一句「还有 N 件更早的」', async () => {
    let q = true
    const s = setup({ quiet: () => q })
    for (let i = 1; i <= 23; i++) await s.tell('a2a_notify', `第 ${i} 句话`)
    expect(s.logs.some(l => l.includes('dropped the oldest'))).toBe(true)
    q = false
    await s.flush()
    expect(s.sent).toHaveLength(1)
    expect(s.sent[0]).toContain('第 23 句话')
    expect(s.sent[0]).not.toContain('第 3 句话\n')
    expect(s.sent[0]).toContain('还有 3 件更早的')
  })
})

describe('配对结果(pairing,requested)走同一个出口:主人说了「配对」在等这一句', () => {
  it('免打扰里、别烦我里都照说(不是 initiative,也不排队等)', async () => {
    for (const o of [{ quiet: () => true }, { care: 'off' as const }]) {
      const sent: string[] = []
      const outbound: ProactiveOutbound = { appDeliverable: () => false, canDeliver: () => true, sendOnce: async () => ({ ok: true }), open: () => ({ sendText: async () => ({ msgId: 'm' }), channel: () => 'wechat', textOnly: () => false, sendAttachment: async () => false, sendSticker: async () => false, finish: () => {} }) }
      const quiet = o.quiet ?? (() => false)
      const speech = makeSpeechPolicy({ care: () => o.care ?? 'low', quietEndsAt: (_c, n) => (quiet() ? n + 3600_000 : null), outbound, log: () => {} })
      const tell = makeTellOwnerAs('pairing', { resolveOperatorChatId: () => OWNER, sendAssistantText: async (_c, t) => { sent.push(t) }, speech: () => speech, log: () => {} })
      await tell('和 老王 的 bot 连上了 ✓')
      expect(sent).toEqual(['和 老王 的 bot 连上了 ✓'])
    }
  })
})
