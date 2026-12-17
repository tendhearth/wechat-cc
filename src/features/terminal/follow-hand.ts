/**
 * follow-hand.ts —— 手这头:把这台电脑上的终端会话送回家(设计稿 2026-12-17-one-cc-many-computers-design.md ①)。
 * 这台的库就是待送队列:按全库游标往后读,从家里说的那一号接着送。这里不存进度。
 * 只送双方说的话、步骤类型和文件名;命令、参数、diff、输出、路径都不送。送之前过一遍 redactSecrets。
 */
import { createHash, randomBytes } from 'node:crypto'
import { stat } from 'node:fs/promises'
import { basename, dirname, resolve } from 'node:path'
import { CliSyncResponse, type CliSyncBatchT, type CliSyncSessionT } from '@wechat-cc/protocol/desktop-api'
import type { Db } from '../../lib/db'
import { isScratchMatter, sameTopicMachine, temporary } from '../../lib/topic-provenance'
import { makeCodexStoredTaskReader } from '../../adapters/store/codex-stored-input'
import { matterFeed } from '../../adapters/store/matter-feed'
import type { KeptLocal } from '../../adapters/store/kept-local'
import { truncateForRelay, utf8ByteLength, type YiCliClient } from '../../app/yi-hand'
import { redactSecrets } from '../../domain/cli-transcript'
import type { ProjectRef } from '../../domain/remote-project'
import { STEP_KEY_PREFIX } from '../../ports/terminal-steps'
import { stepPhrase } from './cli-activity'
import { projectIdentity, type ProjectIdentity } from './project-memory'

/** 一批的大小:整帧要留在中继上限(240 KB)以内。 */
const BATCH_BYTES = 200_000, STEP_BYTES = 150_000, TEXT_MAX = 40_000
const ROWS = 400
const FILE_VERBS = new Set(['edit', 'write', 'delete', 'read'])

type Identify = (path: string) => Promise<ProjectIdentity | null>
const shortHash = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 12)
const gone = async (path: string) => { try { await stat(path); return false } catch { return true } }

/** 超时不等于「不是仓库」:当成不是,会认错项目,也会漏过「只留在这台」。所以到点就抛,这一趟先不送。 */
async function identityOf(identify: Identify, path: string): Promise<ProjectIdentity | null> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try { return await Promise.race([identify(path), new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('认项目超时')), 2_000) })]) }
  finally { clearTimeout(timer) }
}

/** 这个文件夹是不是「只留在这台」。 */
export function makeKeepsLocal(kept: KeptLocal, identify: Identify = projectIdentity) {
  const check = async (path: string): Promise<boolean> => {
    const identity = await identityOf(identify, path)
    return kept.has(resolve(path), identity?.key ?? null, !identity && await gone(path))
  }
  return (path: string): boolean | Promise<boolean> => kept.list().length > 0 && check(path)
}

async function projectRef(path: string, identify: Identify): Promise<ProjectRef> {
  const identity = await identityOf(identify, path)
  if (!identity) return { folder: basename(path) || 'project', folderId: shortHash(path) }
  const root = basename(identity.key) === '.git' ? dirname(identity.key) : identity.key
  return { folder: basename(root), folderId: shortHash(identity.key), ...(identity.repo ? { repo: identity.repo } : {}) }
}

type TurnRow = { id: string; matter_id: string; executor: string; status: CliSyncSessionT['turns'][number]['status']; policy_json: string | null; started_at: number; ended_at: number | null }
type StepRow = { id: number; matter_id: string; turn_id: string | null; kind: string; item_key: string | null; payload_json: string; created_at: number; status: string }
type MatterRow = { id: string; title: string; state: string; path: string | null; created_at: number; updated_at: number; session: string; bindings: number; source: string | null; cwd: string | null; machine: string | null; origin: string | null; active: number | null; speech: number }
const SOURCES = new Set(['claude', 'codex', 'cursor'])

