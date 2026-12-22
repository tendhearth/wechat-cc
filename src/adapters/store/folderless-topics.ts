// 没有挂文件夹、但最近 30 天有新记忆条目或新对话的公开话题(设计稿 2026-12-20 §5 末条):
// 它们在「地方」里也成一行,点开是话题详情。
import type { Db } from '../../lib/db'
import { isScratchMatter } from '../../lib/topic-provenance'

export const FOLDERLESS_WINDOW_MS = 30 * 24 * 3600_000

export interface FolderlessTopicT {
  id: string
  title: string
  /** 最近一条记忆条目或挂着的对话动的时刻 */
  activeAt: number
  /** 最新一条还算数的记忆;没有 ⇒ null */
  line: string | null
  /** 挂着的对话(matter_topics),新的在前 */
  matterIds: string[]
}

const MATTERS_MAX = 50

export function listFolderlessTopics(db: Db, owner: string, now: number): FolderlessTopicT[] {
  const since = now - FOLDERLESS_WINDOW_MS
  const topics = db.query<{ id: string; title: string }, [string]>(`
    SELECT t.id, t.title FROM threads t
    WHERE t.chat_id = ? AND t.private = 0
      AND NOT EXISTS (SELECT 1 FROM folder_topics f WHERE f.topic_id = t.id AND f.topic_private = 0)`).all(owner)
  const lastEntry = db.query<{ line: string; created_ts: string }, [string]>(
    "SELECT line, created_ts FROM topic_entries WHERE thread_id = ? AND status != 'superseded' ORDER BY created_ts DESC, id DESC LIMIT 1")
  const linked = db.query<{ id: string; updated_at: number }, [string, number]>(`
    SELECT m.id, m.updated_at FROM matter_topics mt JOIN matters m ON m.id = mt.matter_id
    WHERE mt.thread_id = ? ORDER BY m.updated_at DESC, m.id LIMIT ?`)
  const out: FolderlessTopicT[] = []
  for (const t of topics) {
    if (isScratchMatter(t.title, null)) continue
    const entry = lastEntry.get(t.id)
    const matters = linked.all(t.id, MATTERS_MAX)
    const activeAt = Math.max(entry ? Date.parse(entry.created_ts) || 0 : 0, matters[0]?.updated_at ?? 0)
    if (activeAt < since) continue
    out.push({ id: t.id, title: t.title, activeAt, line: entry?.line ?? null, matterIds: matters.map(m => m.id) })
  }
  return out.sort((a, b) => b.activeAt - a.activeAt || a.id.localeCompare(b.id))
}
