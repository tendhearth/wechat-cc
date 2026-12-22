/**
 * places-linker 模块:挂账(话题当骨架 3a,设计稿 docs/superpowers/specs/2026-12-20-topics-as-backbone-design.md)。
 * 能确定属于哪个话题的文件夹挂上去,「地方」里存着的文件夹行并进话题行。开机跑一次(不挡开机),之后每 10 分钟一次。
 * 3b:挂完再看有没有两个话题挂着同一个仓库,有就合(能拆开:wechat-cc topics unmerge),合了再挂一趟让文件夹跟过去。
 * 3c:最后把拿不准的记成问题(正面那一行上问主人一下)。
 */
import type { DaemonModule } from '../modules/container'
import type { Foundation } from '../foundation'
import { log } from '../../lib/log'
import { configuredOwnerChatId } from '../companion/resolve-admin'
import { makeFolderTopics } from '../../adapters/store/folder-topics'
import { makePlaceMerges } from '../../adapters/store/place-merges'
import { virtualIdentity } from '../../domain/remote-project'
import { linkerRoots, makeFolderTopicLinker, makePlaceAsker, makeTopicRepoMerger, placeKey } from '../../features/roster'
import { makePlaceQuestions } from '../../adapters/store/place-questions'
import { projectIdentity } from '../../features/terminal'

export const PLACES_LINK_MS = 10 * 60_000

export function placesLinkerModule(f: Pick<Foundation, 'db' | 'stateDir'>): DaemonModule<null> {
  return {
    name: 'places-linker',
    optional: true,
    init(ctx) {
      const owner = () => configuredOwnerChatId(f.stateDir)
      const folderTopics = makeFolderTopics(f.db)
      const identify = async (p: string) => virtualIdentity(p) ?? projectIdentity(p)
      const linker = makeFolderTopicLinker({
        db: f.db,
        owner,
        folderTopics,
        merges: makePlaceMerges(f.db, placeKey),
        roots: () => linkerRoots(f.db),
        identify,
        log: line => log('PLACES', line),
      })
      const merger = makeTopicRepoMerger({ db: f.db, owner, folderTopics, identify, log: line => log('PLACES', line) })
      const asker = makePlaceAsker({ db: f.db, owner, folderTopics, questions: makePlaceQuestions(f.db), roots: () => linkerRoots(f.db), identify, log: line => log('PLACES', line) })
      const once = async () => {
        const r = await linker.run()
        const m = await merger.run()
        const again = m.merged ? await linker.run() : { linked: 0, merged: 0 }
        const q = await asker.run()
        return { linked: r.linked + again.linked, merged: r.merged + again.merged, topics: m.merged, asked: q.asked }
      }
      const link = () => once()
        .then(r => { if (r.linked || r.merged || r.topics || r.asked) log('PLACES', `linked ${r.linked}, merged ${r.merged}, topics merged ${r.topics}, asked ${r.asked}`) })
        .catch(err => log('PLACES', `link failed: ${err instanceof Error ? err.message : String(err)}`))
      ctx.interval('link', PLACES_LINK_MS, link)
      ctx.onStart('link', () => { void link() })
      return null
    },
  }
}
