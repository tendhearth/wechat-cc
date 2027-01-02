/**
 * follow-hand.ts —— 手这头:把这台电脑上的终端会话送回家(设计稿 2026-12-17-one-cc-many-computers-design.md ①)。
 * 这台的库就是待送队列:按全库游标往后读,从家里说的那一号接着送。这里不存进度。
 * 只送双方说的话、步骤类型和文件名;命令、参数、diff、输出、路径都不送。送之前过一遍 redactSecrets。
 * 贴的图只送「有几张」;家里要看时另外来取(away-picture.ts),取之前用 sendsStep 再问一遍这句现在还送不送。
 */
import { saidWords } from './said-pictures'
import { createHash, randomBytes } from 'node:crypto'
import { basename, dirname } from 'node:path'
import { CliSyncResponse, CliSyncSession, type CliSyncBatchT, type CliSyncSessionT } from '@wechat-cc/protocol/desktop-api'
import type { Db } from '../../lib/db'
import { isScratchMatter, sameTopicMachine, temporary } from '../../lib/topic-provenance'
import { makeCodexStoredTaskReader } from '../../adapters/store/codex-stored-input'
import { matterFeed } from '../../adapters/store/matter-feed'
import { truncateForRelay, utf8ByteLength, type YiCliClient } from '../../app/yi-hand'
import { redactSecrets } from '../../domain/cli-transcript'
import type { ProjectRef } from '../../domain/remote-project'
import { STEP_KEY_PREFIX } from '../../ports/terminal-steps'
import type { Hold } from '../../adapters/store/kept-local'
import type { Folder, HoldOf, LookAt } from './keeps-local'

/** 一批的大小:整帧要留在中继上限(240 KB)以内。 */
const BATCH_BYTES = 200_000, STEP_BYTES = 150_000, TEXT_MAX = 40_000
const ROWS = 400
const FILE_VERBS = new Set(['edit', 'write', 'delete', 'read'])

const shortHash = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 12)

export function projectRefOf(path: string, folder: Folder | null): ProjectRef {
  const identity = folder?.identity
  if (!identity) {
    const resolved = folder?.paths.at(-1) ?? path
    return { folder: basename(resolved).slice(0, 100) || 'project', folderId: shortHash(resolved) }
  }
  const root = basename(identity.key) === '.git' ? dirname(identity.key) : identity.key
  return { folder: basename(root).slice(0, 100), folderId: shortHash(identity.key), ...(identity.repo && identity.repo.length <= 400 ? { repo: identity.repo } : {}) }
}

type TurnRow = { id: string; matter_id: string; executor: string; status: CliSyncSessionT['turns'][number]['status']; policy_json: string | null; started_at: number; ended_at: number | null }
type StepRow = { id: number; matter_id: string; turn_id: string | null; kind: string; item_key: string | null; payload_json: string; created_at: number; status: string }
type MatterRow = { id: string; title: string; state: string; path: string | null; created_at: number; updated_at: number; session: string; bindings: number; source: string | null; cwd: string | null; machine: string | null; origin: string | null; active: number | null; speech: number }
// agy 没有钩子:手那台的 agy-follow 每分钟读它的对话库、记成同样的终端事
const SOURCES = new Set(['claude', 'codex', 'cursor', 'agy'])

/**
 * `from` 之后的下一批;这一段里没有要送的 ⇒ sessions 为空,through 照样往前走。
 * kept:这一段里动过、但只留在这台的会话号。bad:自己就过不了格式检查的(送过去会把整批堵住),跳过。
 */
