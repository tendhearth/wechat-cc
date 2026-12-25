/** CC 自查:整个 daemon 起来,自己看出「信连着没写成」,在微信里说一次;重启后不再说一遍。 */
import { afterEach, beforeEach, expect, it } from 'vitest'
import { join } from 'node:path'
import { openDb } from '../../lib/db'
import { makeCcActs } from '../../adapters/store/cc-acts'
import { makeMatterLog } from '../../adapters/store/matter-log'
import { makeMatterStore } from '../../adapters/store/matters-store'
import { startRealShapedDaemon, type RealShapedDaemon } from './real-shaped'

const ENV = 'WECHAT_HEALTH_WATCH_FIRST_MS'
let d: RealShapedDaemon | null = null
const before = process.env[ENV]
beforeEach(() => { process.env[ENV] = '600000' })
afterEach(async () => {
  if (before === undefined) delete process.env[ENV]; else process.env[ENV] = before
  await d?.stop(); d = null
})

it('变差了自己开口,只说一次;「CC 现在怎么样」里也有', async () => {
  d = await startRealShapedDaemon()
  const { stateDir, owner } = d
  await d.stop({ keepState: true })
  const db = openDb({ path: join(stateDir, 'wechat-cc.db') })
  const acts = makeCcActs({ db, log: makeMatterLog(db), matters: makeMatterStore(db) })
  for (const days of [3, 2, 1]) acts.begin('letters', { startedAt: Date.now() - days * 86_400_000 }).finish('failed', { errorCode: 'compose_failed' })
  db.close()

  const told = () => d!.ilink.outbox().filter(m => m.chatId === owner && m.text?.includes('我自查了一下'))
  process.env[ENV] = '300'
  d = await startRealShapedDaemon({ stateDir })
  await expect.poll(() => told().length, { timeout: 15_000 }).toBe(1)
  expect(told()[0]!.text).toContain('信连着 3 次没做成')
  expect(d.log().some(l => /\[HEALTH_WATCH\] checked: active=1 new=1/.test(l))).toBe(true)
  // 消息先到微信,「说过了」那一行随后才写:等它,别抢在中间查。
  await expect.poll(() => d!.query<{ kind: string; outcome: string }>("SELECT kind, outcome FROM speech_log WHERE kind='health_watch'"), { timeout: 15_000 }).toEqual([{ kind: 'health_watch', outcome: 'allowed' }])
  await d.stop({ keepState: true })

  d = await startRealShapedDaemon({ stateDir })
  await expect.poll(() => d!.log().some(l => /\[HEALTH_WATCH\] checked: active=1 new=0/.test(l)), { timeout: 15_000 }).toBe(true)
  expect(told()).toEqual([])
}, 90_000)
