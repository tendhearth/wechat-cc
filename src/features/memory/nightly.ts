/**
 * 跑一次每晚记忆整理(spec 2026-09-25-memory-nightly-design §2)。
 * 素材 → 指纹(没新东西不调模型)→ 便宜模型出改动清单 → 程序校验执行 → 修订检查(主人正在改就作废)
 * → 备份旧版、原子写、追加日志、更新状态。任何失败都不写文件;同一天不再自动重试。
 */
import { MIN_CORRECTED_CHARS } from '../../lib/memory-corrections'
import { readOwnerDoc, renderOwnerForPrompt } from '../../lib/memory-owner'
import { writeFileAtomic } from '../../lib/json-file'
import { nextSources, readSources, writeSources, SOURCE_EXCERPT_MAX, type SourceRef } from './sources'
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { readJsonFile } from '../../lib/read-json-file'
import { isNetworkUnprotectedError } from '../../lib/network-gate'
import { isConnectFailure } from '../../lib/net-errors'
import { providerErrorCodeOf } from '../../lib/provider-error-code'
import type { MemoryWriter } from './memory-export'
import { MEMORY_CAP_CHARS, MEMORY_FILENAME, SECTIONS, assignMissingIds, docChars, parseDue, parseMemoryDoc, sectionChars, serializeMemoryDoc, type MemoryDoc } from './curated-doc'
import { applyNightly, MAX_ENTRY_CHARS, maxRemovals, parseOps, type NightlyOps } from './nightly-ops'
import { composeNotice, noticeItems, type NightlyRunResult } from './nightly-notify'
import { isDue, localParts } from './nightly-schedule'
import { TODAY_DRAFT_FILENAME, consumeDraft } from './today-draft'

export interface SourcedLine { text: string; id: string; ts: string }

export interface NightlySources {
  observationsSince(sinceIso: string | null): Promise<string[]>
  milestonesSince(sinceIso: string | null): Promise<string[]>
  /** 带 id / ts 的行会编上记号 [cN],模型可以引用它记出处;纯字符串照旧(2026-10-20)。 */
  messagesSince(sinceIso: string | null): Promise<Array<string | SourcedLine>>
  projectMemory(): string
}
export interface NightlyConfig { enabled: boolean; at: string; timezone: string }
export interface NightlyState {
  lastRunDay: string | null
  /**
   * 旧标记(M5d 起只读不写):上一次真写进去的时刻。现在从「记忆整理」那件事的轮推(completed 那一轮的 startedAt),
   * 由 runtime 两边取较新的、经 opts.lastRunIso 交进来;只有这一轮记不上时 runtime 才退回写它。
   */
  lastRunIso: string | null
  fingerprint: string | null
  failures: number
  lastFailDay: string | null
  firstRunDone: boolean
  /** 当天因连不上而推迟的次数与下次最早时间 —— 见 NET_RETRY_MAX。 */
  netRetry: { day: string; count: number; afterMs: number } | null
  /** actTurn(M5b):这份通知来自「记忆整理」的哪一轮,送出时补在那一轮上。 */
  pendingNotice: { text: string; createdAtMs: number; actTurn?: string } | null
}
export interface NightlyRunDeps {
  stateDir: string
  ownerChatId: () => string | null
  config: () => NightlyConfig
  sources: NightlySources
  cheapEval: () => ((p: string) => Promise<string>) | null
  ownerRecentlyActive: () => Promise<boolean>
  now: () => number
  newId: () => string
  log: (tag: string, line: string) => void
  /** memory.md / owner.md / corrections.md 唯一的写者:先落表、再导出(架构终态 G4,./memory-export)。 */
  writer: MemoryWriter
}

