/**
 * CC 自查的规则(2026-12-25)。「CC 现在怎么样」要主人自己打开才看得见;这里判的是**该主动说一句**的那几种变差。
 *
 * 门槛按主脑 12-11 → 12-25 的真记录每 6 小时回放一次定的:两周说 5 句,都是真毛病 —— 后台模型一个字没答(12-11)、
 * 停用的 Claude 每半小时自检一次(12-12)、记忆整理(12-13,实际 12-24 才有人发现)、信(12-18)、回话慢(12-21)。
 * 头一版「好了一天就清掉」同一件事说了七遍,两周近二十句 —— 说多了就没人看,所以隔一周没再出现才算好。
 *
 * 全是确定的规则,不调模型 —— 检查的人不能靠被检查的东西。纯函数,I/O 在 daemon/health-watch。
 */
import type { RepeatedFailure } from './repeated-failures'

const HOUR = 3_600_000
/** 等这么久才开口算慢(正常约 6 秒)。 */
export const SLOW_FIRST_MS = 45_000
const SLOW_LAST = 5, SLOW_MIN = 3
/** 固定的事连着几次没做成才说:一两次多半是一时的。 */
export const ACT_FAILS = 3
export const REPEAT_DAYS = 3, REPEAT_PER_DAY = 10
/** 最近这么久里没再出现 ⇒ 多半已经修好了,不说。 */
export const REPEAT_STILL_MS = 6 * HOUR
/** 只看这么久以内的;更早的事过去了。 */
export const WATCH_RECENT_MS = 7 * 24 * HOUR
/** 这一项多久没再出现才算好了、再坏要重新说(在门槛上下跳的,不能跳一次说一遍)。 */
export const CLEAR_AFTER_MS = 7 * 24 * HOUR
/** 状态页只列这么久以内还在的。 */
export const SHOW_FOR_MS = 24 * HOUR
/** 日志里不看的标签:微信不让主动发是平台的限制,「CC 现在怎么样」有专门一行说它和怎么恢复。 */
export const IGNORED_TAGS: ReadonlySet<string> = new Set(['HEALTH_WATCH', 'FALLBACK_REPLY_FAIL', 'RETRY_FAIL', 'CLI_PUSH', 'SPEECH'])
/** 一次最多说几条反复的错误,多半是同一个原因。 */
const MAX_REPEATS = 3
/** 认不出的错误给主人看多长;记账的键也按这么长,不然同一句话会说两遍。 */
const REPEAT_SHOWN = 60

/** 不算没做成:没有值得带回来的、网络没保护所以不做、主人改过所以不敢写。 */
const NOT_A_FAULT = new Set(['nothing_sent', 'network_unprotected', 'owner_edited'])

export interface WatchInputs {
  now: number
  /** 主人的对话,新的在前:多久才开口。 */
  turns: ReadonlyArray<{ at: number; firstMs: number }>
  /** CC 固定做的事,各自新的在前。 */
  acts: ReadonlyArray<{ who: string; title: string; runs: ReadonlyArray<{ at: number; status: string; errorCode: string | null }> }>
  /** 最近 24 小时排队排到过期、始终没送到主人手里的话(种类的中文名)。 */
  undelivered: readonly string[]
  repeated: readonly RepeatedFailure[]
}
export interface Finding { key: string; text: string }

/** 认得的错误换成人话;认不出的给标签和那句话(已经抹掉了人和数字)。 */
const REPEAT_NAMES: Record<string, string> = {
  EVAL_FALLBACK: '后台整理时模型没给出答案，换了一个重来',
  CLI_UPGRADE: '外部 CLI 升级后的自检没过',
}

