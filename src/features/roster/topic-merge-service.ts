/**
 * topic-merge-service.ts —— 话题当骨架 3b(设计稿 2026-12-20-topics-as-backbone-design.md §2、§4)。
 *
 * makeTopicRepoMerger:两个话题挂着同一个仓库(同一个 host/owner/repo,或同一个 git common dir)⇒ 是一个话题,自动合。
 *   留下条目多的(一样多取先建的);名字取最近有动静那一边,另一个名字进别名。私人话题不合;主人拆开过的一对不合。
 *   只看挂账里文件夹的仓库身份,不调模型。合完以后文件夹由下一趟挂账跟到留下的话题。
 * unmergeTopic:拆开一次合并,并把当时挂在被合话题上、现在跟到了留下话题的文件夹挂回去。
 */
import type { Db } from '../../lib/db'
import { makeThreadsStore } from '../../lib/threads-store'
import { mergeRefused, undoTopicMerge, type UndoTopicMergeResult } from '../../lib/topic-merges'
import { TOPIC_ROOT, type FolderTopics } from '../../adapters/store/folder-topics'
import type { PlaceMerges } from '../../adapters/store/place-merges'

type Identity = { key: string; repo?: string }

export interface TopicRepoMergerDeps {
  db: Db
  owner: () => string | null
  folderTopics: Pick<FolderTopics, 'list'>
  identify: (root: string) => Promise<Identity | null>
  now?: () => number
  log?: (line: string) => void
}

/** 一个文件夹的仓库身份:有远端按 host/owner/repo,没有按 git common dir;认不出 ⇒ null(不参加)。 */
const repoKey = (id: Identity | null): string | null => {
  if (!id) return null
  if (id.repo) return `repo:${id.repo}`
  return id.key.startsWith('/') && !id.key.startsWith(TOPIC_ROOT) && !id.key.startsWith('/.cc-computers/') ? `git:${id.key}` : null
}

export function makeTopicRepoMerger(deps: TopicRepoMergerDeps) {
  return {
    async run(): Promise<{ merged: number }> {
      const owner = deps.owner()
      if (!owner) return { merged: 0 }
      const now = deps.now?.() ?? Date.now()
      let merged = 0
      try {
        const db = deps.db
        type T = { id: string; title: string; private: number; created_ts: string; last_active: string; n: number }
        const topics = new Map(db.query<T, [string]>(`SELECT t.id, t.title, t.private, t.created_ts, t.last_active,
          (SELECT COUNT(*) FROM topic_entries e WHERE e.thread_id = t.id) AS n FROM threads t WHERE t.chat_id = ?`).all(owner).map(t => [t.id, t]))
        const aliasOf = db.query<{ surviving_id: string }, [string, string]>('SELECT surviving_id FROM topic_merge_aliases WHERE chat_id = ? AND old_id = ?')
        const alive = (id: string) => { let at = id; for (let i = 0; i < 16 && !topics.has(at); i++) { const next = aliasOf.get(owner, at)?.surviving_id; if (!next) break; at = next } return topics.get(at) }
        const groups = new Map<string, Set<string>>()
        for (const l of deps.folderTopics.list()) {
          const t = alive(l.topicId)
          if (!t || t.private) continue
          let key: string | null = null
          try { key = repoKey(await deps.identify(l.root)) } catch { /* 认不出就不参加 */ }
          if (!key) continue
          if (!groups.has(key)) groups.set(key, new Set())
          groups.get(key)!.add(t.id)
        }
        const threads = makeThreadsStore(db)
        for (const [key, set] of groups) {
          // 前一组可能已经把这一组里的某个话题合掉了:按现在存活的那个认,去重
          const live = [...new Set([...set].map(id => alive(id)).filter((t): t is T => !!t && !t.private).map(t => t.id))]
          if (live.length < 2) continue
          const order = live.map(id => topics.get(id)!).sort((x, y) => y.n - x.n || x.created_ts.localeCompare(y.created_ts) || x.id.localeCompare(y.id))
          const keep = order[0]!
          for (const other of order.slice(1)) {
            if (mergeRefused(db, owner, other.id, keep.id)) continue
            const title = other.last_active > keep.last_active ? other.title : keep.title
            if (!await threads.merge(owner, other.id, keep.id, { how: 'auto', reason: `same-repo:${key}`, title, now })) continue
            keep.title = title
            if (other.last_active > keep.last_active) keep.last_active = other.last_active
            keep.n += other.n
            topics.delete(other.id)
            merged++
            deps.log?.(`merged topic ${other.id} into ${keep.id} (same repo ${key})`)
          }
        }
        return { merged }
      } catch (err) {
        deps.log?.(`topic repo merge failed: ${err instanceof Error ? err.message : String(err)}`)
        return { merged }   // 前面已经合了的照实报,好让挂账再跑一趟
      }
    },
  }
}

