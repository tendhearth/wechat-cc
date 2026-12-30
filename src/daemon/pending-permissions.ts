import type { PermissionDecision as ExplicitDecision } from '../ports/workbench'
import { createHash } from 'node:crypto'
import { permissionReason } from '../domain/permission-denial'
import { hasWechatPermissionHeader, WECHAT_PERMISSION_INCOMPLETE } from '../domain/workbench/wechat-permission-header'
import { MAX_TEXT_CHUNK } from '../lib/config'

export type PermissionDecision = 'allow' | 'deny' | 'timeout' | 'undelivered'
export interface WechatPermissionCard { readonly text: string; readonly marker: string; readonly complete: boolean; readonly historyText: string }

/** Desktop-facing description of a pending permission ask (CC 桌宠 Phase B). */
export interface PendingPermissionMeta { chatId: string; prompt: string; taskId?: string; canAllowTask?: boolean; rememberRule?: string; canDenyWithReason?: boolean; scripts?: import('../ports/workbench').PermissionScript[] }

/** 登记处的留痕口(构造参数):开卡写一行、了结删一行 —— 实现在 pending-cards.ts(v91 pending_cards)。 */
export interface PendingCardJournal {
  opened(hash: string, meta: PendingPermissionMeta, createdAt: number, expiresAt: number): void
  settled(hash: string): void
}

/** Row shape returned by PendingPermissions.list(). */
/** `code` 是主人在微信里回的两位数(01–99,滚动分配);`hash` 是调用方的原 id,桌面卡片与 hook 轮询仍用它。 */
export interface PendingPermissionView extends Omit<PendingPermissionMeta, 'chatId' | 'prompt'> { hash: string; code: string; chatId: string; prompt: string; since: string; expires_at: string }

interface Entry {
  wechatCard?: WechatPermissionCard
  wechatReminder?: string
  wechatDelivery?: Set<string>
  wechatRevealReplies?: Map<string, boolean>
  wechatRevealsInFlight: number
  onWechatRevealsFinished?: () => void
  legacyWechatCard?: ReturnType<typeof renderLegacyWechatCard>
  /** 工作台使用运行权限的时钟;null = 网络暂停、停表。 */
  deadline?: () => number | null
  onAllowTask?: () => boolean
  onDecision?: (decision: ExplicitDecision, reason?: string) => boolean | string
  consuming?: boolean
  resolve: (d: PermissionDecision) => void
  expiresAt: number
  registeredAt: number
  meta: PendingPermissionMeta | null
  code: string
}

/** 明确引用旧批准卡时不能退回到“当前唯一待批”。 */
export function isPermissionCardQuote(quoted: string): boolean {
  return hasLegacyWechatHeader(quoted) || /「[yn]\s*(?:[0-9]{2}|[a-z0-9]{5})」|\[approval:[a-z0-9]{5}\]|^(?:Claude|OpenAI|Gemini) wants to run\b/im.test(quoted)
}

const legacyWechatHeader = '待批：权限请求'
const legacyWechatMarker = /^待批：权限请求 · 〔请求 ([a-f0-9]{16})〕$/
const legacyWechatReplyLine = /^(?:回「y」放行、「n」拒绝;同时有几条待批时带码:「y [0-9]{2}」。|回「y [a-z0-9]+」放行、「n [a-z0-9]+」拒绝;|看完回「y [a-z0-9]+」就批。|拒绝请回「n [a-z0-9]+」。)/m
// 微信的短引用标题可能把卡头和正文首行拼在一起。
const legacyCodexHeader = /^Codex 想(?:执行命令|改文件|调用 mcp__\S+__\S+)[:：]/m

function hasLegacyWechatHeader(text: string): boolean {
  return text.trimStart().startsWith(legacyWechatHeader)
}

