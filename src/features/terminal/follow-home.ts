/**
 * follow-home.ts —— 家里这头:主人自己另一台电脑上的会话落进家里(设计稿 2026-12-17-one-cc-many-computers-design.md ①)。
 * - 身份只认加密连接的那只手,加上家里登记的「我的电脑」;报文里自称什么不算。每一批都现查,撤销立刻生效。
 * - 数据和「收到第几号」在同一个事务里落:断在哪里都能从家里记的那一号接着送,重复送到不多一份。
 * - 那边的路径不进来,项目用虚拟路径表示(domain/remote-project.ts);不推通知,不经过 cliEvents。
 */
import { CliSyncRequest, type CliSyncResponseT, type CliSyncSessionT } from '@wechat-cc/protocol/desktop-api'
import type { Db } from '../../lib/db'
import { makeMatterLog } from '../../adapters/store/matter-log'
import { makeMatterStore } from '../../adapters/store/matters-store'
import type { OwnComputers } from '../../adapters/store/own-computers'
import { parseVirtualProject, virtualProjectPath } from '../../domain/remote-project'
import type { CliSessionStore } from '../../ports/cli-session'
import type { MatterItemKind } from '../../ports/matters'
import { ACTIVITY_TEXT_MAX, stepText } from './cli-activity'

const KIND: Record<CliSyncSessionT['steps'][number]['who'], MatterItemKind> = { you: 'user_message', said: 'agent_message', step: 'tool_call' }
type Incoming = { session_id: string; source: string; cwd: string; machine?: string | undefined; origin_agent?: string | undefined; transcript_path?: string | undefined }

export function makeFollowHome(deps: {
  db: Db
  own: OwnComputers
  sessions: Pick<CliSessionStore, 'touch' | 'seen'>
  /** 这只手现在的凭据和名字,每次现读配置;已撤销 ⇒ null。 */
  credential: (handId: string) => { token: string; name: string } | null
  now?: () => number
}) {
  const { db, own, sessions } = deps
  const now = deps.now ?? (() => Date.now())
  // 补送几天前的会话:时间记当时的,不冒到最前面
  let clock = 0
  const log = makeMatterLog(db, () => clock), matters = makeMatterStore(db, () => clock)
  /** 这次开机以来送过会话的手。老版本的手不在里面,它的事件照旧自己写轮。 */
  const syncing = new Set<string>()

  const registered = (sessionId: string) => db.query<{ cwd: string; origin: string | null }, [string]>('SELECT cwd, origin_agent AS origin FROM cli_sessions WHERE session_id=?').get(sessionId)
  const followedBy = (matterId: string) => db.query<{ hand: string }, [string]>('SELECT hand_id AS hand FROM followed_matters WHERE matter_id=?').get(matterId)?.hand ?? null
  const running = (matterId: string) => db.query<{ id: string }, [string]>("SELECT id FROM matter_turns WHERE matter_id=? AND status='running'").all(matterId)
  const turnOf = (matterId: string, id: string) => db.query<{ id: string; status: string }, [string, string]>('SELECT id, status FROM matter_turns WHERE matter_id=? AND run_id=?').get(matterId, `follow:${id}`)

  /** 这个会话在家里的那件事;没有就建。会话号是别人的 ⇒ null。 */
  function adopt(handId: string, computer: string, s: { session_id: string; title: string; path: string; at: number }): string | null {
    const row = registered(s.session_id)
    if (row && row.origin !== handId) return null
    const bound = matters.findBySurface('cli', s.session_id)
    if (bound) {
      const hand = followedBy(bound.id)
      if (hand) return hand === handId ? bound.id : null
      // 升成「我的电脑」之前,只靠钩子记下的那份(只有最后一句):收起来,换成完整的。登记已经清掉、说不清是谁的就不动。
      if (!row) return null
      clock = now()
      for (const t of running(bound.id)) log.finishTurn(t.id, { status: 'interrupted', errorCode: 'followed' })
      db.query("DELETE FROM matter_bindings WHERE surface='cli' AND surface_key=?").run(s.session_id)
      matters.setLifecycle(bound.id, 'archived')
    }
    clock = s.at
    const m = matters.create({ kind: 'terminal', title: s.title, projectPath: s.path, origin: 'cli' })
    matters.bind(m.id, 'cli', s.session_id)
    db.query('INSERT INTO followed_matters(matter_id,hand_id,computer) VALUES(?,?,?)').run(m.id, handId, computer)
    return m.id
  }

  function land(handId: string, computer: string, s: CliSyncSessionT): void {
    // 那边的钟走快了也不写出未来的时间
    const past = (t: number) => Math.min(t, now())
    const path = virtualProjectPath(s.project, handId)
    const title = s.title.trim() || parseVirtualProject(path)!.name
    const id = adopt(handId, computer, { session_id: s.session_id, title, path, at: past(s.created_at) })
    if (!id) return
    // 钩子先到时建的那件事只知道文件夹名;第一批内容到了再换成认得出的项目
    db.query('UPDATE matters SET project_path=?, title=? WHERE id=? AND project_path<>? AND NOT EXISTS (SELECT 1 FROM matter_turns WHERE matter_id=matters.id)').run(path, title, id, path)
    for (const t of s.turns) {
      let turn = turnOf(id, t.id)
      if (!turn) {
        clock = past(t.started_at)
        turn = log.startTurn({ matterId: id, executor: s.source, runId: `follow:${t.id}`, startedAt: clock,
          policy: { cwd: path, machine: computer, originAgent: handId, ...(t.automated ? { automated: true } : {}) } })
      }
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
    if (s.ended && !running(id).length && log.state(id)?.state !== 'done') log.setState(id, 'done')
    sessions.touch({ session_id: s.session_id, source: s.source, cwd: path, machine: computer, origin_agent: handId }, active)
    if (asked) sessions.seen(s.session_id, asked, { promptAt: asked })
  }

  return {
    apply(handId: string, raw: unknown): CliSyncResponseT {
      const cred = deps.credential(handId), mine = own.active(handId, cred?.token)
      if (!cred || !mine) { syncing.delete(handId); return { ok: false, error: 'not_own' } }
      const parsed = CliSyncRequest.safeParse(raw)
      if (!parsed.success) return { ok: false, error: 'invalid_body' }
      syncing.add(handId)
      const { source, batch } = parsed.data
      const through = mine.source === source ? mine.through : 0
      if (!batch) return { ok: true, through }
      if (batch.from !== through || batch.through < through) return { ok: false, error: 'out_of_step', through }
      db.transaction(() => {
        for (const s of batch.sessions) land(handId, cred.name, s)
        own.advance(handId, source, batch.through)
      })()
      return { ok: true, through: batch.through }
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
      const cred = deps.credential(hand)
      if (!owner && !(syncing.has(hand) && own.active(hand, cred?.token))) return ev
      const computer = cred?.name ?? hand
      const folder = ev.cwd.split(/[\\/]/).filter(Boolean).pop() ?? ev.source
      const path = virtualProjectPath({ folder }, hand)
      const id = owner ? bound!.id : db.transaction(() => adopt(hand, computer, { session_id: ev.session_id, title: folder, path, at: now() }))()
      if (!id) return null
      const { transcript_path: _elsewhere, ...rest } = ev
      return { ...rest, cwd: registered(ev.session_id)?.cwd || matters.get(id)?.projectPath || path, machine: computer, mirrored: true } as T & { mirrored: boolean }
    },
  }
}
export type FollowHome = ReturnType<typeof makeFollowHome>
