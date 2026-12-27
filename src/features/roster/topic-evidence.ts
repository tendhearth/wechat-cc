import { progressWords, type PlaceT } from '@wechat-cc/protocol'
import { redactSecrets } from '../../domain/cli-transcript'
import { withoutLocalPaths } from '../../domain/matters/share-scope'
import type { Db } from '../../lib/db'
import { allowedTopicEntryIds, localTopicContext, topicMatterAccess } from '../../lib/topic-provenance'

/** 只在主人点名话题时读。挂账表的名字和私密标记可能落后，必须回原表核对。 */
export function topicEvidence(db: Db, owner: string, id: string) {
  const topic = db.query<{ title: string }, [string, string]>(
    'SELECT title FROM threads WHERE chat_id=? AND id=? AND private=0').get(owner, id)
  if (!topic) return null
  const rows = db.query<{ id: string; kind: string; line: string }, [string]>(`
    SELECT id, kind, line FROM topic_entries WHERE thread_id=? AND status='live' AND kind IN ('decision','commitment')
    ORDER BY updated_ts DESC, id DESC LIMIT 64`).all(id)
  const allowed = allowedTopicEntryIds(db, localTopicContext(owner), rows.map(e => e.id))
  const latest = (kind: string) => rows.find(e => e.kind === kind && allowed.has(e.id))?.line
  return { title: topic.title, decision: latest('decision'), commitment: latest('commitment') }
}

// 没有近期任务时，只拿公开话题最近一条有效的记录，点开回话题本身。
// 整张表一次查询；不把记忆推断成正在执行的任务，也不回退到失效的旧缓存。
export function showTopicNotes(db: Db, owner: string, byId: Map<string, PlaceT>) {
  if (!byId.size) return
  type Note = { topic: string; title: string; id: string | null; kind: string; line: string; at: string }
  const notes = db.query<Note, [string, string]>(`
    SELECT t.id AS topic, t.title, e.id, e.kind, e.line, e.updated_ts AS at
    FROM threads t LEFT JOIN topic_entries e ON e.id=(
      SELECT id FROM topic_entries WHERE thread_id=t.id AND status='live' ORDER BY updated_ts DESC,id DESC LIMIT 1)
    WHERE t.chat_id=? AND t.private=0 AND t.id IN (SELECT value FROM json_each(?))`).all(owner, JSON.stringify([...byId.keys()]))
  const allowed = allowedTopicEntryIds(db, localTopicContext(owner), notes.flatMap(n => n.id ? [n.id] : []))
  for (const note of notes) {
    const place = byId.get(note.topic)
    if (!place || place.name !== note.title) continue
    place.opensTopic = note.topic
    const at = Date.parse(note.at)
    if (!note.id || !allowed.has(note.id) || !Number.isFinite(at) || !note.line?.trim()) continue
    const state = note.kind === 'decision' || note.kind === 'commitment' ? note.kind : 'remembered'
    place.line = note.line
    place.updatedAt = Math.max(place.updatedAt ?? 0, at)
    place.progress = { state, ...progressWords(state), at, blocked: 0, active: 0, target: { kind: 'topic', id: note.topic } }
  }
}

/** 只取已收尾的最新一轮，末次补充之后的回答。没有回答就留空，不向前翻。 */
export function taskReport(db: Db, owner: string, id: string): string | undefined {
  if (!topicMatterAccess(db, localTopicContext(owner), [id]).entryAllowed.has(id)) return
  const row = db.query<{ text: string; project: string | null }, [string]>(`
    SELECT substr(json_extract(i.payload_json,'$.text'),1,1024) AS text, m.project_path AS project
    FROM matters m JOIN matter_turns t ON t.id=(SELECT id FROM matter_turns WHERE matter_id=m.id ORDER BY seq DESC LIMIT 1)
      JOIN matter_items i ON i.matter_id=m.id AND i.turn_id=t.id
    WHERE m.id=? AND m.kind='task' AND m.archived_at IS NULL AND t.status='completed'
      AND i.kind='agent_message' AND i.status='completed'
      AND i.seq>coalesce((SELECT max(seq) FROM matter_items WHERE matter_id=m.id AND kind='user_message'),0)
    ORDER BY i.seq DESC LIMIT 1`).get(id)
  return row?.text ? withoutLocalPaths(redactSecrets(row.text), row.project).trim() || undefined : undefined
}