export async function readFollowBatch(db: Db, from: number, opts: {
  machine: string
  holdOf: HoldOf
  look: LookAt
  /** 家里还显示在做的会话。 */
  open?: ReadonlySet<string>
  /** 最多看几行。 */
  rows?: number
}): Promise<CliSyncBatchT & { kept: string[]; bad: string[] }> {
  const rows = opts.rows ?? ROWS
  // 先同步读完这一批要的行,再去问文件系统
  const top = db.query<{ value: number }, []>('SELECT value FROM matter_log_cursor WHERE id=1').get()?.value ?? 0
  const changed = db.query<{ cursor: number; matter: string; turn: string | null; item: number | null }, [number, number]>(`
    SELECT x.cursor, x.matter, x.turn, x.item FROM (
      SELECT cursor, matter_id AS matter, id AS turn, NULL AS item FROM matter_turns WHERE cursor>?1
      UNION ALL SELECT cursor, matter_id, NULL, id FROM matter_items WHERE cursor>?1 AND kind IN ('user_message','agent_message','tool_call')
    ) x JOIN matters m ON m.id=x.matter AND m.kind='terminal' ORDER BY x.cursor LIMIT ?2`).all(from, rows)
  let through = changed.length < rows ? Math.max(top, from) : changed.at(-1)!.cursor
  const ids = JSON.stringify([...new Set(changed.map(c => c.matter))])
  const matters = new Map(db.query<MatterRow, [string]>(`SELECT m.id,m.title,m.state,m.project_path AS path,m.created_at,m.updated_at,b.surface_key AS session,
      (SELECT count(*) FROM matter_bindings WHERE surface='cli' AND matter_id=m.id) AS bindings,
      c.source,c.cwd,c.machine,c.origin_agent AS origin,c.last_event_at AS active,
      EXISTS(SELECT 1 FROM matter_items WHERE matter_id=m.id AND item_key LIKE '${STEP_KEY_PREFIX}%') AS speech
    FROM matters m JOIN matter_bindings b ON b.matter_id=m.id AND b.surface='cli' LEFT JOIN cli_sessions c ON c.session_id=b.surface_key
    WHERE m.id IN (SELECT value FROM json_each(?))`).all(ids).map(m => [m.id, m]))
  const turns = new Map(db.query<TurnRow, [string]>('SELECT id,matter_id,executor,status,policy_json,started_at,ended_at FROM matter_turns WHERE matter_id IN (SELECT value FROM json_each(?)) ORDER BY seq').all(ids).map(t => [t.id, t]))
  const items = new Map(db.query<StepRow, [string]>('SELECT id,matter_id,turn_id,kind,item_key,payload_json,created_at,status FROM matter_items WHERE id IN (SELECT value FROM json_each(?))')
    .all(JSON.stringify(changed.flatMap(c => c.item ?? []))).map(i => [i.id, i]))

  const sessions = new Map<string, CliSyncSessionT>(), kept: string[] = []
  /** 关着期间说的不送;每一轮在哪个项目里做的(只记和会话不一样的)。 */
  const holds = new Map<string, { cursor: number; at: number }>(), lostTurns = new Set<string>(), turnProject = new Map<string, ProjectRef>()
  const refs = new Map<string, Promise<ProjectRef>>()
  const refOf = (path: string) => refs.get(path) ?? refs.set(path, opts.look(path).then(f => projectRefOf(path, f))).get(path)!
  for (const m of matters.values()) {
    const policies = [...turns.values()].filter(t => t.matter_id === m.id).map(t => ({ turn: t.id, executor: t.executor, ...(JSON.parse(t.policy_json ?? '{}') as { cwd?: string; machine?: string; originAgent?: string }) }))
    const source = m.source ?? policies.at(-1)?.executor ?? ''
    // 会话算在它开始的那个项目里(和本机一样);中途去过临时目录不算换项目,全程都在临时目录里的不送
    const been = [...new Set([m.path, ...policies.map(p => p.cwd), m.cwd])].filter((p): p is string => !!p), cwds = been.filter(p => !temporary(p))
    const local = !m.origin && sameTopicMachine(m.machine, opts.machine) && policies.every(p => !p.originAgent && sameTopicMachine(p.machine, opts.machine))
    if (m.bindings !== 1 || !local || !SOURCES.has(source) || !cwds.length || isScratchMatter(m.title, null)) continue
    // 中途换过文件夹的会话:只要有一处不许送,整条都不送
    const held: Hold[] = []
    for (const path of been) {
      const h = await opts.holdOf(path)
      // 去过的临时目录删了,说不清它是哪个项目:只扣下在那里做的那几轮,不扣整条会话
      if (h?.active && h.guess && temporary(path)) policies.forEach(p => { if (p.cwd === path) lostTurns.add(p.turn) })
      else if (h) held.push(h)
    }
    if (held.some(h => h.active)) { kept.push(m.session); continue }
    if (held.length) holds.set(m.id, { cursor: Math.max(...held.map(h => h.cursor)), at: Math.max(...held.map(h => h.at)) })
    const project = await refOf(cwds[0]!)
    for (const p of policies) {
      if (!p.cwd || temporary(p.cwd)) continue
      const ref = await refOf(p.cwd)
      if ((ref.repo ?? ref.folderId) !== (project.repo ?? project.folderId)) turnProject.set(p.turn, ref)
    }
    sessions.set(m.id, {
      session_id: m.session, source: source as CliSyncSessionT['source'], title: redactSecrets(m.title).slice(0, 160),
      project,
      created_at: m.created_at, active_at: m.active ?? m.updated_at, ended: m.state === 'done', turns: [], steps: [],
    })
  }

  const storedTask = makeCodexStoredTaskReader(db), cleaners = new Map<string, ReturnType<typeof storedTask>>()
  const stepOf = (row: StepRow, m: MatterRow, source: string): CliSyncSessionT['steps'][number] | null => {
    const p = JSON.parse(row.payload_json) as { text?: unknown; full?: unknown; at?: unknown; verb?: unknown; target?: unknown; error?: unknown; codexUserAuthored?: unknown; images?: unknown }
    const keyed = row.item_key?.startsWith(STEP_KEY_PREFIX)
    // 没读到记录时钩子补的那一句:记录读上了就不送,免得两份
    if (!keyed && (row.item_key || m.speech || row.kind === 'tool_call')) return null
    const base = { key: keyed ? row.item_key! : `${STEP_KEY_PREFIX}hook:${row.id}`, at: typeof p.at === 'number' ? Math.max(0, Math.floor(p.at)) : row.created_at, ...(row.turn_id ? { turn: row.turn_id } : {}) }
    if (row.kind === 'tool_call') {
      // 没记动作的是模型给命令写的说明,里面什么都可能有:不按字面猜,只说跑了一条命令
      const verb = typeof p.verb === 'string' ? p.verb : 'run'
      const named = typeof p.target === 'string' && (FILE_VERBS.has(verb) || verb === 'tool')
      const target = named ? redactSecrets((p.target as string).split(/[\\/]/).pop()!).slice(0, 120) : ''
      return { ...base, who: 'step', verb, ...(target ? { target } : {}), ...(p.error ? { error: true } : {}) }
    }
    let text = typeof p.full === 'string' && p.full ? p.full : typeof p.text === 'string' ? p.text : ''
    if (row.kind === 'user_message' && source === 'codex') {
      if (!cleaners.has(m.id)) cleaners.set(m.id, storedTask(m.id, m.session))
      text = cleaners.get(m.id)!(row.item_key, text, p.codexUserAuthored ? 1 : 0, typeof p.at === 'number' ? p.at : null)
    }
    const images = row.kind === 'user_message' && keyed && Number.isInteger(p.images) ? Math.min(p.images as number, 100) : 0
    // 话里写着图在这台的哪个文件夹:那是给这台的 AI 看的,不送回家
    if (row.kind === 'user_message') text = saidWords(text, images > 0)
    text = truncateForRelay(redactSecrets(text), TEXT_MAX, STEP_BYTES).trim()
    if (!text) return null
    if (row.kind !== 'user_message') return { ...base, who: 'said', text }
    return { ...base, who: 'you', text, ...(images > 0 ? { images } : {}) }
  }

  const spokeAgain = (turnId: string, after: number) => db.query<{ at: number | null }, [string, number]>(
    "SELECT MIN(json_extract(payload_json,'$.at')) AS at FROM matter_items WHERE turn_id=? AND kind='user_message' AND json_extract(payload_json,'$.at')>?").get(turnId, after)?.at ?? null

  let bytes = 2_000, last = from
  const used = new Set<string>(), sentTurns = new Set<string>()
  for (const c of changed) {
    const m = matters.get(c.matter), s = sessions.get(c.matter)
    if (m && s) {
      const row = c.item === null ? null : items.get(c.item)!
      let step = row && stepOf(row, m, s.source), turn = turns.get(c.turn ?? row?.turn_id ?? '')
      const hold = holds.get(m.id)
      // 关着期间说的、和取消时正在做的那一轮,都不送。那一轮里主人后来又开口(比如先按 Esc 打断过)⇒ 从那句起照常
      const again = hold && turn && turn.started_at <= hold.at ? spokeAgain(turn.id, hold.at) : 0
      if ((turn && lostTurns.has(turn.id)) || (hold && (c.cursor <= hold.cursor || again === null || (step && (step.at <= hold.at || step.at < again))))) {
        step = null
        // 只有家里还显示在做、这边其实做完了,才说一声做完了(不带内容)
        if (c.item !== null || turn?.status === 'running' || !opts.open?.has(m.session)) turn = undefined
      }
      if (step && !turn) delete step.turn
      // 关过又打开的项目,说不清什么时候贴的图不送(上面只能按入库的时间算)
      if (step?.images && hold && typeof (JSON.parse(row!.payload_json) as { at?: unknown }).at !== 'number') delete step.images
      const cost = (step ? utf8ByteLength(JSON.stringify(step)) + 1 : 0) + (turn && !sentTurns.has(turn.id) ? 300 : 0) + (used.has(m.id) ? 0 : 1_200)
      if (used.size && bytes + cost > BATCH_BYTES) { through = last; break }
      if (step || turn) { used.add(m.id); bytes += cost }
      if (turn && !sentTurns.has(turn.id)) {
        sentTurns.add(turn.id)
        const automated = !!(JSON.parse(turn.policy_json ?? '{}') as { automated?: boolean }).automated
        const project = turnProject.get(turn.id)
        s.turns.push({ id: turn.id, status: turn.status, started_at: turn.started_at, ended_at: turn.ended_at, ...(automated ? { automated } : {}), ...(project ? { project } : {}) })
      }
      if (step) s.steps.push(step)
    }
    last = c.cursor
  }
  const ready: CliSyncSessionT[] = [], bad: string[] = []
  for (const [id, s] of sessions) if (used.has(id)) { if (CliSyncSession.safeParse(s).success) ready.push(s); else bad.push(s.session_id) }
  return { from, through, sessions: ready, kept, bad }
}

