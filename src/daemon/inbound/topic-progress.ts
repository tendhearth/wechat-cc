import { createHash } from 'node:crypto'
import type { ProgressStateT } from '@wechat-cc/protocol'
import type { TopicSnapshot } from '../../ports/places'
import type { CliPhoneActions } from '../../features/terminal'
import type { TaskCandidate } from '../../features/workbench'
import type { InboundCtx } from './types'

export interface TopicProgressDeps {
  find(name: string): TopicSnapshot[]
  task(id: string): (TaskCandidate & { restartRequired?: boolean }) | null
  say?: CliPhoneActions['say']
}

const ACCEPT = /^(?:好(?:的)?[，,。]?\s*)?(?:继续(?:做)?|接着做)(?:吧)?[。!！.]?$/
const ASK = /^(?:看看|看下|说说)?\s*(.{1,100}?)(?:的)?[，,]?\s*(?:现在|最近|目前)?(?:有什么进展|进[展度](?:怎么样|如何|到哪(?:一?步)?)?|(?:做得)?怎么样|(?:做)?到哪(?:一?步)?|下一步(?:呢|该?做什么|怎么做|怎么办|是什么)?)(?:了|呢|啊)?[。？！?!.]?$/u
const TTL = 5 * 60_000
const AGAIN = '刚才的进展需要重新确认。请再问一次话题进展，我会先核对要接着做的那一件。'
const oneLine = (s: string, n = 60) => {
  const chars = Array.from(s.trim().replace(/\s+/g, ' '))
  return chars.length <= n ? chars.join('') : chars.slice(0, n).join('') + '…'
}

// 发回原任务的只有这几种固定意图。小结、记忆、任务标题只给主人读，不能成为新的指令。
const nextSteps: Partial<Record<ProgressStateT, string>> = {
  failed: '先排查上次没做成的原因，再修复并验证',
  checkFailed: '先排查上次指定检查没通过的原因，再修复并重跑原检查',
  interrupted: '先核对中断前做到哪一步，再完成剩下的部分并验证',
  reported: '先核对上轮回报和原要求，只补齐未完成的部分并验证',
}

function proposal(row: TopicSnapshot, deps: TopicProgressDeps) {
  const p = row.place, g = p.progress
  if (!g || !p.line || p.waiting || p.opensTopic || g.blocked > 1) return
  const step = nextSteps[g.state]
  if (!step || (g.state === 'reported' && (g.active || p.moving))) return
  const { kind, id } = g.target
  const task = kind === 'matter' && /^[0-9a-f]{8}$/i.test(id) && p.matterIds.includes(id) ? deps.task(id) : null
  if (kind === 'matter') {
    if (!task || task.id !== id || !['failed', 'interrupted', 'replied'].includes(task.phase)) return
  } else if (!deps.say || !row.terminal?.canResume || !p.sessionIds.includes(id) || g.state !== 'reported') return
  // 任务认它自己的时间：有新动静，工作台每条事件都会推进它。g.at 不行，matter-activity 会在收尾 5 秒后
  // 补记一次「刚有动静」，那时什么都没变，主人的「好，继续」却会被当成过期（2026-12-28）。
  const changedAt = task ? task.updatedAt : g.at
  const revision = createHash('sha256').update(JSON.stringify([p.key, p.name, p.line, g.state, changedAt, kind, id, task?.providerId, task?.phase,
    row.report, row.decision, row.commitment, row.terminal?.code, g.active, g.other])).digest('hex')
  const text = `请接着原任务，${step}。沿用已确认的要求，避免重复操作。需要新的决定或权限时先停下来问我。请说明实际检查了什么、还有什么没验证。`
  return { name: p.name, revision, step, task, text, target: g.target, restartRequired: task?.restartRequired }
}
export type Proposal = NonNullable<ReturnType<typeof proposal>>
type Offer = { name: string; revision: string; until: number }
export type TopicDecision =
  | { kind: 'topic-status'; message: string; offer?: Offer }
  | { kind: 'topic-terminal'; action: Proposal }
  | { kind: 'command'; candidates: TaskCandidate[]; picked: TaskCandidate; effectiveText: string; clearChoice: false; topic: Proposal }

function describe(row: TopicSnapshot, action?: Proposal) {
  const p = row.place, g = p.progress
  const label = oneLine(p.name, 40)
  const subject = oneLine(p.line ?? '')
  const source = g?.target.kind === 'matter' ? `任务 ${g.target.id}` : row.terminal ? `会话 ${row.terminal.code}` : ''
  const lines = [g ? `${label} · ${subject}（${g.summary}）` : `${label} · ${subject || '还没有可核实的进展'}`]
  if (row.report && row.report !== p.line) lines.push(`执行者回报「${oneLine(row.report, 96)}」`)
  if (g?.state === 'reported') lines.push('我这里没有本轮的检查结果。')
  if (g?.other) lines.push(`另外，${oneLine(g.other.line, 32)}（${g.other.summary}）。`)
  const others = (g?.active ?? 0) - (g?.state === 'working' || g?.state === 'queued' || g?.state === 'stopping' ? 1 : 0)
  if (others > 0) lines.push(`另有 ${others} 件在做。`)
  if (row.decision && row.decision !== p.line) lines.push(`之前定下的是「${oneLine(row.decision)}」。`)
  if (row.commitment && row.commitment !== p.line) lines.push(`还记着要做「${oneLine(row.commitment)}」。`)
  if (p.waiting) lines.push('先打开原请求看全再决定。')
  else if (g && g.blocked > 1) lines.push(`有 ${g.blocked} 件需要查看，请先点名要接着做的那一件。`)
  else if (action?.restartRequired) lines.push('原会话暂时接不上。请在桌面查看此前记录，再确认是否重新开始。')
  else if (action) lines.push(`建议${action.step}。回「好，继续」，我就接着做这件。`)
  else if (g) lines.push(g.next + '。')
  else lines.push('可以打开话题核对记录。')
  if (source) lines.push(source)
  return lines.join('\n')
}

