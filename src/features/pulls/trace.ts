/**
 * 一条 PR 是哪条终端会话开的:会话的记录里写着它的链接,开出来以后最早写到的那条就是(评审它的都在后面)。
 * 按那一步自己的时间比,不按进库的先后:主人另一台电脑上的会话是后来才跟到这里的,补来以后认得回来。
 */
import type { Db } from '../../lib/db'

const LINK = /github\.com\/([A-Za-z0-9-]+\/[A-Za-z0-9._-]+)\/pull\/(\d{1,9})(?!\d)/g
/** 一步写进去以后还会就地补全几次(边说边写):每次多往回看这么多条。 */
const AGAIN = 2_000

export type Trace = (repo: string, n: number) => string | null

export function makeTrace(db: Db): { scan(since: number): void; of: Trace } {
  const first = new Map<string, { session: string; at: number }>()
  let upTo = 0, from = Infinity
  // CROSS JOIN 定死先按编号走:让 SQLite 自己挑,会先把每条会话的历史翻一遍
  const rows = db.query<{ at: number; payload: string; session: string }, [number, number]>(`
    SELECT COALESCE(json_extract(i.payload_json,'$.at'), i.created_at) AS at, i.payload_json AS payload, b.surface_key AS session
    FROM matter_items i CROSS JOIN matter_bindings b ON b.matter_id=i.matter_id AND b.surface='cli'
    WHERE i.id>?1 AND i.created_at>=?2 AND i.kind IN ('agent_message','tool_call') AND i.payload_json LIKE '%/pull/%'`)
  const top = db.query<{ id: number | null }, []>('SELECT max(id) AS id FROM matter_items')
  return {
    scan(since) {
      // 出现更早开的 PR ⇒ 从头再来一遍
      if (since < from) { from = since; upTo = 0 }
      const end = top.get()?.id ?? 0
      for (const r of rows.all(Math.max(0, upTo - AGAIN), from)) {
        if (r.at < from) continue
        for (const m of r.payload.matchAll(LINK)) {
          const key = `${m[1]!.toLowerCase()}#${m[2]}`, was = first.get(key)
          if (!was || r.at < was.at) first.set(key, { session: r.session, at: r.at })
        }
      }
      upTo = end
    },
    of: (repo, n) => first.get(`${repo.toLowerCase()}#${n}`)?.session ?? null,
  }
}