export const MEMORY_LOG_FILE = 'memory-log.jsonl'
const STATE_FILE = 'memory-nightly.json'
const BLOCK_CAP = 6000
const EVAL_TIMEOUT_MS = 5 * 60_000
// 连不上(网络瞬断、bx 正在重连)不是这一晚的结论:整晚放弃的话 memory.md 就白白旧一天
// (2026-09-26 → 10-12 有 5 晚都是这么丢的)。同一天最多再试 3 次、每次隔 1 小时 ——
// 有上限、有间隔,断网时不会变成重试风暴。
const NET_RETRY_MAX = 3
const NET_RETRY_GAP_MS = 60 * 60_000
const DEFAULT_STATE: NightlyState = { lastRunDay: null, lastRunIso: null, fingerprint: null, failures: 0, lastFailDay: null, firstRunDone: false, netRetry: null, pendingNotice: null }

export function readNightlyState(stateDir: string): NightlyState {
  try { return { ...DEFAULT_STATE, ...(readJsonFile<Partial<NightlyState>>(join(stateDir, 'companion', STATE_FILE))) } }
  catch { return { ...DEFAULT_STATE } }
}

export function writeNightlyState(stateDir: string, s: NightlyState): void {
  const dir = join(stateDir, 'companion')
  mkdirSync(dir, { recursive: true })
  writeFileAtomic(join(dir, STATE_FILE), JSON.stringify(s, null, 2))
}

/** Only the fields a run owns. pendingNotice is deliberately absent — see mergeRunState. */
type RunOwnedFields = Partial<Pick<NightlyState, 'lastRunDay' | 'fingerprint' | 'failures' | 'lastFailDay' | 'firstRunDone' | 'netRetry'>>

/**
 * Re-read the state right before writing and merge only this run's fields.
 * A run spans a model call of up to minutes; meanwhile a delivery may have
 * cleared pendingNotice, or another run may have succeeded. Writing back the
 * snapshot read at the start would resurrect a sent notice or overwrite a
 * newer success. pendingNotice is written only when this run sets a new one.
 */
function mergeRunState(stateDir: string, fields: RunOwnedFields, newNotice?: NightlyState['pendingNotice']): void {
  const cur = readNightlyState(stateDir)
  writeNightlyState(stateDir, { ...cur, ...fields, ...(newNotice ? { pendingNotice: newNotice } : {}) })
}

export function ownerMemoryRoot(stateDir: string, owner: string): string | null {
  if (!owner || owner.includes('..') || owner.includes('/') || owner.includes('\\')) return null
  return join(stateDir, 'memory', owner)
}

const readIf = (p: string): string => (existsSync(p) ? readFileSync(p, 'utf8') : '')

/**
 * 主人纠正过的条目(2026-10-10):「记错了 / 过时了 / 不用记」各记一条,只归 daemon 写(会话写会被拒)。
 * 整理时放在素材最前面、不占预算;写回的逐字相同条目在代码里直接丢掉,不全靠模型听话。
 * 架构终态 G5 起名单在主库的表里(收回的话),这一段从表渲染,格式、截断和以前的 corrections.md 一样。
 */
export const CORRECTIONS_BLOCK = '主人纠正过的条目 corrections.md(这些内容一律不要再 add 或 update 回记忆)'
const CORRECTIONS_CAP = 3000
/** 主人原话 owner.md(记忆编辑设计稿 2026-10-23 §1):只读素材,放在纠正后面、不占预算;整理从不写它。 */
export const OWNER_BLOCK = '主人亲手写的原话(只读:不要改写、不要再写进记忆;记忆里和它冲突的条目改掉或删掉)'
const normalizeEntry = (text: string): string => text.replace(/\s+/g, ' ').trim()
/** 纠正记录:给模型看的尾部(最新的在后,封顶)+ 全部纠正过的正文(代码里拦逐字写回)。都从表里来(G5)。 */
export function readCorrections(writer: Pick<MemoryWriter, 'correctionsText' | 'retractedTexts'>, chatId: string): { block: string; texts: Set<string> } {
  return { block: writer.correctionsText(chatId).trim().slice(-CORRECTIONS_CAP), texts: writer.retractedTexts(chatId) }
}
/** 去掉模型写回的、主人纠正过的条目(逐字比较,空白归一)。 */
export function dropCorrected(ops: NightlyOps, texts: ReadonlySet<string>): NightlyOps {
  if (!texts.size) return ops
  return { ...ops, add: ops.add.filter(a => !texts.has(normalizeEntry(a.text))), update: ops.update.filter(u => !texts.has(normalizeEntry(u.text))) }
}

