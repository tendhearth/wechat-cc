/**
 * agy-follow.ts —— agy(Antigravity / Gemini CLI)的对话也算终端会话(计划 2026-12-21-agy-follow.md)。
 * agy 没有钩子:手那台每分钟只读一次它的对话库 `~/.gemini/antigravity-cli/conversation_summaries.db`,
 * 把有真实工作目录的对话记成本机的 `cli_sessions` 行 + 一件 kind='terminal' 的事;主人每说一句
 * (`last_user_input_time` 变了)记一轮,轮里一句「你说的」= `preview`(实测几乎都出自主人的话)。
 * 之后和 Claude / Codex 一样由 follow-hand 送家里。只送标题、项目、时间、主人那一句;agent 的回答、摘要、全文索引都不读。
 */
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { openSqlite } from '../../lib/runtime/sqlite'
import { temporary } from '../../lib/topic-provenance'
import type { MatterLog, MatterStore } from '../../ports/matters'
import type { CliSessionStore } from '../../ports/cli-session'
import type { TerminalTurnLog } from '../../ports/terminal-turns'
import { STEP_KEY_PREFIX } from '../../ports/terminal-steps'

const WINDOW_MS = 30 * 86_400_000, LIMIT = 200, TEXT_MAX = 2000, TITLE_MAX = 160

export interface AgyConversation { id: string; title: string; preview: string; cwd: string; modifiedAt: number; inputAt: number | null }

/** agy 存的时间是 `YYYY-MM-DD HH:MM:SS.ffffff+00:00`;0001 年 = 没有。 */
function ms(v: unknown): number | null {
  if (typeof v !== 'string') return null
  const t = Date.parse(v.replace(' ', 'T').replace(/(\.\d{3})\d+/, '$1'))
  return Number.isFinite(t) && t > Date.UTC(2000, 0, 1) ? t : null
}

/** CC 自己(或别的 app)起 agy 时工作目录在 .app 包里:那不是项目。 */
const inAppBundle = (p: string) => /\.app[/\\]Contents(?:[/\\]|$)/i.test(p)

/** 工作目录里第一个真实的(跳过临时目录和 .app 包里的);尾巴上的 / 或 \ 去掉(根目录留着)。 */
function workspace(v: string): string | null {
  let uris: unknown
  try { uris = JSON.parse(v) } catch { return null }
  if (!Array.isArray(uris)) return null
  for (const u of uris) {
    if (typeof u !== 'string' || !u.startsWith('file://')) continue
    let path: string
    try { path = fileURLToPath(u) } catch { continue }
    path = path.replace(/(?<=[^/\\:])[/\\]+$/, '')
    if (path && !temporary(path) && !inAppBundle(path)) return path
  }
  return null
}

/** agy 存时间的那种写法(字符串比较和时间先后一致)。 */
const stamp = (t: number) => new Date(t).toISOString().replace('T', ' ').slice(0, 19)

/** 要送的那几条(30 天内动过、真实工作目录、不是子对话、没被掐掉),最近的在前。读不到 ⇒ []。 */
export function readAgyConversations(path: string, now: number): AgyConversation[] {
  if (!existsSync(path)) return []
  let db: ReturnType<typeof openSqlite> | undefined
  try {
    db = openSqlite(path, { readonly: true })
    // 30 天窗口在 SQL 里先截(不再按条数截:ask_gemini 那一千多条临时目录的对话会把真实的挤出去)
    const rows = db.query<{ id: string; title: string; preview: string; ws: string; modified: string; input: string }, [string]>(`
      SELECT conversation_id AS id, title, preview, workspace_uris AS ws, last_modified_time AS modified, last_user_input_time AS input
      FROM conversation_summaries WHERE nesting_depth = 0 AND NOT killed AND last_modified_time >= ? AND workspace_uris NOT IN ('', '[]')
      ORDER BY last_modified_time DESC`).all(stamp(now - WINDOW_MS))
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
  /** 生产上是 defaultLocalRoots().agyConversations;daemon 没给就不建这个。 */
  path: string
  log: Pick<MatterLog, 'startTurn' | 'writeItem' | 'finishTurn' | 'item'>
  matters: Pick<MatterStore, 'findBySurface' | 'rename' | 'get'>
  sessions: Pick<CliSessionStore, 'touch' | 'get'>
  turns: Pick<TerminalTurnLog, 'ensure'>
  machine: string
  now?: () => number
}) {
  const path = deps.path
  return {
    run(): { recorded: number } {
      const now = deps.now?.() ?? Date.now()
      let recorded = 0
      for (const c of readAgyConversations(path, now)) {
        const known = deps.sessions.get(c.id)
        if (known && known.source !== 'agy') continue   // 号撞上别的来源的会话:不碰
        // 水位线取两个时间里晚的那个:agy 有时先记输入、后改「最后改动」
        const mark = Math.max(c.modifiedAt, c.inputAt ?? 0)
        if (known && known.last_event_at >= mark) continue
        const ident = { session_id: c.id, source: 'agy' as const, cwd: c.cwd, machine: deps.machine }
        const matterId = deps.turns.ensure(ident)
        const title = c.title.slice(0, TITLE_MAX)
        if (title && deps.matters.get(matterId)?.title !== title) deps.matters.rename(matterId, title)
        const key = `${STEP_KEY_PREFIX}agy:${c.id}:${c.inputAt}`
        if (c.inputAt !== null && !deps.log.item(matterId, key)) {
          const turn = deps.log.startTurn({ matterId, executor: 'agy', startedAt: c.inputAt, policy: { cwd: c.cwd, machine: deps.machine } })
          // 那一句是空的(只发了图片)也写这一步:它是这一轮的记号,没有它下一分钟会再开一轮;空话不会送家里
          deps.log.writeItem({ matterId, turnId: turn.id, kind: 'user_message', status: 'completed', key, payload: { kind: 'you', text: c.preview.slice(0, TEXT_MAX), at: c.inputAt } })
          deps.log.finishTurn(turn.id, { status: 'completed', endedAt: mark })
          recorded++
        }
        deps.sessions.touch(ident, mark)
      }
      return { recorded }
    },
  }
}
