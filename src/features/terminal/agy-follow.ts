/**
 * agy-follow.ts —— agy(Antigravity / Gemini CLI)的对话也算终端会话(计划 2026-12-21-agy-follow.md)。
 * agy 没有钩子:手那台每分钟只读一次它的对话库 `~/.gemini/antigravity-cli/conversation_summaries.db`,
 * 把有真实工作目录的对话记成本机的 `cli_sessions` 行 + 一件 kind='terminal' 的事;主人每说一句
 * (`last_user_input_time` 变了)记一轮,轮里一句「你说的」= `preview`(实测几乎都出自主人的话)。
 * 之后和 Claude / Codex 一样由 follow-hand 送家里。只送标题、项目、时间、主人那一句;agent 的回答、摘要、全文索引都不读。
 */
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { openSqlite } from '../../lib/runtime/sqlite'
import { temporary } from '../../lib/topic-provenance'
import type { MatterLog, MatterStore } from '../../ports/matters'
import type { CliSessionStore } from '../../ports/cli-session'
import type { TerminalTurnLog } from '../../ports/terminal-turns'
import { STEP_KEY_PREFIX } from '../../ports/terminal-steps'

export const AGY_DB_PATH = join(homedir(), '.gemini', 'antigravity-cli', 'conversation_summaries.db')
const WINDOW_MS = 30 * 86_400_000, LIMIT = 200, TEXT_MAX = 2000, TITLE_MAX = 160

export interface AgyConversation { id: string; title: string; preview: string; cwd: string; modifiedAt: number; inputAt: number | null }

/** agy 存的时间是 `YYYY-MM-DD HH:MM:SS.ffffff+00:00`;0001 年 = 没有。 */
function ms(v: unknown): number | null {
  if (typeof v !== 'string') return null
  const t = Date.parse(v.replace(' ', 'T').replace(/(\.\d{3})\d+/, '$1'))
  return Number.isFinite(t) && t > Date.UTC(2000, 0, 1) ? t : null
}

function workspace(v: string): string | null {
  try {
    const first = (JSON.parse(v) as unknown[]).find((u): u is string => typeof u === 'string' && u.startsWith('file://'))
    if (!first) return null
    const path = fileURLToPath(first).replace(/\/+$/, '')
    return path && !temporary(path) ? path : null
  } catch { return null }
}

/** 要送的那几条(30 天内动过、真实工作目录、不是子对话、没被掐掉),最近的在前。读不到 ⇒ []。 */
export function readAgyConversations(path: string, now: number): AgyConversation[] {
  if (!existsSync(path)) return []
  let db: ReturnType<typeof openSqlite> | undefined
  try {
    db = openSqlite(path, { readonly: true })
    const rows = db.query<{ id: string; title: string; preview: string; ws: string; modified: string; input: string }, [number]>(`
      SELECT conversation_id AS id, title, preview, workspace_uris AS ws, last_modified_time AS modified, last_user_input_time AS input
      FROM conversation_summaries WHERE nesting_depth = 0 AND NOT killed ORDER BY last_modified_time DESC LIMIT ?`).all(LIMIT * 5)
    const out: AgyConversation[] = []
    for (const r of rows) {
      const modifiedAt = ms(r.modified), cwd = workspace(r.ws)
      if (!r.id || !cwd || modifiedAt === null || modifiedAt < now - WINDOW_MS) continue
      out.push({ id: r.id, title: (r.title ?? '').trim(), preview: (r.preview ?? '').trim(), cwd, modifiedAt, inputAt: ms(r.input) })
      if (out.length >= LIMIT) break
    }
    return out
  } catch { return [] }   // 表不在、字段改了、agy 正在重建库:这一趟当没有
  finally { try { db?.close() } catch { /* 关不上也不影响下一趟 */ } }
}

export function makeAgyFollow(deps: {
  path?: string
  log: Pick<MatterLog, 'startTurn' | 'writeItem' | 'finishTurn' | 'item'>
  matters: Pick<MatterStore, 'findBySurface' | 'rename' | 'get'>
  sessions: Pick<CliSessionStore, 'touch' | 'get'>
  turns: Pick<TerminalTurnLog, 'ensure'>
  machine: string
  now?: () => number
}) {
  const path = deps.path ?? AGY_DB_PATH
  return {
    run(): { recorded: number } {
      const now = deps.now?.() ?? Date.now()
      let recorded = 0
      for (const c of readAgyConversations(path, now)) {
        const known = deps.sessions.get(c.id)
        if (known && known.source !== 'agy') continue   // 号撞上别的来源的会话:不碰
        if (known && known.last_event_at >= c.modifiedAt) continue
        const ident = { session_id: c.id, source: 'agy' as const, cwd: c.cwd, machine: deps.machine }
        const matterId = deps.turns.ensure(ident)
        const title = c.title.slice(0, TITLE_MAX)
        if (title && deps.matters.get(matterId)?.title !== title) deps.matters.rename(matterId, title)
        const key = `${STEP_KEY_PREFIX}agy:${c.id}:${c.inputAt}`
        if (c.inputAt !== null && !deps.log.item(matterId, key)) {
          const turn = deps.log.startTurn({ matterId, executor: 'agy', startedAt: c.inputAt, policy: { cwd: c.cwd, machine: deps.machine } })
          if (c.preview) deps.log.writeItem({ matterId, turnId: turn.id, kind: 'user_message', status: 'completed', key, payload: { kind: 'you', text: c.preview.slice(0, TEXT_MAX), at: c.inputAt } })
          deps.log.finishTurn(turn.id, { status: 'completed', endedAt: Math.max(c.inputAt, c.modifiedAt) })
          recorded++
        }
        deps.sessions.touch(ident, c.modifiedAt)
      }
      return { recorded }
    },
  }
}
