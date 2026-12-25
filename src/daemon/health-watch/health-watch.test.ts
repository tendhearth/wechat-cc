import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, expect, it, vi } from 'vitest'
import { openDb, type Db } from '../../lib/db'
import { makeMatterLog } from '../../adapters/store/matter-log'
import { makeMatterStore } from '../../adapters/store/matters-store'
import { makeCcActs } from '../../adapters/store/cc-acts'
import { checkHealth, type HealthWatchDeps } from './module'
import { healthWatchFindings, readWatchState } from './state'

const NOW = Date.parse('2026-12-25T06:00:00Z'), H = 3_600_000, D = 24 * H, OWNER = 'owner@im.wechat'
let db: Db, dir: string, d: HealthWatchDeps & { tell: ReturnType<typeof vi.fn> }
beforeEach(() => {
  db = openDb({ path: ':memory:' }); dir = mkdtempSync(join(tmpdir(), 'hw-'))
  const matters = makeMatterStore(db), log = makeMatterLog(db)
  d = { stateDir: dir, db, acts: makeCcActs({ db, log, matters }), owner: () => OWNER, tell: vi.fn(async () => true), logFile: join(dir, 'channel.log'), log: () => {}, now: () => NOW }
  const chat = matters.ensureChat(OWNER)
  for (const [i, ms] of [95_370, 148_234, 6_139, 101_790].entries()) {
    const t = log.startTurn({ matterId: chat.id, executor: 'openai', policy: { alias: 'a', ttftMs: ms }, startedAt: NOW - (8 - i * 1.5) * D + 2 * D })
    log.finishTurn(t.id, { status: 'completed', errorCode: null })
  }
  const letters = makeCcActs({ db, log, matters })
  for (const ago of [9, 8, 7, 4]) letters.begin('letters', { startedAt: NOW - ago * D }).finish('failed', { errorCode: 'compose_failed' })
  const say = db.query<unknown, [number, string, string, string]>("INSERT INTO speech_log(at,kind,origin,chat_id,outcome,reason) VALUES(?,?,?,?,'dropped','expired')")
  say.run(NOW - 3 * H, 'job', 'requested', OWNER); say.run(NOW - 3 * H, 'upgrade_notice', 'report', OWNER); say.run(NOW - 3 * H, 'letter', 'initiative', OWNER); say.run(NOW - 30 * H, 'job', 'requested', OWNER)
  // 三天的错误跨着轮转:老的在 .1 里
  const rows = (from: number, to: number) => Array.from({ length: (to - from) * 2 }, (_, i) => `${new Date(NOW - to * H + i * H / 2 + 1000).toISOString()} [EVAL_FALLBACK] x: DeepSeek returned no answer — retrying`).join('\n') + '\n'
  writeFileSync(join(dir, 'channel.log.1'), rows(20, 72)); writeFileSync(join(dir, 'channel.log'), rows(0, 20))
})

it('真库、真日志:四样都看得出来,合成一条说;「CC 现在怎么样」读得到;下一次不重复', async () => {
  await checkHealth(d)
  expect(d.tell).toHaveBeenCalledTimes(1)
  const [chat, text] = d.tell.mock.calls[0]!
  expect(chat).toBe(OWNER)
  expect(text).toContain('最近 4 次里有 3 次等了 45 秒以上才开口，最久 148 秒')
  expect(text).toContain('信连着 4 次没做成')
  expect(text).toContain('最近一天有 1 句话没送到你手里（定时任务）')
  expect(text).toContain('后台整理时模型没给出答案，换了一个重来，连着 3 天、每天至少 48 次')
  expect(healthWatchFindings(dir, NOW)).toHaveLength(4)
  expect(healthWatchFindings(dir, NOW + 25 * H)).toEqual([])   // 一天没再出现:状态页不挂着
  await checkHealth({ ...d, now: () => NOW + H })
  expect(d.tell).toHaveBeenCalledTimes(1)
})

it('那句话自己排队排到过期 ⇒ 再说一次;它不算进「没送到的话」', async () => {
  await checkHealth(d)
  db.query("INSERT INTO speech_log(at,kind,origin,chat_id,outcome,reason) VALUES(?,'health_watch','report',?,'dropped','expired')").run(NOW + 24 * H, OWNER)
  db.query("UPDATE speech_log SET at=? WHERE kind='job' AND at=?").run(NOW + 23 * H, NOW - 3 * H)
  await checkHealth({ ...d, now: () => NOW + 25 * H })
  expect(d.tell).toHaveBeenCalledTimes(2)
  expect(d.tell.mock.calls[1]![1]).toContain('最近一天有 1 句话')
})

it('没有主人 ⇒ 不查;日志没有、记账文件坏了 ⇒ 照样能查', async () => {
  expect(await checkHealth({ ...d, owner: () => null })).toEqual([])
  writeFileSync(join(dir, 'health-watch.json'), '{broken')
  expect(readWatchState(dir)).toEqual({ active: {} })
  expect(await checkHealth({ ...d, logFile: join(dir, 'none.log') })).toHaveLength(3)
})