/**
 * 整理不许把主人原话抄进 memory.md(记忆编辑第 3 步,整合者审稿):memory.md 喂总览合成,合成可能换个说法写进生成的那部分,
 * 那部分会随串门出去 —— owner.md 不喂合成就白挡了。提示词里说了「不要再写进记忆」,这里在代码里再挡一次:
 * add / update 的正文等于某句原话,或包含一句够长的原话(短于 MIN_CORRECTED_CHARS 的只比相等,免得一个短词误挡)⇒ 丢掉。
 */
export function dropOwnerWords(ops: NightlyOps, ownerTexts: readonly string[]): { ops: NightlyOps; dropped: number } {
  const words = ownerTexts.map(normalizeEntry).filter(Boolean)
  if (!words.length) return { ops, dropped: 0 }
  const hit = (t: string) => { const n = normalizeEntry(t); return words.some(w => n === w || ([...w].length >= MIN_CORRECTED_CHARS && n.includes(w))) }
  const add = ops.add.filter(a => !hit(a.text)), update = ops.update.filter(u => !hit(u.text))
  return { ops: { ...ops, add, update }, dropped: ops.add.length - add.length + ops.update.length - update.length }
}

export const DRAFT_BLOCK = '今天的草稿 today-draft.md(白天 CC 刚记下的新情况,优先整理进来)'

/**
 * 整理读过草稿后,去掉读过的那几行(整理途中新记的留着)。草稿是辅助素材:清理失败只记日志,
 * 不让整次整理失败 —— 留着的行明晚再读一次而已。
 */
function consumeDraftFile(root: string, consumed: string, log: NightlyRunDeps['log']): void {
  if (!consumed.trim()) return
  const p = join(root, TODAY_DRAFT_FILENAME)
  try {
    const rest = consumeDraft(readIf(p), consumed)
    if (rest) {
      writeFileAtomic(p, rest)
    } else rmSync(p, { force: true })
  } catch (e) {
    log('MEMORY_NIGHTLY', `today-draft cleanup failed (kept for tomorrow): ${e instanceof Error ? e.message : String(e)}`)
  }
}

export const MATERIAL_BUDGET = 30_000
const CHAT_BLOCK = '这段时间的聊天'

/**
 * 素材有一个总预算(MATERIAL_BUDGET 字),按优先级往里装:profile → (首次)_overview → 聊天尾部
 * → 观察 → 里程碑 → agenda → knowledge → 本机 Claude 记忆 → notes(新改的在前)。每块仍各自封顶
 * BLOCK_CAP;预算不够时最后一块截到剩余额度(聊天留尾、其余留头),之后的块不再装。否则笔记一多,
 * 提示词无限长,便宜模型一拒就天天失败。
 */
