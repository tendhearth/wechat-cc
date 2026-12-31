/**
 * mw-task-reference — 管家:主人用自然语言说某件事,CC 找到是哪个任务,然后去做。
 *
 * 不新造语义:落定之后翻译成已有的规范命令(「任务 <id> 补充 …」「任务 <id> 停止」
 * 「任务 <id>」「任务 <id> 结果」),走同一个 handleWechat —— 去重键、回执、回复格式
 * 全部复用。这里只负责三件事:管家头(项目 · 标题 · 执行者 · 状态,也是下次引用的锚)、
 * 声明式焦点(20 分钟)、落不定时列选项问一句。落不定且无焦点 ⇒ next(),普通聊天照旧。
 *
 * 位置:在 transcribe-voice 之后(语音先转文字)、recall 之前(被消费的消息不付嵌入成本)。
 */
import type { InboundCtx, Middleware } from './types'
import type { Intent } from './intent'
import { makeTopicProgress, type TopicProgressDeps, type TopicDecision, type Proposal } from './topic-progress'
import { PHASE_NAME } from '../../domain/task-phase'
import { isTaskHandoffRequest, isMatterShareRequest, isTerminalAttachRequest } from '../../features/workbench'
import { isWechatTaskCommand, type WechatMessageIdentity, type WechatWorkbenchReply } from '../../features/workbench'
import { resolveTaskReference, FOCUS_TTL_MS, type TaskCandidate, type TaskJudge, type FocusState } from '../../features/workbench'
import type { QuotaState } from '../../domain/provider-quota'
import { providerDisplayName } from '../provider-display-names'
import { QUOTA_TAKEOVER_DEFAULT_REQUEST, quotaTakeoverText } from '../../features/workbench'

export interface TaskReferenceMwDeps {
  topics?: TopicProgressDeps
  handoffExecutors?(): readonly string[]
  ownerChatId(): string | null
  /** 活跃候选(进行中 / 已答复 / 排队),按 chat 给。 */
  candidates(chatId: string): TaskCandidate[]
  handleWechat(chatId: string, text: string, identity?: WechatMessageIdentity): Promise<WechatWorkbenchReply | null>
  sendMessage(chatId: string, text: string, metadata?: { source: 'workbench'; historyText: string }): Promise<unknown>
  judge?: TaskJudge
  now?(): number
  log(tag: string, line: string): void
  /** 额度止损(provider-quota.ts):这家现在还能用吗;缺席 ⇒ 不做止损。 */
  quotaExhausted?(providerId: string): QuotaState | null
  /** 额度用完时"交给谁继续";null = 没有可接的。 */
  fallbackExecutor?(providerId: string): string | null
  /** 在同一文件夹给另一位新开一件(接管)。 */
  /** fromTaskId:被接手的那件(新那件的出生地跟着它走,同工作台的额度交接)。 */
  createTask?(input: { path: string; providerId: string; text: string; fromTaskId?: string }): Promise<{ id: string }>
  /** 主人从微信点名某件事时顺手开提醒。直调服务,不走 handleWechat —— 后者按消息身份记回执,
   *  两条命令同一个 msgId 会撞成 control_conflict(评审 2026-09-16)。 */
  watchTask?(taskId: string, accountId: string): Promise<void>
  /** 额度恢复后接着做(2026-10-20):主人回「等恢复」⇒ 排一次(只试一次)。缺省 ⇒ 不提这个选项。 */
  quotaResume?(taskId: string): { ok: true; at: number } | { ok: false; error: string }
  /**
   * 「你说的是哪一件?回数字」开着 / 关了(expiresAt = null)。命令表排在管家前面,早报里「回 2」那条拍板也认裸数字 ——
   * 管家刚问过的时候,数字归管家(整合者评审 #659:不然主人回「2」被记成批准,任务那一问丢了)。缺省 ⇒ 不报。
   */
  noteChoice?(chatId: string, open: OpenChoice | null): void
}

/** 管家开着的「哪一件?回数字」:到什么时候、有几个选项(noteChoice 报给命令表)。 */
export interface OpenChoice { expiresAt: number; count: number }

