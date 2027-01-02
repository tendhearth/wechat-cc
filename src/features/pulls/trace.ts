/**
 * 一条 PR 是哪条终端会话开的:开出来以后马上写到它链接的那条(实测都在 12 分钟内);过了很久才提到的是评审、列清单的,
 * 开出来之前就写着这个编号的是猜的,都不算。没有这样的会话就说认不出,不硬认。
 * 按那一步自己的时间比,不按进库的先后:主人另一台电脑上的会话是后来才跟到这里的,补来以后认得回来。
 */
import type { Db } from '../../lib/db'

const LINK = /github\.com\/([A-Za-z0-9-]+\/[A-Za-z0-9._-]+)\/pull\/(\d{1,9})(?!\d)/g
/** 一步写进去以后还会就地补全几次(边说边写):每次多往回看这么多条。 */
const AGAIN = 2_000
const BEFORE_MS = 60_000, AFTER_MS = 30 * 60_000

export type Trace = (repo: string, n: number, created: number) => string | null

export function makeTrace(db: Db): { scan(created: number): void; of: Trace } {
  /** 每条 PR:提到它的会话 → 各次的时间。 */
  const said = new Map<string, Map<string, Set<number>>>()
  let upTo = 0, from = Infinity
  // CROSS JOIN 定死先按编号走:让 SQLite 自己挑,会先把每条会话的历史翻一遍
  const rows = db.query<{ at: number; payload: string; session: string }, [number, number]>(`
    SELECT COALESCE(json_extract(i.payload_json,'$.at'), i.created_at) AS at, i.payload_json AS payload, b.surface_key AS session
    FROM matter_items i CROSS JOIN matter_bindings b ON b.matter_id=i.matter_id AND b.surface='cli'
    WHERE i.id>?1 AND i.created_at>=?2 AND i.kind IN ('agent_message','tool_call') AND i.payload_json LIKE '%/pull/%'`)
  const top = db.query<{ id: number | null }, []>('SELECT max(id) AS id FROM matter_items')
  return {
    scan(created) {
      // 出现更早开的 PR ⇒ 从头再来一遍
      if (created - BEFORE_MS < from) { from = created - BEFORE_MS; upTo = 0 }
      const end = top.get()?.id ?? 0
      for (const r of rows.all(Math.max(0, upTo - AGAIN), from)) for (const m of r.payload.matchAll(LINK)) {
        const key = `${m[1]!.toLowerCase()}#${m[2]}`, by = said.get(key) ?? new Map<string, Set<number>>()
        said.set(key, by.set(r.session, (by.get(r.session) ?? new Set()).add(r.at)))
      }
      upTo = end
    },
    of(repo, n, created) {
      let best: { session: string; at: number } | null = null
      for (const [session, times] of said.get(`${repo.toLowerCase()}#${n}`) ?? []) for (const at of times) {
        if (at >= created - BEFORE_MS && at <= created + AFTER_MS && (!best || at < best.at)) best = { session, at }
      }
      return best?.session ?? null
    },
  }
}