export function summarizeApprovalQuote(text: string): string | undefined {
  if (hasLegacyWechatHeader(text)) {
    const marker = legacyWechatMarker.exec(text.trimStart().split(/\r?\n/)[0]!.trim())?.[1]
    return summarizedWorkbenchQuote({ marker })
  }
  const workbench = classifyWorkbenchQuote(text)
  if (workbench) return summarizedWorkbenchQuote(workbench)
  // 已发出的旧卡和被截掉卡头的引用仍可能带着正文。
  if (legacyWechatReplyLine.test(text) || legacyCodexHeader.test(text) ||
      /^(?:✋ .* 等你批准 · |(?:Claude|OpenAI|Gemini) wants to run\b|(?:Claude|OpenAI|Gemini|Codex) · .* \[approval:[a-z0-9]{5}\])/m.test(text)) {
    return summarizedWorkbenchQuote({})
  }
}

const workbenchMarkerLine = /^〔请求 ([a-f0-9]{16})〕$/
const workbenchHeader = /(?: · |^任务 )([a-f0-9]{8})$/
const workbenchCommandBoundary = /^(?:〔命令开始〕|〔命令结束〕)$/
const workbenchCommandLine = /^│(?: .*|$)$/
const workbenchReplyLine = /^(?:(?:看完回「y [0-9]{2}」就批准这一步，回「n [0-9]{2}」拒绝。|回「y [0-9]{2}」先看完整请求，再回一次就批；回「n [0-9]{2}」拒绝。|回「y [0-9]{2}」允许这一步、「n [0-9]{2}」拒绝。)|(?:这条在微信里看不全，到电脑或手机上看全再定；)?回「n [0-9]{2}」拒绝。)/
const workbenchQuoteSummary = /^（引用了一张待批卡(?: · [a-f0-9]{8})?(?: · 〔请求 [a-f0-9]{16}〕)?）$/

interface WorkbenchQuote { marker?: string; taskId?: string }

/** Recognize fragments for privacy. Only an in-position marker can bind a decision. */
export function classifyWorkbenchQuote(text: string): WorkbenchQuote | null {
  const lines = text.split(/\r?\n/)
  const marker = workbenchMarkerLine.exec(lines[1] ?? '')?.[1]
  const markerElsewhere = lines.some((line, i) => i !== 1 && workbenchMarkerLine.test(line.trim()))
  const visibleLines = lines.map(line => line.trim()).filter(Boolean)
  const head = lines[0]?.trim() ?? ''
  const taskId = workbenchHeader.exec(head)?.[1]
  if (marker && !markerElsewhere) return { marker, taskId }
  if (visibleLines.length === 0) return null
  if (hasWechatPermissionHeader(head) || markerElsewhere ||
      visibleLines.some(line => workbenchMarkerLine.test(line) || workbenchCommandBoundary.test(line) || workbenchReplyLine.test(line)) ||
      visibleLines.every(line => workbenchCommandLine.test(line))) return { taskId }
  return null
}

export function summarizedWorkbenchQuote({ marker, taskId }: WorkbenchQuote): string {
  return `（引用了一张待批卡${taskId ? ` · ${taskId}` : ''}${marker ? ` · 〔请求 ${marker}〕` : ''}）`
}

export function isSummarizedWorkbenchQuote(text: string): boolean {
  return workbenchQuoteSummary.test(text)
}

export class PendingPermissions {
  private readonly entries = new Map<string, Entry>()
  // 两位数码滚动分配:01 → 99 → 01。不是「最小未用」—— 那样刚过期的 01 马上被下一条复用,
  // 主人对着旧卡片回「y 01」就批错了。滚动 99 条才回头,手机上也只用数字键盘。
  private nextCode = 1
  /** 哪些微信 chat 里有主人没答就作废了的卡:他接着回一个光秃秃的「y」,可能是在答那张,不能算到后来的这张头上。答成一次就清。 */
  private readonly lapsed = new Set<string>()

