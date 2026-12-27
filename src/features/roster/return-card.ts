import type { Db } from '../../lib/db'
import { allowedTopicEntryIds, localTopicContext } from '../../lib/topic-provenance'

const DECIDED_MAX = 5

/** 这条会话里定下来、现在还算数的几件事,新的在前(设计稿 2026-12-26 第 4 条)。 */
export function decidedIn(db: Db, owner: string, sessionId: string): string[] {
  const rows = db.query<{ id: string; line: string }, [string, string]>(`
    SELECT e.id, e.line FROM topic_entries e JOIN threads t ON t.id=e.thread_id
      JOIN matter_bindings b ON b.matter_id=e.matter_id AND b.surface='cli'
    WHERE t.chat_id=? AND b.surface_key=? AND e.kind='decision' AND e.status='live'
    ORDER BY e.updated_ts DESC, e.id`).all(owner, sessionId)
  const allowed = allowedTopicEntryIds(db, localTopicContext(owner), rows.map(r => r.id))
  return [...new Set(rows.filter(r => allowed.has(r.id)).map(r => r.line))].slice(0, DECIDED_MAX)
}