export async function gatherMaterial(root: string, sources: NightlySources, sinceIso: string | null, firstRun: boolean): Promise<{ text: string; truncated: boolean; refs: Record<string, SourceRef> }> {
  const blocks: Array<[string, string]> = [['CC 白天的草稿 profile.md', readIf(join(root, 'profile.md'))]]
  if (firstRun) blocks.push(['旧的整体理解 _overview.md', readIf(join(root, '_overview.md'))])
  // Chat keeps the TAIL (newest messages) — sinceIso only advances, so the
  // oldest text is the part a previous night's tidy already covered.
  const refs: Record<string, SourceRef> = {}
  let n = 0
  const chat = (await sources.messagesSince(sinceIso)).map(l => {
    if (typeof l === 'string') return l
    const token = `c${++n}`
    refs[token] = { id: l.id, ts: l.ts, excerpt: [...l.text].slice(0, SOURCE_EXCERPT_MAX).join('') }
    return `[${token}] ${l.text}`
  })
  blocks.push([CHAT_BLOCK, chat.join('\n')])
  blocks.push(['观察', (await sources.observationsSince(sinceIso)).join('\n')])
  blocks.push(['里程碑', (await sources.milestonesSince(sinceIso)).join('\n')])
  blocks.push(['待办 agenda.md', readIf(join(root, 'agenda.md'))])
  blocks.push(['从聊天提炼的待办与联系人 knowledge.md', readIf(join(root, 'knowledge.md'))])
  blocks.push(['本机 Claude 记忆', sources.projectMemory()])
  const notes = join(root, 'notes')
  if (existsSync(notes)) {
    const files = readdirSync(notes).filter(f => f.endsWith('.md')).map(f => {
      let mtime = 0
      try { mtime = statSync(join(notes, f)).mtimeMs } catch { /* vanished mid-read */ }
      return { f, mtime }
    })
    files.sort((a, b) => b.mtime - a.mtime || a.f.localeCompare(b.f))
    for (const { f } of files) blocks.push([`笔记 notes/${f}`, readIf(join(notes, f))])
  }
  let left = MATERIAL_BUDGET
  let truncated = false
  const out: string[] = []
  for (const [k, v] of blocks) {
    if (!v.trim()) continue
    if (left <= 0) { truncated = true; break }
    const capped = k === CHAT_BLOCK ? v.slice(-BLOCK_CAP) : v.slice(0, BLOCK_CAP)
    const body = capped.length > left ? (k === CHAT_BLOCK ? capped.slice(-left) : capped.slice(0, left)) : capped
    if (body.length < capped.length) truncated = true
    left -= body.length
    out.push(`### ${k}\n${body}`)
  }
  return { text: out.join('\n\n'), truncated, refs }
}

/** 剩下不到这么多字,就在提示词里要求先腾地方。 */
const TIGHT_ROOM_CHARS = 500

/** 每条是哪天第一次记下的(memory-log.jsonl 里的 add)。条目尾注的日期每晚都被刷新,看不出哪条是旧事。 */
export function recordedDays(logText: string): Map<string, string> {
  const days = new Map<string, string>()
  for (const line of logText.split('\n')) {
    if (!line.trim()) continue
    try {
      const e = JSON.parse(line) as { at?: unknown; ops?: Array<{ kind?: unknown; id?: unknown }> }
      if (typeof e.at !== 'string' || !Array.isArray(e.ops)) continue
      for (const o of e.ops) if (o.kind === 'add' && typeof o.id === 'string' && !days.has(o.id)) days.set(o.id, e.at.slice(0, 10))
    } catch { /* 写到一半的行 */ }
  }
  return days
}

/**
 * 给模型看的「还剩多少地方」。模型自己数不出字数:12-10 起两周有 9 晚因为超长整晚作废,它一次都不知道。
 * 快满时再给出没期限的承诺各是哪天记下的,并说清先腾哪里。
 */
export function describeRoom(doc: MemoryDoc, recorded: ReadonlyMap<string, string>): string {
  const used = docChars(doc), room = MEMORY_CAP_CHARS - used
  const entries = SECTIONS.reduce((n, s) => n + doc.sections[s].length, 0)
  const lines = [`正文现在 ${used} 字,上限 ${MEMORY_CAP_CHARS} 字(${SECTIONS.map(s => `${s} ${doc.sections[s].length} 条 ${sectionChars(doc, s)} 字`).join(' · ')})。`]
  if (room >= TIGHT_ROOM_CHARS) return lines.join('\n')
  lines.push(
    `快满了:只剩 ${Math.max(0, room)} 字。这次先腾地方,再加新的,改完要在 ${MEMORY_CAP_CHARS - TIGHT_ROOM_CHARS} 字以内:`,
    '- 同一个人、同一件事的几条承诺并成一条:update 其中一条,其余 remove,原因写「并进 <编号>」。',
    '- 素材里看得出已经办完、取消、过去了的承诺,删掉,原因写明是哪一种。',
    '- 没写期限、记下超过 30 天、这次素材里也没再提到的承诺,从最早的删起,原因写「很久没再提」。答应家人的、和钱有关的、很重要的留着。',
    '- 「近况」不能空着:主人这阵子在忙什么、状态怎样,至少留两三条。',
    `- 一次最多删 ${maxRemovals(entries)} 条;主人第二天会看到删了哪些。`,
  )
  const byDay = new Map<string, string[]>()
  for (const e of doc.sections['承诺']) {
    if (!e.id || parseDue(e.text)) continue
    const day = recorded.get(e.id) ?? '更早'
    byDay.set(day, [...(byDay.get(day) ?? []), e.id])
  }
  const order = (d: string) => (d === '更早' ? '' : d)
  if (byDay.size) lines.push('没写期限的承诺是哪天记下的:', ...[...byDay].sort(([a], [b]) => order(a).localeCompare(order(b))).map(([d, ids]) => `- ${d}:${ids.join('、')}`))
  return lines.join('\n')
}

