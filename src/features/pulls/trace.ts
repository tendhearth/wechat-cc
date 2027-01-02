/**
 * 一条 PR 是哪条终端会话开的:会话的记录里写着它的链接,最早写到的那条就是。
 * 主人另一台电脑上的会话也跟到这里(follow-home),同一张表;只读,按编号往后扫,不重复翻旧的。
 */
import type { Db } from '../../lib/db'

const LINK = /github\.com\/([A-Za-z0-9-]+\/[A-Za-z0-9._-]+)\/pull\/(\d{1,9})(?!\d)/g
/** 一步写进去以后还会就地补全几次(边说边写):每次多往回看这么多条。 */
const AGAIN = 2_000

export type Trace = (repo: string, n: number) => string | null

export function makeTrace(db: Db): { scan(since: number): void; of: Trace } {
  const first = new Map<string, { session: string; id: number }>()
  let upTo = 0, from = Infinity
  const rows = db.query<{ id: number; payload: string; session: string }, [number, number]>(`
    SELECT i.id, i.payload_json AS payload, b.surface_key AS session FROM matter_items i
    JOIN matter_bindings b ON b.matter_id=i.matter_id AND b.surface='cli'
    WHERE i.id>?1 AND i.created_at>=?2 AND i.kind IN ('agent_message','tool_call') AND i.payload_json LIKE '%/pull/%' ORDER BY i.id`)
  const top = db.query<{ id: number | null }, []>('SELECT max(id) AS id FROM matter_items')
  return {
    scan(since) {
      // 出现更早开的 PR ⇒ 从头再来一遍
      if (since < from) { from = since; upTo = 0 }
      const end = top.get()?.id ?? 0
      for (const r of rows.all(Math.max(0, upTo - AGAIN), from)) {
        for (const m of r.payload.replaceAll('\\/', '/').matchAll(LINK)) {
          const key = `${m[1]!.toLowerCase()}#${m[2]}`, was = first.get(key)
          if (!was || r.id < was.id) first.set(key, { session: r.session, id: r.id })
        }
      }
      upTo = end
    },
    of: (repo, n) => first.get(`${repo.toLowerCase()}#${n}`)?.session ?? null,
  }
}
