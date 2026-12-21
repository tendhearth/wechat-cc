/**
 * folder-topic-linker.ts —— 挂账:能确定属于哪个话题的文件夹自动挂上(设计稿 2026-12-20-topics-as-backbone-design.md §1、§2)。
 * 「确定」= makeProjectTopicResolver 对这个根只给出一个候选(名字 / 别名、仓库、历史 cwd),不调模型。
 * 挂上以后,「地方」里存着的文件夹行并进话题行(place_merges reason = topic),撤销过的那一对不再挂。
 */
import type { Db } from '../../lib/db'
import { makeThreadsStore } from '../../lib/threads-store'
import { virtualIdentity } from '../../domain/remote-project'
import type { MatchTopic } from '../../domain/topic-match'
import { topicRoot, TOPIC_ROOT, type FolderTopicLink, type FolderTopics } from '../../adapters/store/folder-topics'
import type { PlaceMerges } from '../../adapters/store/place-merges'

type Identity = { key: string; roots: string[]; names: string[]; repo?: string }
/** makeProjectTopicResolver 的形状(由接线处传入,功能目录之间不互相 import)。 */
export type TopicResolverFactory = (db: Db, owner: string, topics: readonly MatchTopic[], identify: (path: string) => Promise<Identity | null>, knownPaths: readonly string[]) => (path: string) => Promise<{ topicId: string | null; reason: string }>

export interface FolderTopicLinkerDeps {
  makeResolver: TopicResolverFactory
  db: Db
  owner: () => string | null
  folderTopics: FolderTopics
  merges: Pick<PlaceMerges, 'mergeInto' | 'active' | 'list' | 'undo'>
  roots: () => string[]
  /** 缺省:虚拟路径按 virtualIdentity,别的认不出(由接线处换成真的 projectIdentity)。 */
  identify?: (path: string) => Promise<Identity | null>
  now?: () => number
  log?: (line: string) => void
}

export function makeFolderTopicLinker(deps: FolderTopicLinkerDeps) {
  const identify = deps.identify ?? (async (p: string) => virtualIdentity(p))
  return {
    async run(): Promise<{ linked: number; merged: number }> {
      const none = { linked: 0, merged: 0 }
      const owner = deps.owner()
      if (!owner) return none
      const now = deps.now?.() ?? Date.now()
      try {
        // 先把要做的全算出来(会 await),再一个事务里写:中途出错就什么都不写。
        const threads = makeThreadsStore(deps.db, { filterSources: true })
        const all = await threads.list(owner)
        const byId = new Map(all.map(t => [t.id, t]))
        const survivor = (id: string) => deps.db.query<{ surviving_id: string }, [string, string]>(
          'SELECT surviving_id FROM topic_merge_aliases WHERE chat_id = ? AND old_id = ?').get(owner, id)?.surviving_id
        const existing = deps.folderTopics.list()
        const linkedRoots = new Set(existing.map(l => l.root))
        const candidates = all.filter(t => !t.private && t.status !== 'done')
        const roots = [...new Set(deps.roots())].filter(r => r && !r.startsWith(TOPIC_ROOT) && !linkedRoots.has(r))
        const resolve = deps.makeResolver(deps.db, owner, candidates.map(t => ({ id: t.id, title: t.title, summary: '', aliases: t.aliases, tags: [], lastActive: '', entries: [] })), identify, roots)
        const fresh: FolderTopicLink[] = []
        for (const root of roots) {
          const { topicId } = await resolve(root)
          const t = topicId ? byId.get(topicId) : undefined
          if (!t || deps.folderTopics.refused(root, t.id)) continue
          fresh.push({ root, topicId: t.id, title: t.title, private: false, how: 'auto', at: now })
        }
        return deps.db.transaction(() => {
          for (const l of existing) {
            if (byId.has(l.topicId)) continue
            const to = survivor(l.topicId)
            if (to && byId.has(to)) deps.folderTopics.repoint(l.topicId, to)
            else deps.folderTopics.unlink(l.root)
          }
          for (const t of all) deps.folderTopics.retitle(t.id, t.title, t.private)
          for (const l of fresh) deps.folderTopics.link(l)
          // 后来设成私人的话题:并进去的文件夹行拆回来(撤销会记下这一对,不再挂)
          for (const l of deps.folderTopics.list().filter(l => l.private)) {
            const into = topicRoot(l.topicId)
            for (const m of deps.merges.list()) if (!m.undoneAt && m.reason === 'topic' && m.intoRoot === into && m.fromRoot === l.root) deps.merges.undo(m.id, now)
            deps.folderTopics.unlink(l.root)
          }
          let merged = 0
          for (const l of deps.folderTopics.list()) if (deps.merges.mergeInto(l.root, topicRoot(l.topicId), 'topic', now)) merged++
          return { linked: fresh.length, merged }
        })()
      } catch (err) {
        deps.log?.(`folder-topic link failed: ${err instanceof Error ? err.message : String(err)}`)
        return none
      }
    },
  }
}
