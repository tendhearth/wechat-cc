/**
 * places-linker 模块:挂账(话题当骨架 3a,设计稿 docs/superpowers/specs/2026-12-20-topics-as-backbone-design.md)。
 * 能确定属于哪个话题的文件夹挂上去,「地方」里存着的文件夹行并进话题行。开机跑一次(不挡开机),之后每 10 分钟一次。
 */
import type { DaemonModule } from '../modules/container'
import type { Foundation } from '../foundation'
import { log } from '../../lib/log'
import { configuredOwnerChatId } from '../companion/resolve-admin'
import { makeFolderTopics } from '../../adapters/store/folder-topics'
import { makePlaceMerges } from '../../adapters/store/place-merges'
import { virtualIdentity } from '../../domain/remote-project'
import { makeFolderTopicLinker, placeKey } from '../../features/roster'
import { makeProjectTopicResolver, projectIdentity } from '../../features/terminal'

export const PLACES_LINK_MS = 10 * 60_000

export function placesLinkerModule(f: Pick<Foundation, 'db' | 'stateDir'>): DaemonModule<null> {
  return {
    name: 'places-linker',
    optional: true,
    init(ctx) {
      const linker = makeFolderTopicLinker({
        db: f.db,
        owner: () => configuredOwnerChatId(f.stateDir),
        folderTopics: makeFolderTopics(f.db),
        merges: makePlaceMerges(f.db, placeKey),
        roots: () => f.db.query<{ root: string }, []>('SELECT root FROM places UNION SELECT root FROM project_fingerprints').all().map(r => r.root),
        makeResolver: (db, owner, topics, identify, known) => makeProjectTopicResolver(db, owner, topics, identify, known),
        identify: async p => virtualIdentity(p) ?? projectIdentity(p),
        log: line => log('PLACES', line),
      })
      const link = () => linker.run()
        .then(r => { if (r.linked || r.merged) log('PLACES', `linked ${r.linked}, merged ${r.merged}`) })
        .catch(err => log('PLACES', `link failed: ${err instanceof Error ? err.message : String(err)}`))
      ctx.interval('link', PLACES_LINK_MS, link)
      ctx.onStart('link', () => { void link() })
      return null
    },
  }
}