  /**
   * journal:开卡 / 了结各记一笔(pending-cards.ts,v91)—— 登记处只在内存里,重启后靠它告诉主人「重启前那张卡作废了」。
   * 不给(单测、最小嵌入)⇒ 不记。
   */
  constructor(private readonly journal?: PendingCardJournal, private readonly onChange?: () => void) {}

  /** onChange:开一条、了结一条都调一次(S5:桌宠订的 presence 主题据此重算待批卡)。 */
  private changed(): void { try { this.onChange?.() } catch { /* 通知失败不影响登记处 */ } }

  /** 一条从登记处拿掉了(批 / 拒 / 过期 / 没送到 / 被同 id 顶掉)。 */
  private settle(hash: string, entry: Entry, decision: PermissionDecision): void {
    this.entries.delete(hash)
    this.journal?.settled(hash)
    const chatId = entry.meta?.chatId
    const answered = decision !== 'timeout' && decision !== 'undelivered'
    if (chatId && answered) this.lapsed.delete(chatId)
    else if (chatId && (entry.wechatDelivery?.size ?? 0) > 0) this.lapsed.add(chatId)
    entry.resolve(decision)
    this.changed()
  }

  register(hash: string, timeoutMs: number, meta?: PendingPermissionMeta, onAllowTask?: () => boolean, deadline?: () => number | null, onDecision?: Entry['onDecision'], renderWechatCard?: (code: string) => WechatPermissionCard, legacyWechat?: { prompt?: string; incomplete?: boolean }): Promise<PermissionDecision> {
    // 同一个 id 还挂着就又来一条(gemini 重开会话后 seq 从 1 重来;Claude 缺 toolUseID 时都落到同一个 id):
    // 先把旧的按超时了结 —— 原先直接覆盖,旧 promise 永远不 resolve,主人回的「y」也落到新的那条上(2026-10-10)。
    const prev = this.entries.get(hash)
    if (prev) this.settle(hash, prev, 'timeout')
    const now = Date.now()
    const expiresAt = Math.min(now + timeoutMs, deadline?.() ?? Infinity)
    const code = this.allocateCode()
    const wechatCard = renderWechatCard?.(code)
    const prompt = legacyWechat?.prompt ?? meta?.prompt
    const legacyWechatCard = meta?.chatId && !wechatCard
      ? renderLegacyWechatCard(prompt ?? '', code, hash, timeoutMs, legacyWechat?.incomplete) : undefined
    const promise = new Promise<PermissionDecision>((resolve) => {
      this.entries.set(hash, {
        onAllowTask,
        onDecision,
        deadline,
        resolve,
        expiresAt,
        registeredAt: now,
        meta: meta ?? null,
        code,
        wechatCard,
        legacyWechatCard,
        wechatRevealsInFlight: 0,
      })
    })
    if (meta) this.journal?.opened(hash, meta, now, expiresAt)
    this.changed()
    return promise
  }

  private allocateCode(): string {
    const inUse = new Set(Array.from(this.entries.values()).map(e => e.code))
    for (let i = 0; i < 99; i++) {
      const n = ((this.nextCode - 1 + i) % 99) + 1
      const code = String(n).padStart(2, '0')
      if (!inUse.has(code)) { this.nextCode = (n % 99) + 1; return code }
    }
    // 99 条同时待批不可能发生;真发生了就退回原 hash,起码不撞。
    return ''
  }

  /** 主人回的两位数码 → hash;不存在返回 null。 */
  hashOfCode(code: string): string | null {
    for (const [hash, e] of this.entries) if (e.code === code) return hash
    return null
  }

  /** 这条的两位数码(给卡片文案用)。 */
  /** 这个 chat 里有卡没答就作废了,之后主人还没答过别的。 */
  hasLapsed(chatId: string): boolean { return this.lapsed.has(chatId) }

  codeOf(hash: string): string | null {
    return this.entries.get(hash)?.code ?? null
  }

  wechatCardOf(hash: string): WechatPermissionCard | undefined {
    return this.entries.get(hash)?.wechatCard
  }