export interface UnmergeTopicDeps {
  db: Db
  owner: string
  id: number
  now: number
  folderTopics: FolderTopics
  merges: Pick<PlaceMerges, 'list' | 'undo'>
}

/** 拆开一次话题合并;当时挂在被合话题上、现在跟到了留下话题的文件夹挂回去(它的地方行由下一趟挂账并回被合话题那一行)。 */
export function unmergeTopic(d: UnmergeTopicDeps): UndoTopicMergeResult {
  return d.db.transaction((): UndoTopicMergeResult => {
    const r = undoTopicMerge(d.db, d.owner, d.id, d.now)
    if (!r.ok) return r
    const from = d.db.query<{ title: string; private: number }, [string]>('SELECT title, private FROM threads WHERE id = ?').get(r.fromId)!
    const into = `${TOPIC_ROOT}${r.intoId}`
    for (const root of r.roots) {
      const link = d.folderTopics.list().find(l => l.root === root)
      if (!link || link.topicId !== r.intoId) continue
      for (const m of d.merges.list().filter(m => !m.undoneAt && m.reason === 'topic' && m.fromRoot === root && m.intoRoot === into)) d.merges.undo(m.id, d.now)
      // 合并后那趟挂账把它从被合话题上摘下时记过「不再挂」,这里是有意挂回去,那条一起去掉
      d.db.query('DELETE FROM folder_topic_refusals WHERE root = ? AND topic_id = ?').run(root, r.fromId)
      d.folderTopics.link({ ...link, topicId: r.fromId, title: from.title, private: from.private === 1, at: d.now })
    }
    return r
  })()
}

export interface MoveFolderTopicDeps {
  db: Db
  owner: string
  folderTopics: FolderTopics
  merges: Pick<PlaceMerges, 'list' | 'undo' | 'mergeInto'>
  root: string
  from: string
  to: string
  now: number
}

/** 主人把一个文件夹从这个话题挪到另一个:撤掉它并进旧话题行的「地方」合并,改挂(主人定的),
 *  旧那一对记成「不再挂」(挂账不会再挂回去),马上并进新话题那一行。 */
export type MoveFolderTopicResult = { ok: true } | { ok: false; error: 'not_found' | 'same' | 'private_topic' }

export function moveFolderTopic(d: MoveFolderTopicDeps): MoveFolderTopicResult {
  if (d.from === d.to) return { ok: false, error: 'same' }
  return d.db.transaction((): MoveFolderTopicResult => {
    const link = d.folderTopics.list().find(l => l.root === d.root)
    if (!link || link.topicId !== d.from) return { ok: false, error: 'not_found' }
    const to = d.db.query<{ title: string; private: number }, [string, string]>('SELECT title, private FROM threads WHERE id = ? AND chat_id = ?').get(d.to, d.owner)
    if (!to) return { ok: false, error: 'not_found' }
    // 挂账每一趟都把挂在私人话题上的文件夹摘掉(私人的不上正面):挪过去也留不住,直接说
    if (to.private === 1) return { ok: false, error: 'private_topic' }
    const old = `${TOPIC_ROOT}${d.from}`
    for (const m of d.merges.list().filter(m => !m.undoneAt && m.reason === 'topic' && m.fromRoot === d.root && m.intoRoot === old)) d.merges.undo(m.id, d.now)
    d.folderTopics.refuse(d.root, d.from, d.now)
    d.db.query('DELETE FROM folder_topic_refusals WHERE root = ? AND topic_id = ?').run(d.root, d.to)
    d.folderTopics.link({ root: d.root, topicId: d.to, title: to.title, private: to.private === 1, how: 'owner', at: d.now })
    d.merges.mergeInto(d.root, `${TOPIC_ROOT}${d.to}`, 'topic', d.now)
    return { ok: true }
  })()
}