/** `from` 之后的下一批;这一段里没有要送的 ⇒ sessions 为空,through 照样往前走。 */
export async function readFollowBatch(db: Db, from: number, opts: {
  machine: string
  keepsLocal: (path: string) => boolean | Promise<boolean>
  identify?: Identify
}): Promise<CliSyncBatchT> {
  const identify = opts.identify ?? projectIdentity
  // 先同步读完这一批要的行,再去问文件系统
  const top = db.query<{ value: number }, []>('SELECT value FROM matter_log_cursor WHERE id=1').get()?.value ?? 0
  const changed = db.query<{ cursor: number; matter: string; turn: string | null; item: number | null }, [number, number]>(`
    SELECT x.cursor, x.matter, x.turn, x.item FROM (
      SELECT cursor, matter_id AS matter, id AS turn, NULL AS item FROM matter_turns WHERE cursor>?1
      UNION ALL SELECT cursor, matter_id, NULL, id FROM matter_items WHERE cursor>?1 AND kind IN ('user_message','agent_message','tool_call')
    ) x JOIN matters m ON m.id=x.matter AND m.kind='terminal' ORDER BY x.cursor LIMIT ?2`).all(from, ROWS)
  let through = changed.length < ROWS ? Math.max(top, from) : changed.at(-1)!.cursor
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

  const sessions = new Map<string, CliSyncSessionT>()
  for (const m of matters.values()) {
    const policies = [...turns.values()].filter(t => t.matter_id === m.id).map(t => ({ executor: t.executor, ...(JSON.parse(t.policy_json ?? '{}') as { cwd?: string; machine?: string; originAgent?: string }) }))
    const source = m.source ?? policies.at(-1)?.executor ?? ''
    const cwds = [m.cwd, ...policies.map(p => p.cwd).reverse(), m.path].filter((p): p is string => !!p)
    const local = !m.origin && sameTopicMachine(m.machine, opts.machine) && policies.every(p => !p.originAgent && sameTopicMachine(p.machine, opts.machine))
    if (m.bindings !== 1 || !local || !SOURCES.has(source) || !cwds.length || isScratchMatter(m.title, null) || cwds.some(temporary)) continue
    // 中途换过文件夹的会话:只要有一处不许送,整条都不送
    const keeps = await Promise.all([...new Set(cwds)].map(opts.keepsLocal))
    if (keeps.some(Boolean)) continue
    sessions.set(m.id, {
      session_id: m.session, source: source as CliSyncSessionT['source'], title: redactSecrets(m.title).slice(0, 160),
      project: await projectRef(cwds[0]!, identify),
      created_at: m.created_at, active_at: m.active ?? m.updated_at, ended: m.state === 'done', turns: [], steps: [],
    })
  }

  const storedTask = makeCodexStoredTaskReader(db), cleaners = new Map<string, ReturnType<typeof storedTask>>()
  const stepOf = (row: StepRow, m: MatterRow, source: string): CliSyncSessionT['steps'][number] | null => {
    const p = JSON.parse(row.payload_json) as { text?: unknown; full?: unknown; at?: unknown; verb?: unknown; target?: unknown; error?: unknown; codexUserAuthored?: unknown }
    const keyed = row.item_key?.startsWith(STEP_KEY_PREFIX)
    // 没读到记录时钩子补的那一句:记录读上了就不送,免得两份
    if (!keyed && (row.item_key || m.speech || row.kind === 'tool_call')) return null
    const base = { key: keyed ? row.item_key! : `${STEP_KEY_PREFIX}hook:${row.id}`, at: typeof p.at === 'number' ? Math.max(0, Math.floor(p.at)) : row.created_at, ...(row.turn_id ? { turn: row.turn_id } : {}) }
    if (row.kind === 'tool_call') {
      const phrase = typeof p.verb === 'string' ? { verb: p.verb, target: typeof p.target === 'string' ? p.target : '' } : stepPhrase(typeof p.text === 'string' ? p.text : '')
      const named = phrase && (FILE_VERBS.has(phrase.verb) || phrase.verb === 'tool')
      const target = named ? redactSecrets(phrase.target.split(/[\\/]/).pop()!).slice(0, 120) : ''
      // 认不出的多半是模型给命令写的说明:只说跑了一条命令
      return { ...base, who: 'step', verb: phrase?.verb ?? 'run', ...(target ? { target } : {}), ...(p.error ? { error: true } : {}) }
    }
    let text = typeof p.full === 'string' && p.full ? p.full : typeof p.text === 'string' ? p.text : ''
    if (row.kind === 'user_message' && source === 'codex') {
      if (!cleaners.has(m.id)) cleaners.set(m.id, storedTask(m.id, m.session))
      text = cleaners.get(m.id)!(row.item_key, text, p.codexUserAuthored ? 1 : 0, typeof p.at === 'number' ? p.at : null)
    }
    text = truncateForRelay(redactSecrets(text), TEXT_MAX, STEP_BYTES).trim()
    return text ? { ...base, who: row.kind === 'user_message' ? 'you' : 'said', text } : null
  }

  let bytes = 2_000, last = from
  const used = new Set<string>(), sentTurns = new Set<string>()
  for (const c of changed) {
    const m = matters.get(c.matter), s = sessions.get(c.matter)
    if (m && s) {
      const step = c.item === null ? null : stepOf(items.get(c.item)!, m, s.source)
      const turn = turns.get(c.turn ?? step?.turn ?? '')
      if (step && !turn) delete step.turn
      const cost = (step ? utf8ByteLength(JSON.stringify(step)) + 1 : 0) + (turn && !sentTurns.has(turn.id) ? 300 : 0) + (used.has(m.id) ? 0 : 1_200)
      if (used.size && bytes + cost > BATCH_BYTES) { through = last; break }
      if (step || turn) { used.add(m.id); bytes += cost }
      if (turn && !sentTurns.has(turn.id)) {
        sentTurns.add(turn.id)
        const automated = !!(JSON.parse(turn.policy_json ?? '{}') as { automated?: boolean }).automated
        s.turns.push({ id: turn.id, status: turn.status, started_at: turn.started_at, ended_at: turn.ended_at, ...(automated ? { automated } : {}) })
      }
      if (step) s.steps.push(step)
    }
    last = c.cursor
  }
  return { from, through, sessions: [...sessions].filter(([id]) => used.has(id)).map(([, s]) => s) }
}