/** 超长或有写得太长的条目 ⇒ 带着上一次的答案退回去改一次(一晚最多多调一次模型)。 */
export function buildRevisePrompt(first: string, answer: NightlyOps, problems: readonly string[]): string {
  return [first, '', '## 你刚才的答案(还没有写进去)', JSON.stringify(answer), '', '## 要改的地方', ...problems.map(p => `- ${p}`), '',
    '在刚才的答案上改,重新输出完整的 JSON 对象(四个键都要有),编号仍然指「当前记忆」里的条目。不要任何别的文字。'].join('\n')
}

export function buildNightlyPrompt(a: { today: string; current: string; material: string; room?: string }): string {
  return [
    `你在为主人整理一份长期记忆(今天是 ${a.today})。这份记忆每次对话都会被读,只留经得起时间的东西。`,
    '五栏:关于你(稳定事实)/ 偏好(做事方式、喜恶)/ 承诺(谁答应了谁什么;有期限就在正文写「(期限 YYYY-MM-DD)」)/ 身边的人(重要的人与关系)/ 近况(有时效的状态)。',
    '规则:',
    '- 只根据下面的素材改,不要编造;素材里主人说某条不对,就改掉或删掉它。',
    '- 「主人纠正过的条目」里的内容,哪怕别的素材里还提到,也不要再写回记忆(不 add、不 update 成它)。',
    '- 「主人亲手写的原话」已经单独存着、每次对话都会读:不要再写进记忆,也不要改它;记忆里和它冲突的条目改掉或删掉。',
    '- 仍然成立的条目放进 confirm;合并措辞、补充细节用 update 且 reversal=false;意思被推翻才 reversal=true。',
    '- 删除必须写原因;只有确定不再成立才删。',
    '- 每条只写一件事:一个人一条,一个偏好一条。',
    '- 欠别人的、别人欠主人的、约好的事放进「承诺」,有日期就在正文写「(期限 YYYY-MM-DD)」。',
    '- 当前记忆里一条写了好几件事时,把它拆开:用 update 把原条目改成其中一件(reversal=false),其余用 add。',
    '- 单条不超过 200 字,全文不超过 3000 字;宁可合并,不要堆砌。',
    `- 条目里说的将来的事,如果那个日子已经过了(早于 ${a.today}):改成过去式(update,reversal=false),或者已经没意义就删。别让「下周去日本」在回来以后还挂着。`,
    '- 聊天行前面的 [c3] 是记号:add / update 依据了哪几行聊天,就在那条里加 "src":["c3"](最多 3 个),没有就不写。',
    '只输出一个 JSON 对象,不要任何别的文字。四个键都必须出现,没有就给空数组:',
    '{"add":[{"section":"承诺","text":"…","src":["c3"]}],"update":[{"id":"7f3a","text":"…","reversal":false}],"confirm":["91c2"],"remove":[{"id":"4d7c","reason":"…"}]}',
    '',
    '## 当前记忆(每条尾注里的 m:xxxx 是编号;JSON 里的 id 只写 m: 后面那部分)',
    a.current,
    ...(a.room ? ['', '## 还剩多少地方', a.room] : []),
    '',
    '## 新素材',
    a.material || '(无)',
  ].join('\n')
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timeout')), ms)
    p.then(v => { clearTimeout(t); resolve(v) }, e => { clearTimeout(t); reject(e) })
  })
}