/** 这条会话的这一步现在还送不送回家、带没带图。和上面同一套判法:设成只留在这台、关着期间说的都不算。 */
export async function sendsStep(db: Db, sessionId: string, key: string, opts: { machine: string; holdOf: HoldOf; look: LookAt; /** 「只留在这台」的名单此刻的样子。 */ kept: () => string }): Promise<boolean> {
  const kept = opts.kept()
  const row = db.query<{ cursor: number }, [string, string]>("SELECT i.cursor FROM matter_bindings b JOIN matter_items i ON i.matter_id=b.matter_id AND i.item_key=?2 WHERE b.surface='cli' AND b.surface_key=?1").get(sessionId, key)
  if (!row) return false
  const { sessions } = await readFollowBatch(db, row.cursor - 1, { ...opts, rows: 1 })
  // 认项目要读磁盘:这当口主人改了「只留在这台」,这一次就不给,下一次按新的判
  return opts.kept() === kept && sessions.some(s => s.session_id === sessionId && s.steps.some(step => step.key === key && !!step.images))
}

const REPLY_MS = 20_000
/** 家里说这台不是主人的电脑 / 没回话:过一会儿再问。升级以后不用重连也接得上。 */
const ASK_AGAIN_MS = 5 * 60_000, RETRY_MS = 30_000, SETTLE_MS = 1_000
/** 没有新动静也隔一会儿看一眼(刚连上、刚点头、上次没送成);由模块的 ctx.interval 来拍。 */
export const FOLLOW_SWEEP_MS = 60_000
const CONFIRM_MS = 30_000