const STOP_VERB = /(停止|结束|取消|别做了|不用做了)\s*[。.!！]?$/
// 只认句尾、只认短句(评审 #7):补充里提到"文件 / 看看"不是在要结果。
const RESULT_VERB = /(结果|成果|文件|下载)(了|吗|呢|啊)?\s*[?？。.!！]?$/
const STATUS_VERB = /(怎么样|怎样|进展|状态|做完|好了|完成|查看|看看|到哪)(了|吗|呢|啊)*\s*[?？。.!！]?$/
const SHORT_QUERY = 10
const BARE_CHOICE = /^\s*(\d{1,2})\s*[.。)]?\s*$/
/**
 * 这句管家真会当成选择吃掉吗:开着、没过期、是**裸数字**(同 BARE_CHOICE)、而且在 1..选项数 之内。
 * 命令表只在这时把数字让给管家(整合者评审 #659 第二轮):越界的「3」管家会判 choice-invalid 放给聊天,
 * 「2 不要」管家不认 —— 这两种让出去就丢了,得留给早报拍板那条。
 */
export function choiceTakes(text: string, open: OpenChoice | undefined, nowMs: number): boolean {
  if (!open || !(open.expiresAt > nowMs)) return false
  const m = BARE_CHOICE.exec(text)
  const n = m ? Number(m[1]) : 0
  return n >= 1 && n <= open.count
}
// 整句匹配(评审 #3):"好像还没开始做"不是"好";"交给 Claude"要带名字。
function acceptsOffer(text: string, providerId: string): boolean {
  if (BARE_ACK.test(text)) return true
  const names = [providerId, providerDisplayName(providerId)].map(n => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')
  return new RegExp(`^(?:(?:好|好的|是)[,，]?\\s*)?(?:交给|换(?:成)?)\\s*(?:${names})(?:\\s*继续)?[。.!！]?$`, 'i').test(text)
}
const NO = /^\s*(不用|不要|算了|不了|先不|先放着)\s*[。.!！]?\s*$/
const BARE_ACK = /^\s*(是|是的|好|好的|可以|行|嗯)\s*[。.!！]?\s*$/
const QUOTA_CODES = new Set(['provider_quota_exhausted', 'provider_rate_limited'])
const WAIT = /^\s*(等恢复|恢复后接着做|等额度恢复|等它恢复)(吧)?\s*[。.!！]?\s*$/
const WAIT_REFUSED: Record<string, string> = { quota_reset_too_far: '要一天以后才恢复', quota_reset_unknown: '不知道什么时候恢复', not_quota_failure: '它现在不是因为额度停下的' }
type Offer = { task: TaskCandidate; to: string; request: string; expiresAt: number }
/** 管家的只读判定结果(decide 算,mw 执行;路由阶段可以提前算好随 intent.data 带过来)。 */
export type Decision =
  | TopicDecision
  | { kind: 'takeover-yes' | 'takeover-no' | 'takeover-bare'; candidates: TaskCandidate[]; offer: Offer }
  | { kind: 'quota-wait'; candidates: TaskCandidate[]; task: TaskCandidate }
  | { kind: 'choice-invalid' | 'choice-expired'; candidates: TaskCandidate[] }
  | { kind: 'ambiguous'; candidates: TaskCandidate[]; options: TaskCandidate[]; text: string }
  | { kind: 'set_focus'; candidates: TaskCandidate[]; taskId: string }
  | { kind: 'command'; candidates: TaskCandidate[]; picked: TaskCandidate; effectiveText: string; clearChoice: boolean; topic?: Proposal }
const TAKEOVER_TTL_MS = 30 * 60_000
/** "你说的是哪一件"的作答窗口。真机 2026-09-16:主人 8 分钟后才回「2」,5 分钟窗口已过,那个「2」被当成了补充。 */
const CHOICE_TTL_MS = 30 * 60_000

export const header = (c: TaskCandidate) => `${c.project} · ${c.title} · ${providerDisplayName(c.providerId)} · ${PHASE_NAME[c.phase] ?? c.phase}`
const option = (c: TaskCandidate) => `${c.project} · ${c.title}（${providerDisplayName(c.providerId)}，${PHASE_NAME[c.phase] ?? c.phase}）`

function command(taskId: string, text: string): string {
  const t = text.trim()
  // 去掉指称本身(ASCII 项目名 / 标点)后剩下的才是"这句在说什么";短的问句才是查询。
  const core = t.replace(/[a-z0-9_./-]+/gi, '').replace(/[\s,，、·:：]/g, '')
  if (STOP_VERB.test(t)) return `任务 ${taskId} 停止`
  if (core.length <= SHORT_QUERY && RESULT_VERB.test(t)) return `任务 ${taskId} 结果`
  if (core.length <= SHORT_QUERY && STATUS_VERB.test(t)) return `任务 ${taskId}`
  return `任务 ${taskId} 补充 ${t}`
}

/** 路由阶段带来的判定:是管家的 intent 就用它;别的意图 ⇒ 放行(null);chat 里只认自己塞的 choice-invalid。 */
function routedDecision(intent: Intent): Decision | null {
  const d = intent.data as Decision | undefined
  if (intent.kind === 'task-reference') return d ?? null
  return intent.kind === 'chat' && d?.kind === 'choice-invalid' ? d : null
}

/** 管家中间件 + 同一份状态上的只读探针(路由阶段用;null = 这句不是在说任务)。 */
export type TaskReferenceMw = Middleware & { beginTurn: (ctx: InboundCtx) => void; probe: (ctx: InboundCtx) => Promise<Intent | null>; clearFocus: (chatId: string) => void }

export function makeMwTaskReference(deps: TaskReferenceMwDeps): TaskReferenceMw {
  const now = deps.now ?? Date.now
  const topics = deps.topics && makeTopicProgress(deps.topics, now)
  const focus = new Map<string, FocusState>()
  const pending = new Map<string, { options: TaskCandidate[]; text: string; expiresAt: number }>()
  /** 主人从微信点过名的任务:第一次顺手开提醒(每进程每件一次),失败/完成才到得了手机。 */
  const watched = new Set<string>()
  /** 已经问过"交给 X 继续?"、等主人一个字的接管。 */
  const takeover = new Map<string, { task: TaskCandidate; to: string; request: string; expiresAt: number }>()
  /** 上一句问过「等恢复?」:哪一件、到什么时候还算数。 */
  const waitOffer = new Map<string, { task: TaskCandidate; expiresAt: number }>()
  /** 已接管:源任务 → 新任务(评审 #4:不落账就会重开、焦点还留在死任务上)。 */
  const takenOver = new Map<string, TaskCandidate>()

  const minutesLeft = (q: QuotaState) => Math.max(1, Math.ceil((q.resetAt - now()) / 60_000))
  const providerName = (id: string) => providerDisplayName(id)
  async function offerTakeover(chatId: string, task: TaskCandidate, q: QuotaState, request: string): Promise<void> {
    const already = takenOver.get(task.id)
    if (already) {
      setFocus(chatId, already.id)
      await deps.sendMessage(chatId, `这件已经交给 ${providerName(already.providerId)} 了（任务 ${already.id}），接下来默认说它。`)
      return
    }
    const to = deps.fallbackExecutor?.(task.providerId) ?? null
    const wait = deps.quotaResume ? '回「等恢复」,额度恢复后我自己接着做(只试一次)。' : ''
    if (deps.quotaResume) waitOffer.set(chatId, { task, expiresAt: now() + TAKEOVER_TTL_MS })
    const reason = q.kind === 'quota' ? `${providerName(task.providerId)} 的额度已用完（约 ${minutesLeft(q)} 分钟后恢复）` : `${providerName(task.providerId)} 暂时限流（约 ${minutesLeft(q)} 分钟）`
    if (!to || !deps.createTask) {
      takeover.delete(chatId)
      await deps.sendMessage(chatId, `${header(task)}\n${reason}，这一轮没送出去。现在没有可以接手的执行者，${wait || '等它恢复后再说一次就行。'}`)
      return
    }
    takeover.set(chatId, { task, to, request, expiresAt: now() + TAKEOVER_TTL_MS })
    await deps.sendMessage(chatId, `${header(task)}\n${reason}，这一轮没送出去。\n交给 ${providerName(to)} 继续？回「是」我就把这件事交给它；回「不用」就先放着。${wait ? `\n或者${wait}` : ''}`)
  }
  async function doTakeover(chatId: string, t: { task: TaskCandidate; to: string; request: string }): Promise<void> {
    const text = quotaTakeoverText(t.task.providerId, t.task.title, t.request)
    const created = await deps.createTask!({ path: t.task.path, providerId: t.to, text, fromTaskId: t.task.id })
    const next: TaskCandidate = { ...t.task, id: created.id, providerId: t.to, phase: 'queued', updatedAt: now(), error: null }
    takenOver.set(t.task.id, next)
    setFocus(chatId, next.id)
    deps.log('WORKBENCH', `quota takeover ${t.task.id} → ${t.to} ${created.id}`)
    await deps.sendMessage(chatId, `${header(next)}\n已交给 ${providerName(t.to)}，新任务 ${created.id}。接下来默认说这件。`)
  }

  const currentFocus = (chatId: string): FocusState | null => {
    const f = focus.get(chatId)
    if (!f) return null
    if (f.expiresAt <= now()) { focus.delete(chatId); return null }
    return f
  }
  /** 设焦点;返回是否是"新的"(此前没有或指向别件)—— 只在那时回显一句。 */
  const setFocus = (chatId: string, taskId: string): boolean => {
    const prev = currentFocus(chatId)
    focus.set(chatId, { taskId, expiresAt: now() + FOCUS_TTL_MS })
    return !prev || prev.taskId !== taskId
  }

  /**
   * 只读判定:这条消息会被管家怎么处理。不改 takeover / pending / focus 三张表,不发消息,
   * 便宜模型最多问一次(结果随 intent.data 带给中间件本体复用)。null = 不是在说任务,放行。
   */
  const decide = async (ctx: InboundCtx): Promise<Decision | null> => {
    const msg = ctx.msg
    const text = (msg.text ?? '').trim()
    const owner = deps.ownerChatId()
    if (!owner || msg.chatId !== owner || !text || isWechatTaskCommand(text)) return null
    const topic = topics?.probe(ctx)
    if (topic) return topic
    // 刚接管出来的新任务在服务列表刷新前也得能被指到。
    const listed = deps.candidates(msg.chatId)
    const candidates = [...listed, ...[...takenOver.values()].filter(c => !listed.some(x => x.id === c.id))]
    if (!candidates.length) {
      // 候选没了,开着的那一问也就答不成了:别让命令表还替它让 30 分钟的数字(评审 #659 第二轮)。
      if (pending.has(msg.chatId)) deps.noteChoice?.(msg.chatId, null)
      return null
    }
    // 上一句问了"交给 X 继续?",这句回了一个字。
    const offer = takeover.get(msg.chatId)
    const offerLive = !!offer && offer.expiresAt > now()
    const wo = waitOffer.get(msg.chatId)
    if (WAIT.test(text) && deps.quotaResume) {
      if (wo && wo.expiresAt > now()) return { kind: 'quota-wait', candidates, task: wo.task }
      const recent = candidates.filter(c => QUOTA_CODES.has(c.error ?? '') && c.updatedAt >= now() - TAKEOVER_TTL_MS && !takenOver.has(c.id))
      if (recent.length === 1) return { kind: 'quota-wait', candidates, task: recent[0]! }
    }
    if (offerLive) {
      if (acceptsOffer(text, offer!.to)) return { kind: 'takeover-yes', candidates, offer: offer! }
      if (NO.test(text)) return { kind: 'takeover-no', candidates, offer: offer! }
    }
    if (isTaskHandoffRequest(text, deps.handoffExecutors?.())) return null
    // 分享这件事 / 关掉分享链接:是对 CC 说的(它调 matter_share,开链接要主人确认),不是给执行者的补充。
    if (isMatterShareRequest(text) || isTerminalAttachRequest(text)) return null
    // 通知里说过"回「是」":没有待确认的接管,但恰好只有一件近期因额度失败的任务 ⇒ 「是」就是它。
    if (!offerLive && BARE_ACK.test(text) && deps.createTask) {
      const recent = candidates.filter(c => QUOTA_CODES.has(c.error ?? '') && c.updatedAt >= now() - TAKEOVER_TTL_MS && !takenOver.has(c.id))
      const to = recent.length === 1 ? deps.fallbackExecutor?.(recent[0]!.providerId) ?? null : null
      if (recent.length === 1 && to) return { kind: 'takeover-bare', candidates, offer: { task: recent[0]!, to, request: QUOTA_TAKEOVER_DEFAULT_REQUEST, expiresAt: now() } }
    }
    // 一个孤零零的「是 / 不用」不是任何任务的要求:没有在等它的问题就当普通聊天。
    if (BARE_ACK.test(text) || NO.test(text)) return null
    // 上一句问了"哪一件",这句回了个数字。
    const ask = pending.get(msg.chatId)
    const choice = ask && ask.expiresAt > now() ? BARE_CHOICE.exec(text) : null
    if (ask && choice) {
      const idx = Number(choice[1]) - 1
      const picked = idx >= 0 && idx < ask.options.length ? ask.options[idx]! : null
      return picked ? { kind: 'command', candidates, picked, effectiveText: ask.text, clearChoice: true } : { kind: 'choice-invalid', candidates }
    }
    if (BARE_CHOICE.test(text)) return ask ? { kind: 'choice-expired', candidates } : null
    const r = await resolveTaskReference({ text, quotedText: msg.quote?.text ?? null, focus: currentFocus(msg.chatId), nowMs: now(), candidates, handoffExecutors: deps.handoffExecutors?.(), judge: deps.judge })
    if (r.kind === 'none') return null
    if (r.kind === 'ambiguous') return { kind: 'ambiguous', candidates, options: r.options, text }
    if (r.kind === 'set_focus') return { kind: 'set_focus', candidates, taskId: r.taskId }
    return { kind: 'command', candidates, picked: candidates.find(x => x.id === r.taskId)!, effectiveText: text, clearChoice: false }
  }

  const mw: TaskReferenceMw = async (ctx, next) => {
    const msg = ctx.msg
    const text = (msg.text ?? '').trim()
    if (ctx.intent === undefined) mw.beginTurn(ctx)
    // 路由阶段已经判过(同一条消息)就直接用 —— 判成别的意图也算判过(放行),便宜模型不问第二遍。
    // 真机 09-17:没有这一句时每条闲聊都要等两次 judge 超时(3s × 2)才进对话。
    const d = ctx.intent === undefined ? await decide(ctx) : routedDecision(ctx.intent)
    if (!d) { await next(); return }
    const replyToOwner = async (body: string, historyText?: string) => {
      const sent = await deps.sendMessage(msg.chatId, body,
        ...(historyText === undefined ? [] : [{ source: 'workbench' as const, historyText }]))
      if (sent && typeof sent === 'object' && 'error' in sent && sent.error) throw Error('workbench_reply_failed')
    }
    const identity: WechatMessageIdentity = { accountId: msg.accountId, userId: msg.userId, msgId: msg.msgId, createTimeMs: msg.createTimeMs }
    ctx.consumedBy = 'workbench'
    if (d.kind === 'topic-status' || d.kind === 'topic-terminal') {
      if (!topics || msg.chatId !== deps.ownerChatId()) return
      focus.delete(msg.chatId)
      pending.delete(msg.chatId)
      takeover.delete(msg.chatId)
      waitOffer.delete(msg.chatId)
      deps.noteChoice?.(msg.chatId, null)
      const reply = d.kind === 'topic-status' ? d.message : await topics.resumeTerminal(ctx, d.action)
      await replyToOwner(reply)
      if (d.kind === 'topic-status') topics.published(ctx, d.offer)
      return
    }
    if (d.kind === 'quota-wait') {
      takeover.delete(msg.chatId); waitOffer.delete(msg.chatId)
      const r = deps.quotaResume!(d.task.id)
      const at = r.ok ? new Date(r.at).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false }) : ''
      await deps.sendMessage(msg.chatId, r.ok
        ? `${header(d.task)}\n好,约 ${at} 额度恢复,我到时候接着做(只试一次;没接上会告诉你,不会反复试)。`
        : `${header(d.task)}\n这件现在排不了(${WAIT_REFUSED[r.error] ?? r.error}),等它恢复后再说一声就行。`)
      return
    }
    if (d.kind === 'takeover-yes') { takeover.delete(msg.chatId); waitOffer.delete(msg.chatId); await doTakeover(msg.chatId, d.offer); return }
    if (d.kind === 'takeover-no') { takeover.delete(msg.chatId); waitOffer.delete(msg.chatId); await deps.sendMessage(msg.chatId, '好，先放着。等额度恢复再说一声就行。'); return }
    if (d.kind === 'takeover-bare') { await doTakeover(msg.chatId, d.offer); return }
    if (d.kind === 'choice-invalid') { pending.delete(msg.chatId); deps.noteChoice?.(msg.chatId, null); ctx.consumedBy = undefined; await next(); return }
    if (d.kind === 'choice-expired') { pending.delete(msg.chatId); deps.noteChoice?.(msg.chatId, null); await deps.sendMessage(msg.chatId, '刚才那个选择已经过期了。你指的是哪件事？说项目名或标题就行。'); return }
    if (d.kind === 'ambiguous') {
      pending.set(msg.chatId, { options: d.options, text: d.text, expiresAt: now() + CHOICE_TTL_MS })
      deps.noteChoice?.(msg.chatId, { expiresAt: now() + CHOICE_TTL_MS, count: d.options.length })
      await deps.sendMessage(msg.chatId, '你说的是哪一件？\n' + d.options.map((c, i) => `${i + 1}. ${option(c)}`).join('\n') + '\n回数字选择。')
      return
    }
    if (d.kind === 'set_focus') {
      const c = d.candidates.find(x => x.id === d.taskId)!
      setFocus(msg.chatId, c.id)
      await deps.sendMessage(msg.chatId, `好，接下来默认说「${c.project} · ${c.title}」（20 分钟内）。`)
      return
    }
    if (d.kind !== 'command') return
    const picked = d.picked, effectiveText = d.effectiveText
    if (d.clearChoice) { pending.delete(msg.chatId); deps.noteChoice?.(msg.chatId, null) }
    // 过期的 takeover 邀请顺手清掉(原逻辑在判定时清,现在判定是只读的,挪到这里)。
    const stale = takeover.get(msg.chatId); if (stale && stale.expiresAt <= now()) takeover.delete(msg.chatId)

    const topicCurrent = () => !d.topic || (msg.chatId === deps.ownerChatId() && topics?.valid(ctx, d.topic))
    if (!topicCurrent()) { await replyToOwner(topics!.again); return }
    const q = deps.quotaExhausted?.(picked.providerId) ?? null
    if (q) { setFocus(msg.chatId, picked.id); await offerTakeover(msg.chatId, picked, q, effectiveText); return }
    const cmd = command(picked.id, effectiveText)
    if (!watched.has(picked.id) && deps.watchTask) {
      watched.add(picked.id)
      try { await deps.watchTask(picked.id, msg.accountId) } catch { /* 提醒开不开不挡主要动作 */ }
    }
    if (msg.answerRoute) {
      if (msg.answerRoute.state !== 'pending') return
      if (msg.answerRoute.target.kind !== 'matter' || msg.answerRoute.target.matterId !== picked.id) {
        // watchTask 等待期间主人纠正了目标；原句交回共用对话出口，不能继续投旧事。
        ctx.target = msg.answerRoute.target
        msg.answerTarget = Object.freeze({ ...ctx.target, requestId: msg.answerRoute.requestId })
        msg.text = d.topic ? text : effectiveText
        ctx.intent = { kind: 'chat' }
        ctx.consumedBy = undefined
        await next()
        return
      }
    }
    if (!topicCurrent()) { await replyToOwner(topics!.again); return }
    const fresh = setFocus(msg.chatId, picked.id)
    if (msg.answerRoute) {
      // 旧工作台口没有独立的执行者接收确认，保守记「已提交」，不冒充送达。
      msg.answerRoute.state = 'submitted'
    }
    const reply = await deps.handleWechat(msg.chatId, cmd, identity)
    if (reply !== null && typeof reply === 'object' && reply.kind === 'artifact_delivered') return
    const card = typeof reply === 'object' ? reply?.card : undefined
    const lines = [header(picked), typeof reply === 'string' ? reply : '任务控制仅对已绑定的主人开放。']
    if (fresh) lines.push('（接下来默认说这件，20 分钟内。）')
    deps.log('WORKBENCH', `task reference task=${picked.id} action=${cmd.startsWith(`任务 ${picked.id} 补充 `) ? 'supplement' : 'control'}`)
    await replyToOwner(card?.text ?? lines.join('\n'), card?.historyText)
  }
  // choice-invalid 是唯一"判定说是、执行却放行"的分支(数字越界):路由阶段算作 chat,但判定照带,本体好把待选清掉。
  mw.beginTurn = ctx => { if (ctx.msg.chatId === deps.ownerChatId()) topics?.beginTurn(ctx) }
  mw.probe = async ctx => { const d = await decide(ctx); return d ? { kind: d.kind === 'choice-invalid' ? 'chat' : 'task-reference', data: d } : null }
  mw.clearFocus = chatId => {
    if (chatId === deps.ownerChatId()) topics?.clear()
    focus.delete(chatId); pending.delete(chatId); takeover.delete(chatId); waitOffer.delete(chatId)
    deps.noteChoice?.(chatId, null)
  }
  return mw
}
