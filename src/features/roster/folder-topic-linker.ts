/**
 * folder-topic-linker.ts —— 挂账:能确定属于哪个话题的文件夹自动挂上(设计稿 2026-12-20-topics-as-backbone-design.md §1、§2)。
 * 「确定」= 文件夹名(仓库名)正好等于一个话题的标题或别名。不调模型。
 * 不用「在这个文件夹里聊过哪个话题」(历史 cwd):杂事文件夹里聊过很多话题,2026-12-21 拿大脑库预演时
 * gemini_杂事 → bx、codex_杂事 → Compass 都是这么挂错的。也不走 makeProjectTopicResolver 的「同名两个文件夹就不认名字」:
 * 旧本机路径和手送来的根还没并上时同名,但两边该挂的是同一个话题。
 * 挂上以后,「地方」里存着的文件夹行并进话题行(place_merges reason = topic),撤销过的那一对不再挂。
 */
import type { Db } from '../../lib/db'
import { makeThreadsStore } from '../../lib/threads-store'
import { virtualIdentity } from '../../domain/remote-project'
import { topicRoot, TOPIC_ROOT, type FolderTopicLink, type FolderTopics } from '../../adapters/store/folder-topics'
import type { PlaceMerges } from '../../adapters/store/place-merges'

type Identity = { key: string; roots: string[]; names: string[]; repo?: string }
const norm = (s: string) => s.normalize('NFKC').trim().toLowerCase()

export interface FolderTopicLinkerDeps {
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
  const given = deps.identify ?? (async (p: string) => virtualIdentity(p))
  // 认不出的路径(比如旧大脑留下、这台上不存在的本机路径)⇒ 用文件夹名当名字
  const byPath = async (p: string) => (await given(p)) ?? { key: `path:${p}`, roots: [p], names: [p.split('/').filter(Boolean).pop() ?? p] }
  /** 并过的文件夹(旧本机路径 → 手送来的那个根、/-/ → 带哈希的)按存活的那个认:否则同名会被 resolver 当成两个项目而不认名字。 */
  const folderAliases = () => {
    const step = new Map(deps.merges.list().filter(m => !m.undoneAt && m.reason !== 'topic').map(m => [m.fromRoot, m.intoRoot]))
    const out = new Map<string, string>()
    for (const from of step.keys()) {
      let to = step.get(from)!, hops = 0
      while (step.has(to) && hops++ < 16) to = step.get(to)!
      out.set(from, to)
    }
    return out
  }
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
        const aliases = folderAliases()
        const identify = (p: string) => byPath(aliases.get(p) ?? p)
        const roots = [...new Set(deps.roots())].filter(r => r && !r.startsWith(TOPIC_ROOT) && !aliases.has(r) && !linkedRoots.has(r))
        const fresh: FolderTopicLink[] = []
        for (const root of roots) {
          const names = new Set((await identify(root))?.names.map(norm) ?? [])
          const named = candidates.filter(c => [c.title, ...c.aliases].some(k => names.has(norm(k))))
          const t = named.length === 1 ? named[0] : undefined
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