const REPLY_MS = 20_000
/** 家里说这台不是主人的电脑 / 没回话:过一会儿再问。升级以后不用重连也接得上。 */
const ASK_AGAIN_MS = 5 * 60_000, RETRY_MS = 30_000, SWEEP_MS = 60_000, SETTLE_MS = 1_000

export function makeFollowHand(deps: {
  db: Db
  client: Pick<YiCliClient, 'ready' | 'sync'>
  machine: string
  keepsLocal: (path: string) => boolean | Promise<boolean>
  identify?: Identify
  log: (line: string) => void
  now?: () => number
}) {
  const { db, client, log } = deps
  const now = deps.now ?? (() => Date.now())
  let acked: number | null = null, scanned = 0, pausedUntil = 0, stopped = false, said = ''
  let busy: Promise<void> | null = null
  let timer: ReturnType<typeof setTimeout> | undefined

  const top = () => db.query<{ value: number }, []>('SELECT value FROM matter_log_cursor WHERE id=1').get()?.value ?? 0
  function source(fresh = false): string {
    if (fresh) db.query('DELETE FROM follow_source').run()
    db.query('INSERT OR IGNORE INTO follow_source(id,token) VALUES(1,?)').run(randomBytes(16).toString('hex'))
    return db.query<{ token: string }, []>('SELECT token FROM follow_source WHERE id=1').get()!.token
  }
  // 同一种情况只说一次
  const note = (line: string) => { if (said !== line) { said = line; log(line) } }
  const pause = (ms: number) => { acked = null; pausedUntil = now() + ms }
  async function ask(batch?: CliSyncBatchT) {
    const reply = CliSyncResponse.safeParse(await client.sync({ source: source(), ...(batch ? { batch } : {}) }, REPLY_MS))
    return reply.success ? reply.data : null
  }
  /** 回 false ⇒ 这一趟到此为止。 */
  async function step(): Promise<boolean> {
    if (acked === null) {
      const r = await ask()
      if (!r) { pause(ASK_AGAIN_MS); return false }
      if (!r.ok) { note(r.error === 'not_own' ? '家里没把这台设成「我的电脑」,会话不送' : `家里没收:${r.error}`); pause(ASK_AGAIN_MS); return false }
      // 家里收到的比这份库还靠后:库换过或退回过旧备份,换个编号从头对(重复的不会多一份)
      if (r.through > top()) { source(true); return true }
      acked = scanned = r.through
      note('这台的终端会话会跟到家里')
    }
    const batch = await readFollowBatch(db, scanned, { machine: deps.machine, keepsLocal: deps.keepsLocal, ...(deps.identify ? { identify: deps.identify } : {}) })
    if (!batch.sessions.length) { const more = batch.through < top(); scanned = batch.through; return more }
    if (stopped) return false
    const r = await ask({ ...batch, from: acked })
    if (r?.ok) { acked = scanned = r.through; return true }
    if (r && r.error === 'out_of_step') { acked = null; return true }
    if (r) log(`这一批没送成:${r.error}`)
    pause(r ? ASK_AGAIN_MS : RETRY_MS)
    return false
  }
  async function run() {
    // 上限只防来回打转;没送完的下一次接着送
    for (let i = 0; i < 1000 && !stopped && client.ready() && now() >= pausedUntil; i++) if (!await step()) return
  }
  const flush = (): Promise<void> => busy ??= run().catch(err => { pause(ASK_AGAIN_MS); log(`出错了,稍后再试:${err instanceof Error ? err.message : String(err)}`) }).finally(() => { busy = null })
  const poke = () => {
    if (timer || stopped) return
    timer = setTimeout(() => { timer = undefined; void flush() }, SETTLE_MS)
    timer.unref?.()
  }
  const off = matterFeed(db).onChange(poke)
  const sweep = setInterval(() => { void flush() }, SWEEP_MS)
  sweep.unref?.()
  return { flush, dispose() { stopped = true; off(); clearTimeout(timer); clearInterval(sweep) } }
}
