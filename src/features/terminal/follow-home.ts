/**
 * follow-home.ts —— 家里这头:主人自己另一台电脑上的会话落进家里(设计稿 2026-12-17-one-cc-many-computers-design.md ①)。
 * - 身份只认加密连接的那只手,加上家里登记的「我的电脑」;报文里自称什么不算。每一批都现查,撤销立刻生效。
 * - 数据和「收到第几号」在同一个事务里落:断在哪里都能从家里记的那一号接着送,重复送到不多一份。
 * - 那边的路径不进来,项目用虚拟路径表示(domain/remote-project.ts);不推通知,不经过 cliEvents。
 */
import { CliProjectContextRequest, CliProjectContextResponse, CliSyncRequest, type CliProjectContextResponseT, type CliSyncResponseT, type CliSyncSessionT } from '@wechat-cc/protocol/desktop-api'
import type { Db } from '../../lib/db'
import { makeMatterLog } from '../../adapters/store/matter-log'
import { makeMatterStore } from '../../adapters/store/matters-store'
import type { OwnComputers } from '../../adapters/store/own-computers'
import { parseVirtualProject, virtualProjectPath } from '../../domain/remote-project'
import { noteProjectFingerprint } from '../../adapters/store/place-merges'
import type { CliSessionStore } from '../../ports/cli-session'
import type { MatterItemKind } from '../../ports/matters'
import { ACTIVITY_TEXT_MAX, stepText } from './cli-activity'
import type { ProjectMemoryRequest } from './project-memory'

const KIND: Record<CliSyncSessionT['steps'][number]['who'], MatterItemKind> = { you: 'user_message', said: 'agent_message', step: 'tool_call' }
/** 一张批准卡最多等这么久(中继那头 2 分钟左右就落定)。 */
const CARD_MS = 10 * 60_000
type Incoming = { session_id: string; source: CliSyncSessionT['source']; cwd: string; machine?: string | undefined; origin_agent?: string | undefined; transcript_path?: string | undefined }

/** 替另一台电脑查项目近况给多久:那头的请求等 10 秒,钩子不等这个。 */
const REMOTE_MEMORY_BUDGET_MS = 3000