  // 在发出前绑定到这一份条目。晚到的发送回执不能标记同 id 的下一条。
  wechatCardDelivery(chatId: string, text: string): ((accountId: string) => void) | undefined {
    for (const [hash, entry] of this.entries) {
      if (entry.meta?.chatId !== chatId) continue
      if (entry.wechatCard?.text !== text && entry.legacyWechatCard?.text !== text && entry.legacyWechatCard?.revealText !== text) continue
      return accountId => {
        if (this.entries.get(hash) === entry) (entry.wechatDelivery ??= new Set()).add(accountId)
      }
    }
  }

  hasWechatDelivery(hash: string, accountId: string | undefined): boolean {
    return accountId !== undefined && this.entries.get(hash)?.wechatDelivery?.has(accountId) === true
  }

  afterWechatReveals(hash: string, check: () => void): void {
    const entry = this.entries.get(hash)
    if (entry?.wechatRevealsInFlight) entry.onWechatRevealsFinished = check
    else check()
  }

  wasWechatRevealReply(hash: string, accountId: string | undefined, messageId: string | undefined): boolean {
    if (!messageId) return false
    const revealed = this.entries.get(hash)?.wechatRevealReplies?.get(`${accountId ?? ''}:${messageId}`)
    return revealed === true || (revealed === false && this.hasWechatDelivery(hash, accountId))
  }

  beginWechatReveal(hash: string, accountId?: string, messageId?: string): (delivered: boolean) => boolean {
    const entry = this.entries.get(hash)
    if (!entry) return delivered => delivered
    const key = messageId && `${accountId ?? ''}:${messageId}`
    if (key) (entry.wechatRevealReplies ??= new Map()).set(key, true)
    entry.wechatRevealsInFlight++
    return delivered => {
      if (key) entry.wechatRevealReplies?.set(key, delivered)
      if (--entry.wechatRevealsInFlight === 0) {
        const check = entry.onWechatRevealsFinished
        entry.onWechatRevealsFinished = undefined
        check?.()
      }
      return delivered
    }
  }

  hasAnyWechatDelivery(hash: string): boolean {
    return (this.entries.get(hash)?.wechatDelivery?.size ?? 0) > 0
  }

  wechatReplyCard(hash: string): Pick<WechatPermissionCard, 'text' | 'complete' | 'historyText'> | undefined {
    const entry = this.entries.get(hash)
    if (entry?.wechatCard) return entry.wechatCard
    if (!entry?.legacyWechatCard) return undefined
    const { revealText, complete } = entry.legacyWechatCard
    return { text: revealText, complete, historyText: '待批：权限请求' }
  }

  legacyWechatCardOf(hash: string) {
    return this.entries.get(hash)?.legacyWechatCard
  }

  rememberWechatReminder(hash: string, chatId: string, text: string): void {
    const entry = this.entries.get(hash)
    const marker = classifyWorkbenchQuote(text)?.marker
    if (entry && marker && entry.wechatCard?.marker === marker && entry.meta?.chatId === chatId) {
      entry.wechatReminder = text
    }
  }

  isExpired(hash: string): boolean {
    const entry = this.entries.get(hash)
    if (!entry) return true
    const expiresAt = entry.deadline ? entry.deadline() : entry.expiresAt
    return expiresAt !== null && Date.now() >= expiresAt
  }

  // 主动提醒的回码与引用绑定见 docs/maintainer/task-permissions.md#微信主动提醒。
  matchWorkbenchQuote(quoted: string): { kind: 'matched'; hash: string } | { kind: 'altered'; hash?: string } | { kind: 'stale' } | null {
    if (hasLegacyWechatHeader(quoted)) return null
    const classification = classifyWorkbenchQuote(quoted)
    if (!classification) return null
    const { marker } = classification
    if (marker) {
      const matches = [...this.entries].filter(([, entry]) => entry.wechatCard?.marker === marker)
      if (matches.length === 0) return { kind: 'stale' }
      if (matches.length > 1) return { kind: 'altered' }
      const [hash, entry] = matches[0]!
      return entry.wechatCard!.text === quoted || entry.wechatReminder === quoted
        ? { kind: 'matched', hash } : { kind: 'altered', hash }
    }
    return { kind: 'altered' }
  }

