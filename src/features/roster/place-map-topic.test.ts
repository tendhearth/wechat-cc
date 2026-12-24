import { expect, it } from 'vitest'
import { openTestDb } from '../../lib/db'
import { makeThreadsStore } from '../../lib/threads-store'
import { topicRoot } from '../../adapters/store/folder-topics'
import { makeProjectTopicResolver } from '../terminal/project-memory'
import { placeMapEntries } from './place-map'

it('话题行的地图:这个话题从微信聊出来的条目照样在', async () => {
  const db = openTestDb(), threads = makeThreadsStore(db)
  const t = await threads.create({ chatId: 'owner', title: 'ranu', summary: '', facets: [], tags: [], private: false, episodes: [] })
  const entry = await threads.addEntry({ threadId: t, line: '微信里说过的事', kind: 'fact', source: 'chat', ts: '2026-11-20T12:00:00Z' })
  const root = topicRoot(t)
  const out = await placeMapEntries(db, 'owner', root, [root], () => null, (d, o, topics, roots) => makeProjectTopicResolver(d, o, topics, undefined, roots))
  expect(out.items.map(i => i.id)).toContain(`e:${typeof entry === 'string' ? entry : (entry as { id: string }).id}`)
})