export function makeFollowHome(deps: {
  db: Db
  own: OwnComputers
  sessions: Pick<CliSessionStore, 'touch' | 'seen'>
  /** 这只手现在的凭据和名字,每次现读配置;已撤销 ⇒ null。 */
  credential: (handId: string) => { token: string; name: string } | null
  /** 这个名字还是不是一台接着的电脑(不论走哪条路接的)。已经撤掉的那台的会话,可以由主人自己的电脑接过去。 */
  known: (id: string) => boolean
  /** 家里本机同一套项目近况查询(只读);缺省 ⇒ 返回 unavailable。 */
  projectMemory?: (req: ProjectMemoryRequest, budgetMs?: number) => Promise<{ context: string; reason: string }>
  now?: () => number
}) {
  const { db, own, sessions } = deps
  const now = deps.now ?? (() => Date.now())
  // 补送几天前的会话:时间记当时的,不冒到最前面
  let clock = 0
  const log = makeMatterLog(db, () => clock), matters = makeMatterStore(db, () => clock)

  const registered = (sessionId: string) => db.query<{ cwd: string; origin: string | null }, [string]>('SELECT cwd, origin_agent AS origin FROM cli_sessions WHERE session_id=?').get(sessionId)
  const followedBy = (matterId: string) => db.query<{ hand: string }, [string]>('SELECT hand_id AS hand FROM followed_matters WHERE matter_id=?').get(matterId)?.hand ?? null
  const running = (matterId: string) => db.query<{ id: string }, [string]>("SELECT id FROM matter_turns WHERE matter_id=? AND status='running'").all(matterId)
  const turnOf = (matterId: string, id: string) => db.query<{ id: string; status: string }, [string, string]>('SELECT id, status FROM matter_turns WHERE matter_id=? AND run_id=?').get(matterId, `follow:${id}`)

  /** 还开着的权限卡收掉;before 之后来的不动(可能是下一轮的)。 */
  function closeCards(matterId: string, before: number, outcome: string): void {
    for (const c of db.query<{ key: string }, [string, number]>("SELECT item_key AS key FROM matter_items WHERE matter_id=? AND kind='permission' AND status='started' AND item_key IS NOT NULL AND created_at<=? ORDER BY seq").all(matterId, before))
      log.writeItem({ matterId, kind: 'permission', status: 'completed', key: c.key, payload: { ...log.item(matterId, c.key)?.payload, outcome } })
  }
  /** 没有轮在跑也没有卡开着 ⇒ 不再显示在做 / 等你。 */
  function rest(matterId: string): void {
    if (running(matterId).length || db.query("SELECT 1 FROM matter_items WHERE matter_id=? AND kind='permission' AND status='started'").get(matterId)) return
    if (['working', 'waiting'].includes(log.state(matterId)?.state ?? '')) log.setState(matterId, 'open')
  }
  const openSessions = (handId: string) => db.query<{ id: string; session: string }, [string]>(`SELECT f.matter_id AS id, b.surface_key AS session FROM followed_matters f
    JOIN matter_bindings b ON b.matter_id=f.matter_id AND b.surface='cli' JOIN matters m ON m.id=f.matter_id WHERE f.hand_id=? AND m.state IN ('working','waiting') LIMIT 200`).all(handId)
  /** 那台不再送这些会话了(主人关了开关、设成只留在那台):在跑的收掉,不然一直显示在做。 */
  function letGo(handId: string, sessions?: string[]): void {
    for (const m of openSessions(handId)) {
      if (sessions && !sessions.includes(m.session)) continue
      clock = now()
      for (const t of running(m.id)) log.finishTurn(t.id, { status: 'interrupted', errorCode: 'not_following' })
      // 关了开关以后,离开座位时的批准还照旧走:刚开的卡留给它自己落定
      closeCards(m.id, sessions ? clock : clock - CARD_MS, 'not_following')
      rest(m.id)
    }
  }

  /** 这个会话在家里的那件事;没有就建。会话号是别人的 ⇒ null。 */
  function adopt(handId: string, computer: string, s: { session_id: string; source: CliSyncSessionT['source']; title: string; path: string; at: number }): string | null {
    const row = registered(s.session_id)
    const left = (hand: string | null) => !!hand && !deps.known(hand)
    if (row && row.origin !== handId && !left(row.origin)) return null
    const bound = matters.findBySurface('cli', s.session_id)
    if (bound) {
      const hand = followedBy(bound.id)
      if (hand && hand !== handId) {
        if (!left(hand)) return null
        // 同一台电脑换了名字重新配对:接着写同一件事,里面记的来源一起换,不然会被挡在记忆外
        clock = now()
        for (const t of log.turns(bound.id)) if (t.policy) log.updateTurn(t.id, { policy: { ...t.policy, originAgent: handId, machine: computer } })
        db.query('UPDATE followed_matters SET hand_id=?, computer=? WHERE matter_id=?').run(handId, computer, bound.id)
        sessions.touch({ session_id: s.session_id, source: s.source, cwd: '', machine: computer, origin_agent: handId }, s.at)
      }
      if (hand) return bound.id
      // 升成「我的电脑」之前,只靠钩子记下的那份(只有最后一句):收起来,换成完整的。登记已经清掉、说不清是谁的就不动。
      if (!row) return null
      clock = now()
      for (const t of running(bound.id)) log.finishTurn(t.id, { status: 'interrupted', errorCode: 'followed' })
      db.query("DELETE FROM matter_bindings WHERE surface='cli' AND surface_key=?").run(s.session_id)
      matters.setLifecycle(bound.id, 'archived')
    }
    // 升级前登记的带着那台的记录路径,家里打不开,也不留
    if (row) db.query('UPDATE cli_sessions SET transcript_path=NULL WHERE session_id=?').run(s.session_id)
    clock = s.at
    const m = matters.create({ kind: 'terminal', title: s.title, projectPath: s.path, origin: 'cli' })
    matters.bind(m.id, 'cli', s.session_id)
    db.query('INSERT INTO followed_matters(matter_id,hand_id,computer) VALUES(?,?,?)').run(m.id, handId, computer)
    return m.id
  }

  function land(handId: string, computer: string, s: CliSyncSessionT): boolean {
    // 那边的钟走快了也不写出未来的时间
    const past = (t: number) => Math.min(t, now())
    const path = virtualProjectPath(s.project, handId)
    const title = s.title.trim() || parseVirtualProject(path)!.name
    const id = adopt(handId, computer, { session_id: s.session_id, source: s.source, title, path, at: past(s.created_at) })
    if (!id) return false
    // 指纹:大脑还在那台电脑上时存下的「地方」靠它认出是同一个项目(place-merges.ts)
    for (const ref of [s.project, ...s.turns.map(t => t.project)]) if (ref) noteProjectFingerprint(db, virtualProjectPath(ref, handId), ref.folderId, handId, now())
    let cwd = registered(s.session_id)?.cwd || path, ended = 0
    // 钩子先到时建的那件事只知道文件夹名;第一批内容到了再换成认得出的项目
    db.query('UPDATE matters SET project_path=?, title=? WHERE id=? AND project_path<>? AND NOT EXISTS (SELECT 1 FROM matter_turns WHERE matter_id=matters.id)').run(path, title, id, path)
    for (const t of s.turns) {
      cwd = t.project ? virtualProjectPath(t.project, handId) : path
      let turn = turnOf(id, t.id)
      if (!turn) {
        clock = past(t.started_at)
        turn = log.startTurn({ matterId: id, executor: s.source, runId: `follow:${t.id}`, startedAt: clock,
          policy: { cwd, machine: computer, originAgent: handId, ...(t.automated ? { automated: true } : {}) } })
      }
      if (t.status !== 'running') ended = Math.max(ended, past(t.ended_at ?? s.active_at))
      if (t.status !== 'running' && turn.status === 'running') {
        clock = past(t.ended_at ?? s.active_at)
        log.finishTurn(turn.id, { status: t.status, endedAt: clock })
      }
    }
    let asked = 0
    for (const step of s.steps) {
      const kind = KIND[step.who], text = step.who === 'step' ? stepText(step.verb, step.target) : step.text?.trim() ?? ''
      if (!text) continue
      clock = past(step.at)
      if (step.who === 'you') asked = Math.max(asked, clock)
      const payload = {
        kind: step.who, at: clock,
        text: text.length > ACTIVITY_TEXT_MAX ? text.slice(0, ACTIVITY_TEXT_MAX - 1) + '…' : text,
        ...(text.length > ACTIVITY_TEXT_MAX ? { full: text } : {}),
        // 没有对象就不带 verb:按语言拼句子的端会把它拼成半句
        ...(step.who === 'step' && step.verb && step.target ? { verb: step.verb, target: step.target } : {}),
        ...(step.who === 'you' && s.source === 'codex' ? { codexUserAuthored: true } : {}),
        ...(step.error ? { error: true } : {}),
        ...(step.who === 'you' && step.images ? { images: step.images } : {}),
      }
      const status = step.error ? 'failed' as const : 'completed' as const
      const before = log.item(id, step.key)
      // 一字不差的重送不写:不然游标前进,话题会把同一段再抽一遍
      if (before && (before.kind !== kind || (before.status === status && JSON.stringify(before.payload) === JSON.stringify(payload)))) continue
      const turn = step.turn ? turnOf(id, step.turn) : null
      log.writeItem({ matterId: id, ...(turn ? { turnId: turn.id } : {}), kind, status, key: step.key, payload })
    }
    const active = past(s.active_at)
    clock = active
    // 这一轮都做完了:在那之前要批准的,已经在那台的终端里答过
    if (ended && !running(id).length) { closeCards(id, ended, 'answered_in_terminal'); rest(id) }
    if (s.ended && !running(id).length && log.state(id)?.state !== 'done') log.setState(id, 'done')
    sessions.touch({ session_id: s.session_id, source: s.source, cwd, machine: computer, origin_agent: handId }, active)
    if (asked) sessions.seen(s.session_id, asked, { promptAt: asked })
    return true
  }

  return {
    apply(handId: string, raw: unknown): CliSyncResponseT {
      const cred = deps.credential(handId), mine = own.active(handId, cred?.token)
      if (!cred || !mine) { db.transaction(() => letGo(handId))(); return { ok: false, error: 'not_own' } }
      const parsed = CliSyncRequest.safeParse(raw)
      if (!parsed.success) return { ok: false, error: 'invalid_body' }
      const { source, batch } = parsed.data
      const fresh = mine.source !== source, through = fresh ? 0 : mine.through
      // 接上时就记下:家里重启以后,先到的钩子也知道这台会把会话送来
      if (fresh) own.advance(handId, source, 0, null)
      const open = () => openSessions(handId).map(m => m.session)
      if (!batch) return { ok: true, through, mark: fresh ? null : mine.mark, open: open() }
      if (batch.from !== through || batch.through < through) return { ok: false, error: 'out_of_step', through }
      const skipped: string[] = []
      db.transaction(() => {
        for (const s of batch.sessions) if (!land(handId, cred.name, s)) skipped.push(s.session_id)
        if (batch.withdrawn?.length) letGo(handId, batch.withdrawn)
        own.advance(handId, source, batch.through, batch.mark ?? null)
      })()
      return { ok: true, through: batch.through, open: open(), ...(skipped.length ? { skipped } : {}) }
    },
    /** 主人自己的电脑按项目向家里要项目近况(②);帮手电脑与已撤销的手一律回 not_own。 */
    async projectMemory(handId: string, raw: unknown): Promise<CliProjectContextResponseT> {
      const cred = deps.credential(handId), mine = own.active(handId, cred?.token)
      if (!cred || !mine) { db.transaction(() => letGo(handId))(); return { ok: false, error: 'not_own' } }
      const parsed = CliProjectContextRequest.safeParse(raw)
      if (!parsed.success) return { ok: false, error: 'invalid_body' }
      if (!deps.projectMemory) return { ok: false, error: 'unavailable' }
      const cwd = virtualProjectPath(parsed.data.project, handId)
      noteProjectFingerprint(db, cwd, parsed.data.project.folderId, handId, now())
      const res = await deps.projectMemory({ source: 'claude', session_id: `follow:${handId}`, cwd }, REMOTE_MEMORY_BUDGET_MS)
      // await 期间主人可能已撤销这台电脑:返回前再验一次,绝不把近况发给已撤销的手。
      const after = deps.credential(handId)
      if (!after || !own.active(handId, after.token)) return { ok: false, error: 'not_own' }
      // 没查完、出错不是「没有近况」:照实说这次没有,别让那头拿一份空的盖掉存着的好的。
      if (res.reason === 'timeout' || res.reason === 'error') return { ok: false, error: 'unavailable' }
      const checked = CliProjectContextResponse.safeParse({ ok: true, context: res.context, reason: res.reason })
      return checked.success ? checked.data : { ok: false, error: 'failed' }
    },
    /** 是不是主人自己的电脑(凭据还对得上、开关开着)。 */
    mine(handId: string): boolean {
      return own.active(handId, deps.credential(handId)?.token) !== null
    },
    /** 登记清掉了、事还在的老会话:只有一直是那只手送来的才能接着写。 */
    ownsUnregistered(handId: string, sessionId: string): boolean {
      const bound = matters.findBySurface('cli', sessionId)
      if (!bound || followedBy(bound.id) === handId) return true
      const turns = log.turns(bound.id)
      return turns.length > 0 && turns.every(t => t.policy?.['originAgent'] === handId)
    },
    /**
     * 钩子事件 / 权限请求落登记处之前换个说法:路径换成家里的虚拟路径,不带记录路径。
     * 不归这里管(本机的、帮手的、老版本的手)⇒ 原样;会话号是别人的 ⇒ null,不许写。
     */
    relabel<T extends Incoming>(ev: T): (T & { mirrored?: boolean }) | null {
      const hand = ev.origin_agent
      if (!hand) return ev
      const bound = matters.findBySurface('cli', ev.session_id), owner = bound && followedBy(bound.id)
      if (owner && owner !== hand) return null
      const cred = deps.credential(hand), mine = own.active(hand, cred?.token)
      if (!owner && !mine?.source) return ev
      // 关了开关:已有的那件事不再写内容,但也不能一直显示在做
      if (owner && !mine) db.transaction(() => letGo(hand))()
      const computer = cred?.name ?? hand
      const folder = ev.cwd.split(/[\\/]/).filter(Boolean).pop() ?? ev.source
      const path = virtualProjectPath({ folder }, hand)
      const id = owner ? bound!.id : db.transaction(() => adopt(hand, computer, { session_id: ev.session_id, source: ev.source, title: folder, path, at: now() }))()
      if (!id) return null
      const { transcript_path: _elsewhere, ...rest } = ev
      return { ...rest, cwd: registered(ev.session_id)?.cwd || matters.get(id)?.projectPath || path, machine: computer, mirrored: true } as T & { mirrored: boolean }
    },
  }
}
export type FollowHome = ReturnType<typeof makeFollowHome>