export function makeFollowHand(deps: {
  db: Db
  client: Pick<YiCliClient, 'ready' | 'sync'>
  machine: string
  holdOf: HoldOf
  look: LookAt
  log: (line: string) => void
  /** 家里明确拒绝(not_own)时回调:立刻清掉手上缓存的项目近况。 */
  onNotOwn?: () => void
  /** 握手确认这台是「我的电脑」时回调:后台刷新最近用过的项目近况缓存。 */
  onConnected?: () => void
  now?: () => number
}) {
  const { db, client, log } = deps
  const now = deps.now ?? (() => Date.now())
  let acked: number | null = null, scanned = 0, pausedUntil = 0, stopped = false, said = ''
  /** 家里还显示在做的会话;家里最后收下的那一批的记号。 */
  let open = new Set<string>(), mark: string | null = null
  let busy: Promise<void> | null = null
  let confirmedAt = -Infinity
  let timer: ReturnType<typeof setTimeout> | undefined

  const top = () => db.query<{ value: number }, []>('SELECT value FROM matter_log_cursor WHERE id=1').get()?.value ?? 0
  function source(fresh = false): string {
    if (fresh) db.query('DELETE FROM follow_source').run()
    db.query('INSERT OR IGNORE INTO follow_source(id,token) VALUES(1,?)').run(randomBytes(16).toString('hex'))
    return db.query<{ token: string }, []>('SELECT token FROM follow_source WHERE id=1').get()!.token
  }
  const sentMarks = () => JSON.parse(db.query<{ marks: string }, []>('SELECT marks FROM follow_source WHERE id=1').get()?.marks ?? '[]') as string[]
  // 同一种情况只说一次
  const note = (line: string) => { if (said !== line) { said = line; log(line) } }
  const pause = (ms: number) => { acked = null; pausedUntil = now() + ms }
  async function ask(batch?: CliSyncBatchT) {
    const reply = CliSyncResponse.safeParse(await client.sync({ source: source(), ...(batch ? { batch } : {}) }, REPLY_MS))
    if (reply.success) confirmedAt = reply.data.ok ? now() : -Infinity
    return reply.success ? reply.data : null
  }
  /** 回 false ⇒ 这一趟到此为止。 */
  async function step(): Promise<boolean> {
    if (acked === null) {
      const r = await ask()
      if (!r) { pause(ASK_AGAIN_MS); return false }
      if (!r.ok) {
        if (r.error === 'not_own') deps.onNotOwn?.()
        note(r.error === 'not_own' ? '家里没把这台设成「我的电脑」,会话不送' : `家里没收:${r.error}`)
        pause(ASK_AGAIN_MS)
        return false
      }
      // 家里收到的比这份库还靠后、或者那一批不是这份库送的:库换过或退回过旧备份,换个编号从头对(重复的不会多一份)
      if (r.through > top() || (r.mark && !sentMarks().includes(r.mark))) { source(true); return true }
      acked = scanned = r.through
      mark = r.mark ?? null
      open = new Set(r.open)
      note('这台的终端会话会跟到家里')
      deps.onConnected?.()
    }
    const { kept, bad, ...batch } = await readFollowBatch(db, scanned, { machine: deps.machine, holdOf: deps.holdOf, look: deps.look, open })
    if (bad.length) log(`${bad.length} 条会话格式不对,跳过:${bad.map(id => id.slice(0, 8)).join(' ')}`)
    const withdrawn = kept.filter(id => open.has(id))
    if (!batch.sessions.length && !withdrawn.length) { const more = batch.through < top(); scanned = batch.through; return more }
    if (stopped) return false
    // 先记下再送:回执丢了也认得出家里记的是哪一批
    const next = randomBytes(8).toString('hex')
    db.query('UPDATE follow_source SET marks=? WHERE id=1').run(JSON.stringify(mark ? [mark, next] : [next]))
    const r = await ask({ ...batch, from: acked, mark: next, ...(withdrawn.length ? { withdrawn } : {}) })
    if (r?.ok) {
      acked = scanned = r.through
      mark = next
      open = new Set(r.open)
      if (r.skipped?.length) log(`${r.skipped.length} 条会话家里没收,同一个会话号在家里是别的电脑的:${r.skipped.map(id => id.slice(0, 8)).join(' ')}`)
      return true
    }
    if (r && r.error === 'out_of_step') { acked = null; return true }
    if (r && r.error === 'not_own') deps.onNotOwn?.()
    if (r) log(`这一批没送成:${r.error}`)
    pause(r ? ASK_AGAIN_MS : RETRY_MS)
    return false
  }
  async function run() {
    // 断过线:主人可能已经不认这台了,先问过家里再送
    if (!client.ready()) { acked = null; return }
    // 上限只防来回打转;没送完的下一次接着送
    for (let i = 0; i < 1000 && !stopped && client.ready() && now() >= pausedUntil; i++) if (!await step()) return
  }
  const flush = (): Promise<void> => busy ??= run().catch(err => { pause(RETRY_MS); log(`出错了,稍后再试:${err instanceof Error ? err.message : String(err)}`) }).finally(() => { busy = null })
  const poke = () => {
    if (timer || stopped) return
    timer = setTimeout(() => { timer = undefined; void flush() }, SETTLE_MS)
    timer.unref?.()
  }
  const off = matterFeed(db).onChange(poke)
  /** 家里现在还认这台是「我的电脑」吗。问过的管 CONFIRM_MS:断线重连、撤销都不会让旧的点头一直算数。 */
  async function confirm(): Promise<boolean> {
    if (stopped || !client.ready()) return false
    if (now() - confirmedAt < CONFIRM_MS) return true
    const r = await ask()
    if (r && !r.ok && r.error === 'not_own') deps.onNotOwn?.()
    return !!r?.ok
  }
  return { flush, confirm, dispose() { stopped = true; off(); clearTimeout(timer) } }
}