  /**
   * 主人引用了哪张卡片 → hash。先从引用文本里抠「y 07」/「y k3x9z」;微信引用可能把长卡片截断、
   * 把「怎么回」那行截掉,那就退回按卡片正文认:哪条待批的 prompt 开头和引用文本对得上。
   * 都对不上返回 null;对上多条(prompt 完全相同)也返回 null,宁可让主人带码。
   */
  hashOfQuote(quoted: string): string | null {
    const workbench = this.matchWorkbenchQuote(quoted)
    if (workbench) return workbench.kind === 'matched' ? workbench.hash : null
    const q = quoted.trim()
    if (!q) return null
    if (hasLegacyWechatHeader(q)) {
      const header = q.split(/\r?\n/)[0]!.trim()
      for (const [hash, entry] of this.entries) {
        if (entry.legacyWechatCard?.header === header) return hash
      }
      return null
    }
    // 只认卡片自己写的「y 07」/「y k3x9z」这种带书名号的形式:正文里的「run 12 tests」不能当成码 12。
    const request = /\[approval:([a-z0-9]{5})\]/i.exec(q)
    if (request) return this.legacyQuoteHash(request[1]!)
    const byCode = /「[yn]\s*([0-9]{2})」/i.exec(q)
    if (byCode) return this.legacyQuoteHash(this.hashOfCode(byCode[1]!))
    const byHash = /「[yn]\s+([a-z0-9]{5})」/i.exec(q)
    if (byHash) return this.legacyQuoteHash(byHash[1]!)
    const head = q.split('\n')[0]!.trim()
    const matches = Array.from(this.entries.entries()).filter(([, e]) => {
      const p = e.wechatCard ? '' : (e.meta?.prompt ?? '').trim()
      if (!p) return false
      const firstLine = p.split('\n')[0]!.trim()
      if (/\[approval:[a-z0-9]{5}\]/i.test(firstLine)) return firstLine === head || q.startsWith(firstLine)
      return firstLine === head || p.startsWith(q) || q.startsWith(firstLine)
    })
    return matches.length === 1 ? matches[0]![0] : null
  }

  private legacyQuoteHash(hash: string | null): string | null {
    const entry = hash ? this.entries.get(hash) : undefined
    return entry && !entry.wechatCard ? hash : null
  }

  /**
   * Snapshot of all pending asks, for the desktop pet to display the same
   * approval queue that WeChat sees. Sorted by since ascending (oldest
   * first). Entries registered before this Phase B meta param existed carry
   * no meta — chatId/prompt read as '' rather than throwing.
   */
  list(): PendingPermissionView[] {
    return Array.from(this.entries.entries())
      .map(([hash, e]) => ({ hash, code: e.code, chatId: e.meta?.chatId ?? '', prompt: e.meta?.prompt ?? '', since: new Date(e.registeredAt).toISOString(), expires_at: new Date(e.expiresAt).toISOString(), ...(e.meta?.taskId?{taskId:e.meta.taskId}:{}), ...(e.meta?.canAllowTask?{canAllowTask:true}:{}), ...(e.meta?.rememberRule?{rememberRule:e.meta.rememberRule}:{}), ...(e.meta?.canDenyWithReason&&e.onDecision?{canDenyWithReason:true}:{}), ...(e.meta?.scripts?{scripts:e.meta.scripts}:{}) }))
      .sort((a, b) => (a.since < b.since ? -1 : a.since > b.since ? 1 : 0))
  }

