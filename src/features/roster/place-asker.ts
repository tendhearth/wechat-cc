/**
 * place-asker.ts —— 拿不准的归属问主人一下(话题当骨架 3c,设计稿 2026-12-20-topics-as-backbone-design.md §2「拿不准 ⇒ 问主人」、§3)。
 *
 * 挂过去?(link):一个还没挂上的文件夹
 *   - 名字同时对上两个以上话题 ⇒ 问最近有动静的那个;
 *   - 名字对不上,但「像」:话题标题 / 别名包含文件夹名、文件夹名包含话题标题 / 别名(都至少 3 个字),或话题摘要 / 描述里出现文件夹名 ⇒ 问。
 * 改名?(rename):一个话题下最近 30 天有动静的文件夹只剩一个,名字和话题名、别名都不同 ⇒ 问「改叫它吗」。
 * 只看名字、别名、标题、摘要、描述、文件夹最近动静;不调模型、不扫对话正文。私人话题不问。
 * 拒绝过(folder_topic_refusals)、答过「不是」的不问;「先不管」30 天后才可能再问(place-questions)。
 * 一次只问一件是读的时候挑(places-reader):这里把拿不准的都记下来。
 */
import type { Db } from '../../lib/db'
import { TOPIC_ROOT, type FolderTopics } from '../../adapters/store/folder-topics'
import type { PlaceQuestions } from '../../adapters/store/place-questions'

type Identity = { names: string[] } | null
const norm = (s: string) => s.normalize('NFKC').trim().toLowerCase()
const MIN = 3
export const RECENT_MS = 30 * 86_400_000

export interface PlaceAskerDeps {
  db: Db
  owner: () => string | null
  folderTopics: Pick<FolderTopics, 'list' | 'refused'>
  questions: Pick<PlaceQuestions, 'ask' | 'find'>
  roots: () => string[]
  identify: (root: string) => Promise<Identity>
  now?: () => number
  log?: (line: string) => void
}

type Topic = { id: string; title: string; aliases: string; summary: string; description: string; last_active: string }

export function makePlaceAsker(deps: PlaceAskerDeps) {
  return {
    async run(): Promise<{ asked: number }> {
      const owner = deps.owner()
      if (!owner) return { asked: 0 }
      const now = deps.now?.() ?? Date.now()
      try {
        const db = deps.db
        const topics = db.query<Topic, [string]>(`SELECT id, title, aliases, summary, description, last_active FROM threads
          WHERE chat_id = ? AND private = 0 AND status <> 'done'`).all(owner)
        const keys = (t: Topic) => [t.title, ...parseList(t.aliases)].map(norm).filter(Boolean)
        const recent = (xs: Topic[]) => [...xs].sort((a, b) => b.last_active.localeCompare(a.last_active))[0]
        const said = (root: string, kind: 'link' | 'rename', topicId: string) => deps.questions.find(root, kind, topicId)?.state === 'no'
        const links = deps.folderTopics.list()
        const linked = new Set(links.map(l => l.root))
        const merged = new Set(db.query<{ from_root: string }, []>('SELECT from_root FROM place_merges WHERE undone_at IS NULL').all().map(r => r.from_root))
        const display = (root: string, names: string[]) =>
          db.query<{ name: string }, [string]>('SELECT name FROM places WHERE root = ?').get(root)?.name?.trim() || names[0] || root.split('/').filter(Boolean).pop() || root
        let asked = 0

        // 挂过去?
        for (const root of [...new Set(deps.roots())]) {
          if (!root || root.startsWith(TOPIC_ROOT) || root.includes('/-/') || linked.has(root) || merged.has(root)) continue
          let id: Identity = null
          try { id = await deps.identify(root) } catch { /* 认不出就用文件夹名 */ }
          const raw = (id?.names.length ? id.names : [root.split('/').filter(Boolean).pop() ?? '']).map(n => n.trim()).filter(Boolean)
          const names = raw.map(norm).filter(Boolean)
          if (!names.length) continue
          const allowed = topics.filter(t => !deps.folderTopics.refused(root, t.id) && !said(root, 'link', t.id))
          const exact = allowed.filter(t => keys(t).some(k => names.includes(k)))
          // 挂账那一趟只在「拒过的也算上」时名字恰好对上一个话题才自己挂;对上好几个它就不动,得这里问
          const linkerTakes = topics.filter(t => keys(t).some(k => names.includes(k))).length === 1
          const like = exact.length ? [] : allowed.filter(t => names.some(n => n.length >= MIN && (
            keys(t).some(k => k.length >= MIN && (k.includes(n) || n.includes(k))) || norm(`${t.summary}\n${t.description}`).includes(n))))
          // 名字只对上一个话题时挂账那一趟会自动挂,这里不问
          const pick = exact.length >= 2 ? recent(exact) : exact.length === 1 ? (linkerTakes ? undefined : exact[0]) : recent(like)
          if (pick && deps.questions.ask({ root, kind: 'link', topicId: pick.id, proposedTitle: display(root, raw) }, now)) asked++
        }

        // 改名?
        const lastBusy = db.query<{ at: number | null }, [string]>('SELECT MAX(updated_at) AS at FROM matters WHERE project_path = ?')
        const byTopic = new Map<string, string[]>()
        for (const l of links) if (!l.private) byTopic.set(l.topicId, [...(byTopic.get(l.topicId) ?? []), l.root])
        for (const t of topics) {
          const roots = byTopic.get(t.id) ?? []
          const busy = roots.filter(r => (lastBusy.get(r)?.at ?? 0) >= now - RECENT_MS)
          if (busy.length !== 1) continue
          const root = busy[0]!
          const name = display(root, [])
          if (keys(t).includes(norm(name)) || said(root, 'rename', t.id)) continue
          if (deps.questions.ask({ root, kind: 'rename', topicId: t.id, proposedTitle: name }, now)) asked++
        }
        return { asked }
      } catch (err) {
        deps.log?.(`place ask failed: ${err instanceof Error ? err.message : String(err)}`)
        return { asked: 0 }
      }
    },
  }
}

function parseList(v: string): string[] {
  try { const x = JSON.parse(v); return Array.isArray(x) ? x.map(String) : [] } catch { return [] }
}
