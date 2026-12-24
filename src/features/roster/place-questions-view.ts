/**
 * place-questions-view.ts —— 话题当骨架 3c(设计稿 2026-12-20-topics-as-backbone-design.md §3、§5):
 * 读「地方」时把拿不准的那一件挂到正面那一行上(一次只问一件,挑最近有动静的那一行),话题行下面「原来叫 X」;
 * 主人回答时照着做(挂过去 / 改名 / 不再问 / 先收起)。文案和选项由这里给,两端照着画。
 */
import type { Db } from '../../lib/db'
import type { PlaceQuestionT, PlaceT } from '@wechat-cc/protocol'
import { recordRename } from '../../lib/topic-merges'
import { hintWrite } from '../../lib/write-hints'
import { topicRoot, type FolderTopics } from '../../adapters/store/folder-topics'
import type { PlaceMerges } from '../../adapters/store/place-merges'
import type { PlaceQuestion, PlaceQuestions } from '../../adapters/store/place-questions'

export const FORMERLY_MS = 30 * 86_400_000
export type PlaceAnswerT = 'yes' | 'yes_rename' | 'no' | 'later'

export interface PlaceAsksDeps {
  db: Db
  owner: () => string | null
  questions: Pick<PlaceQuestions, 'open' | 'get' | 'answer' | 'drop'>
  now?: () => number
}

type Topic = { id: string; title: string; aliases: string }
const norm = (s: string) => s.normalize('NFKC').trim().toLowerCase()
const topicOf = (db: Db, owner: string, id: string) =>
  db.query<Topic, [string, string]>("SELECT id, title, aliases FROM threads WHERE id = ? AND chat_id = ? AND private = 0 AND status <> 'done'").get(id, owner)
const linkedTo = (db: Db, root: string) => db.query<{ topic_id: string }, [string]>('SELECT topic_id FROM folder_topics WHERE root = ?').get(root)?.topic_id
/** 问题还成立吗:话题还在、公开、没做完;挂过去? = 文件夹还没挂;改名? = 文件夹还挂在它上面、名字还不一样。成立 ⇒ 话题。 */
function stillAsks(db: Db, owner: string, q: PlaceQuestion): Topic | undefined {
  const topic = topicOf(db, owner, q.topicId)
  if (!topic) return
  if (q.kind === 'link') return linkedTo(db, q.root) === undefined ? topic : undefined
  return norm(topic.title) !== norm(q.proposedTitle) && linkedTo(db, q.root) === q.topicId ? topic : undefined
}

function present(q: PlaceQuestion, topic: Topic): PlaceQuestionT {
  if (q.kind === 'rename') return {
    id: q.id, text: `改叫 ${q.proposedTitle} 吗?`,
    choices: [{ answer: 'yes', label: '改' }, { answer: 'no', label: '不改' }, { answer: 'later', label: '先不管' }],
  }
  const same = norm(q.proposedTitle) === norm(topic.title)
  return {
    id: q.id, text: `这是 ${topic.title} 吗?`,
    choices: [
      ...(same ? [{ answer: 'yes' as const, label: '是' }] : [
        { answer: 'yes_rename' as const, label: `是,以后叫 ${q.proposedTitle}` },
        { answer: 'yes' as const, label: `是,还叫 ${topic.title}` }]),
      { answer: 'no', label: '不是' }, { answer: 'later', label: '先不管' },
    ],
  }
}