  /**
   * 谁有权拍这一条(= 当初被问的那个 chat)。返回 null 表示「没有 meta」——
   * 要么 hash 不存在,要么是 Phase B 之前注册的老条目;两种情况调用方都按
   * 旧行为处理(见 ilink-glue 的 handlePermissionReply)。
   *
   * 存在的理由:hash 现在经 GET /v1/companion/pet 对所有 trusted 调用方可见,
   * 而微信侧的「y <hash>」以前不看是谁发的 —— 任何一个 trusted 联系人读到
   * hash 就能替主人批准一条命令。ilink 不该伸手进 Entry 里掏 meta,所以在
   * 这里开一个最窄的口子。
   */
  approverOf(hash: string): string | null {
    return this.entries.get(hash)?.meta?.chatId ?? null
  }

  consume(hash: string, decision: ExplicitDecision, rawReason?: string): boolean | string {
    const reason = permissionReason(rawReason, decision)
    const entry = this.entries.get(hash)
    if (!entry || entry.consuming) return false
    if (reason && (!entry.meta?.canDenyWithReason || !entry.onDecision)) return false
    const expiresAt = entry.deadline ? entry.deadline() : entry.expiresAt
    if (expiresAt !== null && Date.now() >= expiresAt) { this.settle(hash, entry, 'timeout'); return false }
    if (decision === 'allow_task' && !entry.meta?.canAllowTask) return false
    if (decision === 'allow_always' && (!entry.meta?.rememberRule || !entry.onDecision)) return false
    let receipt: string | undefined
    if (entry.onDecision) {
      entry.consuming = true
      let accepted: boolean | string = false
      try { accepted = entry.onDecision(decision, reason) } catch { /* server did not acknowledge */ }
      entry.consuming = false
      if (typeof accepted === 'string') receipt = accepted
      if (!accepted) {
        if (entry.deadline?.() === 0) this.settle(hash, entry, 'deny')
        return false
      }
    } else if (decision === 'allow_task') {
      if (!entry.meta?.canAllowTask || !entry.onAllowTask) return false
      entry.consuming = true
      let accepted = false
      try { accepted = entry.onAllowTask() } catch { /* fail closed */ }
      entry.consuming = false
      if (!accepted) { this.settle(hash, entry, 'deny'); return false }
    }
    this.settle(hash, entry, decision === 'deny' ? 'deny' : 'allow')
    return receipt ?? true
  }

  /**
   * Resolve a pending request as 'undelivered' — the approval prompt could
   * not be sent to the approver (e.g. their proactive-push window is closed),
   * so no reply can ever come. Fail fast instead of dead-waiting the full
   * timeout (which would hang the whole turn until it gets timeout-killed).
   */
  fail(hash: string): boolean {
    const entry = this.entries.get(hash)
    if (!entry || entry.consuming) return false
    this.settle(hash, entry, 'undelivered')
    return true
  }

  sweep(): void {
    const now = Date.now()
    for (const [hash, entry] of Array.from(this.entries.entries())) {
      const expiresAt = entry.deadline ? entry.deadline() : entry.expiresAt
      if (!entry.consuming && expiresAt !== null && expiresAt <= now) this.settle(hash, entry, 'timeout')
    }
  }

  size(): number {
    return this.entries.size
  }
}

/**
 * 主人在微信里的拍板:
 *   「y」「n」                     —— 只有一条待批时不用带码(最常见)
 *   「y 07」「y07」「Y 07」        —— 两位数码,手机数字键盘就能打
 *   「y k3x9z」                    —— 旧的 5 位 hash 仍认(桌面卡片、老截图)
 *   「同意 / 允许 / 放行」「拒绝 / 不允许 / 不行」—— 中文等价词
 * 故意**不**认「好」「不」这种日常用语:待批窗口里主人正常聊天说一句「好」就把命令放行了,不行。
 * 返回的 ref 为 null 表示没带码,由调用方按「当前待批几条」决定。
 */