/** 只有刚刚提议过的那一轮可以接受。探针不消费邀请，发出前再读一次原始事实。 */
export function makeTopicProgress(deps: TopicProgressDeps, now: () => number) {
  type Turn = { source: string; offer?: Offer; guard?: boolean; prior?: Offer; interrupted?: boolean }
  let latest: Turn | undefined
  const turns = new WeakMap<InboundCtx, Turn>()
  const key = (ctx: InboundCtx) => JSON.stringify([ctx.msg.chatId, ctx.msg.accountId, ctx.origin === undefined ? 'wechat' : ctx.origin])
  const direct = (ctx: InboundCtx) => ctx.msg.userId === ctx.msg.chatId && ctx.msg.wechatChatType !== 'group'
    && !ctx.msg.quote && !ctx.msg.attachments?.length && ctx.msg.msgType === 'text'
  const current = (ctx: InboundCtx) => turns.get(ctx) === latest
  function beginTurn(ctx: InboundCtx) {
    if (turns.has(ctx)) return
    const source = key(ctx), last = latest
    const accepts = direct(ctx) && ACCEPT.test((ctx.msg.text ?? '').trim())
    const turn: Turn = {
      source, prior: accepts && source === last?.source ? last.offer : undefined,
      interrupted: accepts && (last?.guard || !!last?.offer && last.source !== source),
      // 拦一次紧跟的重复确认，或另一条命令后对旧建议的迟来确认。
      guard: !!last?.offer,
    }
    turns.set(ctx, turn)
    latest = turn
  }
  function live(ctx: InboundCtx) {
    const offer = turns.get(ctx)?.prior
    if (!offer || !current(ctx) || now() >= offer.until) return
    const matches = deps.find(offer.name)
    const p = matches.length === 1 ? proposal(matches[0]!, deps) : undefined
    return p?.revision === offer.revision && !p.restartRequired ? p : undefined
  }
  function valid(ctx: InboundCtx, action: Proposal) {
    try { return live(ctx)?.revision === action.revision } catch { return false }
  }
  function probe(ctx: InboundCtx): TopicDecision | null {
    if (!direct(ctx)) return null
    const text = (ctx.msg.text ?? '').trim()
    const turn = turns.get(ctx)
    if (ACCEPT.test(text) && (turn?.prior || turn?.interrupted)) {
      let action: Proposal | undefined
      try { action = live(ctx) } catch { /* 读失败不能退给焦点或模型。 */ }
      if (!action) return { kind: 'topic-status', message: AGAIN }
      if (action.task) return { kind: 'command', picked: action.task, candidates: [action.task], effectiveText: action.text, clearChoice: false, topic: action }
      return { kind: 'topic-terminal', action }
    }
    const name = ASK.exec(text)?.[1]?.trim().replace(/^「(.+)」$/, '$1')
    if (!name) return null
    try {
      const matches = deps.find(name)
      if (!matches.length) return null
      if (matches.length > 1) return { kind: 'topic-status', message: `有 ${matches.length} 个话题都叫「${oneLine(name)}」，请说具体的任务名或打开对应的话题。` }
      const row = matches[0]!
      const action = proposal(row, deps)
      return { kind: 'topic-status', message: describe(row, action),
        ...(action && !action.restartRequired ? { offer: { name: action.name, revision: action.revision, until: now() + TTL } } : {}) }
    } catch { return { kind: 'topic-status', message: '这会儿读不到话题进展，请稍后再问。' } }
  }
  function published(ctx: InboundCtx, offer?: Offer) {
    const turn = turns.get(ctx)
    if (!turn || !current(ctx)) return
    turn.offer = offer
    turn.guard = !offer
  }
  async function resumeTerminal(ctx: InboundCtx, action: Proposal) {
    if (!valid(ctx, action) || !deps.say || action.target.kind !== 'terminal') return AGAIN
    const result = await deps.say(action.target.id, action.text)
    if (result.ok) return result.say_id ? '正在发送到原会话。' : '已提交给原会话，等它回报。'
    if (result.error === 'cli_session_busy') return '原会话还在忙，这句没送出。'
    if (result.error === 'cli_computer_offline') return '原会话在另一台电脑上，那台现在没连上，这句没送出。'
    if (result.error === 'cli_session_remote') return '原会话在另一台电脑上，这句没送出。请打开原会话继续。'
    return '这句没送出，请打开原会话确认它还能接着做。'
  }
  return { beginTurn, probe, valid, published, resumeTerminal, again: AGAIN, clear: () => { latest = undefined } }
}