/** 给行挂上 question / formerly(就地改)。keyOf = 行 key 的算法(placeKey)。 */
export function attachQuestions(places: PlaceT[], deps: PlaceAsksDeps, keyOf: (root: string) => string): void {
  const owner = deps.owner()
  if (!owner) return
  const now = deps.now?.() ?? Date.now()
  const byKey = new Map(places.map(p => [p.key, p]))
  // 「原来叫」:30 天内改过名,且现在的名字还是那次改的结果
  const renames = deps.db.query<{ topic_id: string; old_title: string; new_title: string }, [string, number]>(`SELECT r.topic_id, r.old_title, r.new_title FROM topic_renames r
    JOIN threads t ON t.id = r.topic_id WHERE t.chat_id = ? AND t.private = 0 AND r.at >= ? ORDER BY r.at, r.rowid`).all(owner, now - FORMERLY_MS)
  const last = new Map<string, { old_title: string; new_title: string }>()
  for (const r of renames) last.set(r.topic_id, r)
  for (const [topicId, r] of last) {
    const row = byKey.get(keyOf(topicRoot(topicId)))
    if (row && row.name === r.new_title && r.old_title !== r.new_title) row.formerly = r.old_title
  }
  // 问题:不成立的悄悄撤掉;成立的挑那一行最近有动静的一件
  let best: { row: PlaceT; q: PlaceQuestion; topic: Topic } | undefined
  for (const q of deps.questions.open()) {
    const topic = stillAsks(deps.db, owner, q)
    if (!topic) { deps.questions.drop(q.id); continue }
    const row = byKey.get(keyOf(q.kind === 'link' ? q.root : topicRoot(q.topicId)))
    if (!row) continue   // 那一行现在不在正面:等它回来再问
    if (!best || (row.updatedAt ?? 0) > (best.row.updatedAt ?? 0)) best = { row, q, topic }
  }
  if (best) best.row.question = present(best.q, best.topic)
}

export interface PlaceAnswerDeps extends PlaceAsksDeps {
  folderTopics: Pick<FolderTopics, 'link' | 'refuse' | 'retitle'>
  merges?: Pick<PlaceMerges, 'mergeInto'>
}

/** 主人的回答。问题不在 / 答过 / 话题没了 ⇒ false(404)。 */
export function answerPlaceQuestion(deps: PlaceAnswerDeps, id: number, answer: PlaceAnswerT): boolean {
  const owner = deps.owner()
  if (!owner) return false
  const now = deps.now?.() ?? Date.now()
  const db = deps.db
  return db.transaction((): boolean => {
    const q = deps.questions.get(id)
    if (!q || q.state !== 'open') return false
    const topic = stillAsks(db, owner, q)
    if (!topic) { deps.questions.drop(id); return false }
    if (answer === 'later') return deps.questions.answer(id, 'later', now)
    if (answer === 'no') {
      if (q.kind === 'link') deps.folderTopics.refuse(q.root, q.topicId, now)
      return deps.questions.answer(id, 'no', now)
    }
    if (answer === 'yes_rename' && q.kind !== 'link') return false
    const rename = q.kind === 'rename' || answer === 'yes_rename'
    const title = rename ? q.proposedTitle : topic.title
    if (rename && title !== topic.title) {
      const aliases = [...new Set([...parse(topic.aliases), topic.title])].filter(a => norm(a) !== norm(title))
      db.query('UPDATE threads SET title = ?, aliases = ? WHERE id = ?').run(title, JSON.stringify(aliases), topic.id)
      recordRename(db, topic.id, topic.title, title, now)
      deps.folderTopics.retitle(topic.id, title, false)
      hintWrite(db, { kind: 'topics', chatId: owner, topicId: topic.id })
    }
    if (q.kind === 'link') {
      deps.folderTopics.link({ root: q.root, topicId: q.topicId, title, private: false, how: 'owner', at: now })
      // 那一行马上并进话题行,不等下一趟挂账
      deps.merges?.mergeInto(q.root, topicRoot(q.topicId), 'topic', now)
      // 同一个文件夹别的「是不是 X」不用再问了
      for (const other of deps.questions.open()) if (other.id !== id && other.kind === 'link' && other.root === q.root) deps.questions.drop(other.id)
    }
    return deps.questions.answer(id, 'yes', now)
  })()
}

function parse(v: string): string[] {
  try { const x = JSON.parse(v); return Array.isArray(x) ? x.map(String) : [] } catch { return [] }
}