const ALLOW_WORDS = ['y', 'yes', '同意', '允许', '放行']
const DENY_WORDS = ['n', 'no', '拒绝', '不允许', '不行']
const PERMISSION_REPLY_RE = new RegExp(`^(yt|${[...ALLOW_WORDS, ...DENY_WORDS].join('|')})\\s*([0-9]{1,2}|[A-Za-z0-9]{5})?$`, 'i')

export type PermissionReplyRef = { kind: 'code'; value: string } | { kind: 'hash'; value: string }

export function parsePermissionReply(text: string): { decision: 'allow' | 'deny' | 'allow_task'; ref: PermissionReplyRef | null; reason?: string } | null {
  const refusal = /^n[ \t]+(0[1-9]|[1-9][0-9]|[a-z0-9]{5})[ \t]+(\S[\s\S]*)$/i.exec(text.trim())
  if (refusal) {
    try {
      const reason = permissionReason(refusal[2], 'deny')
      const raw = refusal[1]!
      return { decision: 'deny', ref: /^[0-9]{1,2}$/.test(raw) ? { kind: 'code', value: raw.padStart(2, '0') } : { kind: 'hash', value: raw }, ...(reason ? { reason } : {}) }
    } catch { return null }
  }
  const m = PERMISSION_REPLY_RE.exec(text.trim())
  if (!m) return null
  const word = m[1]!.toLowerCase()
  const decision = word === 'yt' ? 'allow_task' : ALLOW_WORDS.includes(word) ? 'allow' : 'deny'
  const raw = m[2]
  if (!raw) return { decision, ref: null }
  if (/^[0-9]{1,2}$/.test(raw)) return { decision, ref: { kind: 'code', value: raw.padStart(2, '0') } }
  return { decision, ref: { kind: 'hash', value: raw } }
}

/**
 * 卡片末尾那一行「怎么回」。
 *
 * 为什么是个独立的纯函数:开这张卡的地方现在有两处 —— ilink-glue 的
 * `askUser`(工具权限 / 终端 hook / gemini)和 self-change-glue 的 `ask`
 * (自改拍板,它要自己发卡,好在外发不通时把条目**留在登记处**让桌面拍板)。
 * 两处各写一遍,措辞迟早会分叉,而主人认的就是这一行的措辞。
 */
export function howToReplyLine(code: string | null, hash: string, timeoutMs: number): string {
  const seconds = Math.round(timeoutMs / 1000)
  const valid = seconds >= 3600 ? `${Math.round(seconds / 3600)} 小时内有效` : `${seconds} 秒内有效`
  return code
    ? `回「y」放行、「n」拒绝;同时有几条待批时带码:「y ${code}」。${valid}。`
    : `回「y ${hash}」放行、「n ${hash}」拒绝;${valid}。`
}

/** Legacy tool, hook and self-change cards share the reply copy and wire size limit. */
export function renderLegacyWechatCard(prompt: string, code: string | null, hash: string, timeoutMs: number, incomplete = false) {
  const marker = createHash('sha256').update(JSON.stringify([hash, code])).digest('hex').slice(0, 16)
  const header = `${legacyWechatHeader} · 〔请求 ${marker}〕`
  const replyLine = howToReplyLine(code, hash, timeoutMs)
  const revealLine = `看完回「y ${code || hash}」就批。`
  const body = `${header}\n${prompt}`
  const rejectLine = `${WECHAT_PERMISSION_INCOMPLETE}\n拒绝请回「n ${code || hash}」。`
  const fits = body.length + Math.max(replyLine.length + revealLine.length + 2, rejectLine.length + 1) <= MAX_TEXT_CHUNK
  if (incomplete || !prompt.trim() || !fits) {
    const text = `${fits && prompt.trim() ? body : header}\n${rejectLine}`
    return { header, text, revealText: text, complete: false }
  }
  const text = `${body}\n${replyLine}`
  return { header, text, revealText: `${text}\n${revealLine}`, complete: true }
}