export function judgeHealth(i: WatchInputs): Finding[] {
  const out: Finding[] = []
  const recent = (at: number) => i.now - at <= WATCH_RECENT_MS

  const turns = i.turns.filter(t => recent(t.at)).slice(0, SLOW_LAST)
  const slow = turns.filter(t => t.firstMs >= SLOW_FIRST_MS)
  if (slow.length >= SLOW_MIN) {
    const worst = Math.round(Math.max(...slow.map(t => t.firstMs)) / 1000)
    out.push({ key: 'slow_replies', text: `回你话变慢了：最近 ${turns.length} 次里有 ${slow.length} 次等了 ${SLOW_FIRST_MS / 1000} 秒以上才开口，最久 ${worst} 秒` })
  }

  for (const a of i.acts) {
    const runs = a.runs.filter(r => r.status !== 'running' && !(r.errorCode && NOT_A_FAULT.has(r.errorCode)))
    // 中断(重启打断)既不算做成也不算没做成:跳过,不清零。新旧也只按判得出成败的那次算 —— 不然今天一次中断会把一个月前的失败翻出来。
    const judged = runs.filter(r => r.status !== 'interrupted')
    if (!judged.length || !recent(judged[0]!.at)) continue
    const ok = judged.findIndex(r => r.status === 'completed')
    const failed = ok === -1 ? judged.length : ok
    if (failed >= ACT_FAILS) out.push({ key: `act:${a.who}`, text: `${a.title}连着 ${failed} 次没做成` })
  }

  if (i.undelivered.length) {
    const kinds = [...new Set(i.undelivered)]
    out.push({ key: 'undelivered', text: `最近一天有 ${i.undelivered.length} 句话没送到你手里（${kinds.slice(0, 3).join('、')}${kinds.length > 3 ? '等' : ''}）` })
  }

  const named = new Set<string>()
  for (const r of i.repeated) {
    if (named.size >= MAX_REPEATS) break
    if (i.now - r.lastAt > REPEAT_STILL_MS) continue
    const name = REPEAT_NAMES[r.tag] ?? `日志里同一个错误反复出现（${r.tag}：${r.signature.slice(0, REPEAT_SHOWN)}）`
    if (named.has(name)) continue
    named.add(name)
    out.push({ key: `repeat:${name}`, text: `${name}，连着 ${r.perDay.length} 天、每天至少 ${Math.min(...r.perDay)} 次` })
  }
  return out
}

/** 记着的一项:text 是最近一次的说法;toldAt = 上次说出去(或排上队)的时刻。 */
export interface ActiveFinding { text: string; since: number; lastSeen: number; toldAt: number }
/** expiryHandled:处理过的最近一条「那句话排到过期」的时刻,同一条不处理两遍。 */
export interface WatchState { active: Record<string, ActiveFinding>; expiryHandled?: number }

/**
 * 这一次该说哪几条、记成什么样。每一项**只说一次**,直到它好了(一周没再出现)又坏;
 * 唯一的例外:那句排队排到过期、主人根本没收到 ⇒ 那一句里的几项再说一次(别的句子里说过的不动)。
 * lost.at = 各条过期的时刻,lost.keptMs = 一句话最多排多久 ⇒ 过期的是 at - keptMs 之前最近说的那一批。
 */
export function stepWatch(prev: WatchState, findings: readonly Finding[], now: number, lost: { at: readonly number[]; keptMs: number } = { at: [], keptMs: 0 }): { state: WatchState; tell: string[] } {
  const active: Record<string, ActiveFinding> = {}
  const tell: string[] = []
  for (const [key, a] of Object.entries(prev.active)) if (now - a.lastSeen < CLEAR_AFTER_MS) active[key] = a
  const lostBatches = new Set<number>()
  let expiryHandled = prev.expiryHandled
  for (const at of lost.at) {
    if (at <= (prev.expiryHandled ?? 0)) continue
    lostBatches.add(Math.max(...Object.values(active).map(a => a.toldAt).filter(t => t <= at - lost.keptMs)))
    expiryHandled = Math.max(expiryHandled ?? 0, at)
  }
  for (const f of findings) {
    const was = active[f.key]
    const unheard = was !== undefined && lostBatches.has(was.toldAt)
    if (!was || unheard) tell.push(f.text)
    active[f.key] = { text: f.text, since: was?.since ?? now, lastSeen: now, toldAt: !was || unheard ? now : was.toldAt }
  }
  return { state: { active, ...(expiryHandled ? { expiryHandled } : {}) }, tell }
}

export function watchMessage(tell: readonly string[]): string {
  return ['我自查了一下，有几样比平时差：', ...tell.map(t => `· ${t}`), '同一件事我只说这一次，好没好可以在电脑上的「CC 现在怎么样」里看。'].join('\n')
}
