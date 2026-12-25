/**
 * health-watch 模块:CC 自查。开机 10 分钟后看一次,之后每 6 小时一次;变差了给主人说一句(规则在 domain/health-watch.ts)。
 *
 * WHY(2026-12-25):后台模型 17 天里 334 次没给答案、微信首字等一两分钟、信连着四次没写成 —— 每一样都记在日志或库里,
 * 「CC 现在怎么样」也数着几样,但都要有人去看。缺的是自己开口。
 */
import { join } from 'node:path'
import type { DaemonModule } from '../modules/container'
import type { Foundation } from '../foundation'
import type { WiredDeps } from '../wiring'
import { log } from '../../lib/log'
import { expiredNotices, recentFirstReplies } from '../../adapters/store/health-watch-reads'
import { makeMatterStore } from '../../adapters/store/matters-store'
import { CC_ACT_TITLES, type CcActs, type CcActWho } from '../../ports/cc-acts'
import { IGNORED_TAGS, judgeHealth, REPEAT_DAYS, REPEAT_PER_DAY, stepWatch, watchMessage } from '../../domain/health-watch'
import { repeatedDaily } from '../../domain/repeated-failures'
import { isRoutineSpeech } from '../../domain/topic-noise'
import { keepForMs, SPEECH_KINDS, type SpeechKind } from '../../domain/speech/kinds'
import type { Db } from '../../lib/db'
import { ownerChatIdOf } from '../owner-chat'
import { recentLogLines } from './read-log'
import { readWatchState, writeWatchState } from './state'

export const HEALTH_WATCH_MS = 6 * 3_600_000
/** 开机先别凑热闹。测试用环境变量调小。 */
const firstCheckMs = () => Number(process.env.WECHAT_HEALTH_WATCH_FIRST_MS) || 10 * 60_000
const DAY_MS = 86_400_000
const TAG = 'HEALTH_WATCH'
const labelOf = (kind: string) => kind in SPEECH_KINDS ? SPEECH_KINDS[kind as SpeechKind].label : kind

export interface HealthWatchDeps {
  stateDir: string
  db: Db
  acts: Pick<CcActs, 'runs'>
  owner: () => string | null
  tell: (chatId: string, text: string) => Promise<boolean>
  logFile: string
  log: (tag: string, line: string) => void
  now?: () => number
}

export async function checkHealth(d: HealthWatchDeps): Promise<string[]> {
  const chatId = d.owner()
  if (!chatId) return []
  const now = (d.now ?? Date.now)()
  const chat = makeMatterStore(d.db).findChat(chatId)
  const expired = expiredNotices(d.db, chatId, now - DAY_MS)
  const findings = judgeHealth({
    now,
    turns: chat ? recentFirstReplies(d.db, chat.id) : [],
    acts: (Object.keys(CC_ACT_TITLES) as CcActWho[]).map(who => ({
      who, title: CC_ACT_TITLES[who],
      runs: d.acts.runs(who, { limit: 20, steps: false }).map(r => ({ at: r.startedAt, status: r.status, errorCode: r.errorCode })),
    })),
    undelivered: expired.filter(e => e.kind !== 'health_watch' && !isRoutineSpeech(e.kind)).map(e => labelOf(e.kind)),
    repeated: repeatedDaily({ lines: await recentLogLines(d.logFile, now - REPEAT_DAYS * DAY_MS), now, days: REPEAT_DAYS, minPerDay: REPEAT_PER_DAY, ignoreTags: IGNORED_TAGS }),
  })
  const lost = { at: expired.filter(e => e.kind === 'health_watch').map(e => e.at), keptMs: keepForMs('health_watch') ?? 0 }
  const { state, tell } = stepWatch(readWatchState(d.stateDir), findings, now, lost)
  // 先记后说:说到一半重启也不会再说一遍。没送到的由待说队列补说,排到过期的下一次再说。
  writeWatchState(d.stateDir, state)
  d.log(TAG, `checked: active=${Object.keys(state.active).length} new=${tell.length}`)
  if (tell.length) await d.tell(chatId, watchMessage(tell))
  return tell
}

export function healthWatchModule(f: Pick<Foundation, 'stateDir' | 'db' | 'ccActs' | 'handOnly'>): DaemonModule<null> {
  return {
    name: 'health-watch',
    optional: true,
    enabled: () => !f.handOnly,
    needs: ['wired'],
    init(ctx) {
      const wired = ctx.get<WiredDeps>('wired')
      const check = () => checkHealth({
        stateDir: f.stateDir, db: f.db, acts: f.ccActs, logFile: join(f.stateDir, 'channel.log'), log: (t, l) => log(t, l),
        owner: () => ownerChatIdOf(f.stateDir),
        tell: (chatId, text) => wired.speech.tell('health_watch', chatId, text),
      }).then(() => undefined, err => log(TAG, `check stopped: ${err instanceof Error ? err.message : String(err)}`))
      let first: ReturnType<typeof setTimeout> | undefined
      ctx.onStart('first', () => { first = setTimeout(() => { void check() }, firstCheckMs()) })
      ctx.own('first', () => clearTimeout(first))
      ctx.interval('check', HEALTH_WATCH_MS, check)
      return null
    },
  }
}