/**
 * opts.nowMs:这一次的时刻(runtime 传它开轮的那一刻,轮的 startedAt 就是「上次写进去的时刻」);不给 ⇒ deps.now()。
 * opts.lastRunIso:上一次写进去的时刻(runtime 从轮 + 旧标记推);不给 ⇒ 状态文件里的旧标记。
 */
export async function runMemoryNightly(deps: NightlyRunDeps, opts: { force: boolean; nowMs?: number; lastRunIso?: string | null }): Promise<NightlyRunResult> {
  const owner = deps.ownerChatId()
  const root = owner ? ownerMemoryRoot(deps.stateDir, owner) : null
  if (!owner || !root) return { status: 'skipped', reason: 'no_owner' }
  const cfg = deps.config()
  if (!opts.force && !cfg.enabled) return { status: 'skipped', reason: 'disabled' }
  const state = readNightlyState(deps.stateDir)
  const nowMs = opts.nowMs ?? deps.now()
  const { day } = localParts(nowMs, cfg.timezone)
  if (!opts.force) {
    if (!isDue({ nowMs, tz: cfg.timezone, at: cfg.at, lastRunDay: state.lastRunDay })) return { status: 'skipped', reason: 'not_due' }
    if (state.lastFailDay === day) return { status: 'skipped', reason: 'failed_today' }
    if (state.netRetry?.day === day && nowMs < state.netRetry.afterMs) return { status: 'skipped', reason: 'retry_later' }
    if (await deps.ownerRecentlyActive()) return { status: 'skipped', reason: 'owner_busy' }
  }

  mkdirSync(root, { recursive: true })
  // G6:memory.md 从表里读(没搬进表的对话照旧读文件,由导出器决定)
  const current = deps.writer.memoryMd(owner)
  const firstRun = current === null
  const currentText = current ?? ''
  const { text: rest, truncated, refs } = await gatherMaterial(root, deps.sources, opts.lastRunIso !== undefined ? opts.lastRunIso : state.lastRunIso, firstRun)
  if (truncated) deps.log('MEMORY_NIGHTLY', `material over budget (${MATERIAL_BUDGET} chars) — lower-priority blocks dropped/truncated`)
  // 今天的草稿(同日失忆修复,2026-10-01):放最前面,不占素材预算(本身封顶 600 字)。它的每一行都
  // 来自 profile.md 的新增,profile 变了指纹自然会变 —— 所以指纹不算草稿,否则清掉草稿第二晚就会
  // 白白多调一次模型。
  const draft = readIf(join(root, TODAY_DRAFT_FILENAME))
  const corrections = readCorrections(deps.writer, owner)
  const ownerDoc = deps.writer.ownerDoc(owner)
  const ownerWords = renderOwnerForPrompt(ownerDoc)
  const material = [
    corrections.block ? `### ${CORRECTIONS_BLOCK}\n${corrections.block}` : '',
    ownerWords ? `### ${OWNER_BLOCK}\n${ownerWords}` : '',
    draft.trim() ? `### ${DRAFT_BLOCK}\n${draft.trim()}` : '',
    rest,
  ].filter(Boolean).join('\n\n')
  // 主人新写的原话也算新素材(记忆里可能有和它冲突的条目要改);没有原话时指纹和以前逐字节一样。
  const fingerprint = createHash('sha256').update(rest).update(ownerWords).digest('hex')
  if (!firstRun && fingerprint === state.fingerprint) {
    mergeRunState(deps.stateDir, { lastRunDay: day })
    consumeDraftFile(root, draft, deps.log)
    return { status: 'skipped', reason: 'no_new_material' }
  }

  const fail = (reason: string): NightlyRunResult => {
    const failures = readNightlyState(deps.stateDir).failures + 1
    mergeRunState(deps.stateDir, { failures, lastFailDay: day })
    deps.log('MEMORY_NIGHTLY', `failed (${reason}); ${failures} in a row`)
    if (failures >= 3) deps.log('MEMORY_NIGHTLY', `ALERT: ${failures} consecutive failures — memory.md may be stale`)
    return { status: 'failed', reason }
  }

  const evalFn = deps.cheapEval()
  if (!evalFn) return fail('no_cheap_eval')
  const doc = assignMissingIds(parseMemoryDoc(currentText), deps.newId, day)
  const prompt = buildNightlyPrompt({ today: day, current: serializeMemoryDoc(doc, ''), material, room: describeRoom(doc, recordedDays(readIf(join(root, MEMORY_LOG_FILE)))) })
  let raw: string
  try {
    raw = await withTimeout(evalFn(prompt), EVAL_TIMEOUT_MS)
  } catch (e) {
    // 守护 v2:评估要用的接口需要保护、此刻网络不安全 —— 不算失败、不记 failed_today,下一拍再看。
    if (isNetworkUnprotectedError(e)) {
      deps.log('MEMORY_NIGHTLY', 'skipped — the eval needs a protected provider and the network is unprotected')
      return { status: 'skipped', reason: 'network_unprotected' }
    }
    const msg = e instanceof Error ? e.message : String(e)
    const tries = state.netRetry?.day === day ? state.netRetry.count : 0
    if (!opts.force && tries < NET_RETRY_MAX && (providerErrorCodeOf(e) === 'network' || isConnectFailure(msg))) {
      mergeRunState(deps.stateDir, { netRetry: { day, count: tries + 1, afterMs: nowMs + NET_RETRY_GAP_MS } })
      deps.log('MEMORY_NIGHTLY', `eval could not reach the model (${msg}) — retry ${tries + 1}/${NET_RETRY_MAX} in 1h`)
      return { status: 'skipped', reason: 'retry_later' }
    }
    return fail(`eval_error:${msg}`)
  }
  const readAnswer = (answer: string): NightlyOps | null => {
    const parsed = parseOps(answer)
    if (!parsed) return null
    const owned = dropOwnerWords(dropCorrected(parsed, corrections.texts), ownerDoc.assertions.map(a => a.text))
    if (owned.dropped) deps.log('MEMORY_NIGHTLY', `dropped ${owned.dropped} op(s) that copied the owner's own words into memory.md`)
    return owned.ops
  }
  const first = readAnswer(raw)
  if (!first) return fail('bad_json')
  let ops = first
  let res = applyNightly(doc, ops, { today: day, newId: deps.newId })
  const tooLong = [...first.add, ...first.update].filter(o => o.text.length > MAX_ENTRY_CHARS).length
  if (res.ok ? tooLong > 0 : res.reason === 'over_cap' || res.reason === 'bad_text') {
    const problems = [
      ...(!res.ok && res.chars ? [`照这个答案改完是 ${res.chars} 字,超过上限 ${MEMORY_CAP_CHARS} 字。按「还剩多少地方」里说的多并几条、多删几条,至少再省 ${res.chars - MEMORY_CAP_CHARS} 字。`] : []),
      ...(tooLong ? [`有 ${tooLong} 条超过 ${MAX_ENTRY_CHARS} 字,改短或拆开。`] : []),
    ]
    deps.log('MEMORY_NIGHTLY', `asking for one revision (${res.ok ? 'bad_text' : res.reason}${!res.ok && res.chars ? ` ${res.chars}/${MEMORY_CAP_CHARS}` : ''})`)
    try {
      const again = readAnswer(await withTimeout(evalFn(buildRevisePrompt(prompt, first, problems)), EVAL_TIMEOUT_MS))
      const revised = again && applyNightly(doc, again, { today: day, newId: deps.newId })
      // 改过的那份能用、或者也只差在超长 ⇒ 用它;别的毛病(读不出、删太多)⇒ 留着第一份
      if (again && revised && (revised.ok || revised.reason === 'over_cap')) { ops = again; res = revised }
    } catch (e) {
      deps.log('MEMORY_NIGHTLY', `revision failed, using the first answer: ${e instanceof Error ? e.message : String(e)}`)
    }
    if (!res.ok && res.reason === 'over_cap') res = applyNightly(doc, ops, { today: day, newId: deps.newId, fit: true })
  }
  if (!res.ok) return fail(res.reason)
  const { applied, dropped, left } = res
  if (dropped.length) deps.log('MEMORY_NIGHTLY', `dropped ${dropped.length} bad op(s): ${dropped.slice(0, 5).join(', ')}`)
  if (left.length) deps.log('MEMORY_NIGHTLY', `memory full — ${left.length} entry(ies) left out, kept in memory-expired.md`)

  if ((deps.writer.memoryMd(owner) ?? '') !== currentText) {
    deps.log('MEMORY_NIGHTLY', 'memory.md changed during the run — dropped, will retry')
    return { status: 'skipped', reason: 'owner_edited' }
  }
  const nowIso = new Date(nowMs).toISOString()
  const archiveDir = join(deps.stateDir, 'memory-archive', owner)
  // Write phase: backup copy, tmp write, rename, log append. Any fs error
  // here must go through fail() — an uncaught throw would skip lastFailDay
  // (⇒ the scheduler retries the model every tick, a forbidden retry storm)
  // and, if it happened after a partial write, could leave state stale.
  try {
    if (!firstRun) {
      const archivePath = join(archiveDir, `memory.md.${day}.md`)
      mkdirSync(archiveDir, { recursive: true })
      // Only the FIRST backup of a day is worth keeping — a later same-day
      // run (e.g. owner forces 整理记忆 after the 04:00 tidy already ran)
      // must not overwrite it with that later run's own (already-tidied)
      // pre-write content.
      if (!existsSync(archivePath)) writeFileAtomic(archivePath, currentText)
    }
    // 每晚整理:源里多了 / 整理了东西,旧总览只是不全 ⇒ 'added'(3e 记忆第 2 步)。先记过期再写源。
    deps.writer.fence(owner).invalidate('added')
    deps.writer.commitMemory(owner, res.doc, { actor: 'nightly', ts: nowMs }, nowIso)

    // Only append expired-entry lines AFTER the rename succeeded — otherwise
    // a failure further down (or on a later retry re-expiring the same
    // entries) would double-append them.
    const expired = applied.filter(a => a.kind === 'expire')
    if (expired.length || left.length) {
      mkdirSync(archiveDir, { recursive: true })
      appendFileSync(join(archiveDir, 'memory-expired.md'), [
        ...expired.map(a => `- ${day} [${a.section}] ${a.text}(${a.kind === 'expire' ? a.reason : ''})`),
        ...left.map(t => `- ${day} ${t}(memory_full)`),
      ].join('\n') + '\n')
    }
    appendFileSync(join(root, MEMORY_LOG_FILE), JSON.stringify({ at: nowIso, ops: applied }) + '\n')
  } catch (e) {
    return fail(`write_error:${e instanceof Error ? e.message : String(e)}`)
  }
  // 出处是附带的:写不进去只记一笔,不让整晚判失败(memory.md 已经换好了)。
  try { writeSources(root, nextSources(readSources(root), ops, applied, refs)) }
  catch (e) { deps.log('MEMORY_NIGHTLY', `sources not saved: ${e instanceof Error ? e.message : String(e)}`) }

  consumeDraftFile(root, draft, deps.log)

  const notice = composeNotice(noticeItems(applied), !state.firstRunDone)
  mergeRunState(deps.stateDir, {
    lastRunDay: day,
    fingerprint,
    failures: 0,
    lastFailDay: null,
    netRetry: null,
    firstRunDone: true,
  }, !opts.force && notice ? { text: notice, createdAtMs: nowMs } : null)
  deps.log('MEMORY_NIGHTLY', `written: ${applied.length} change(s)`)
  return { status: 'written', applied, notice }
}
