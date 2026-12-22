// 话题合并(话题当骨架 3b)的查看与拆开 —— 主人说「那两个不是一回事」时,CC 在家里那台跑这两条。
import { defineCommand } from 'citty'
import { STATE_DIR } from '../../lib/config'

const when = (t: number) => new Date(t).toLocaleString('zh-CN', { hour12: false })
const WHY: Record<string, string> = {
  not_found: '没有这条合并记录(topics merges 看看编号)',
  undone: '这一次已经拆开过了',
  into_gone: '留下的那个话题后来又并进了别的话题:先拆那一次(topics merges 里更晚的那条)',
  from_exists: '被合的那个话题已经在了,不用拆',
  later_merge: '留下的那个话题后来又吃进过别的话题:先拆更晚的那一次(topics merges 里同一个 → 后面的那条)',
}

/** 主人:--chat-id,或 access.json 里唯一的那个管理员(和 memory profile 一样;CLI 不链接 daemon)。 */
async function ownerOf(given: unknown): Promise<string | null> {
  if (typeof given === 'string' && given) return given
  const { join } = await import('node:path')
  const { readJsonFile } = await import('../../lib/read-json-file')
  try {
    const admins = (readJsonFile(join(STATE_DIR, 'access.json')) as { admins?: string[] }).admins ?? []
    return admins.length === 1 ? admins[0]! : null
  } catch { return null }
}

const chatIdArg = { type: 'string', description: '主人的 chat id(不给 ⇒ access.json 里唯一的管理员)', valueHint: 'id' } as const

export const topicsMergesCmd = defineCommand({
  meta: { name: 'merges', description: '列出话题合并过的记录(auto = 同一仓库自动合;owner = 主人合的)' },
  args: { 'chat-id': chatIdArg, json: { type: 'boolean', description: 'JSON envelope' } },
  async run({ args }) {
    const owner = await ownerOf(args['chat-id'])
    if (!owner) { console.error('认不出主人:access.json 里没有或不止一个管理员,用 --chat-id 指定'); process.exitCode = 1; return }
    const { openWechatDb } = await import('../../lib/db')
    const { topicMerges } = await import('../../lib/topic-merges')
    const db = openWechatDb(STATE_DIR)
    let list
    try { list = topicMerges(db).list(owner) } finally { db.close() }
    if (args.json) { console.log(JSON.stringify({ ok: true, merges: list })); return }
    if (!list.length) { console.log('没有合并过的话题'); return }
    for (const m of list) {
      console.log(`#${m.id}  [${m.how}${m.reason ? ` ${m.reason}` : ''}]  ${m.fromTitle} → ${m.intoTitle}  ${when(m.mergedAt)}${m.undoneAt ? `  (已拆开 ${when(m.undoneAt)})` : ''}`)
    }
    console.log('拆开:wechat-cc topics unmerge <编号>')
  },
})

export const topicsUnmergeCmd = defineCommand({
  meta: { name: 'unmerge', description: '拆开一次话题合并:两个话题各回各的,文件夹挂回原来的话题;这一对以后不再自动合' },
  args: {
    id: { type: 'positional', required: true, description: '编号(topics merges 里的 #)', valueHint: 'id' },
    'chat-id': chatIdArg,
    json: { type: 'boolean', description: 'JSON envelope' },
  },
  async run({ args }) {
    const id = Number(String(args.id).replace(/^#/, ''))
    const owner = await ownerOf(args['chat-id'])
    let result: { ok: boolean; why?: string; fromId?: string; intoId?: string } = { ok: false, why: 'not_found' }
    if (owner && Number.isInteger(id) && id > 0) {
      const { openWechatDb } = await import('../../lib/db')
      const { makeFolderTopics } = await import('../../adapters/store/folder-topics')
      const { makePlaceMerges } = await import('../../adapters/store/place-merges')
      const { placeKey, unmergeTopic } = await import('../../features/roster')
      const db = openWechatDb(STATE_DIR)
      try { result = unmergeTopic({ db, owner, id, now: Date.now(), folderTopics: makeFolderTopics(db), merges: makePlaceMerges(db, placeKey) }) } finally { db.close() }
    }
    if (args.json) { console.log(JSON.stringify(result.ok ? { ok: true, id } : { ok: false, id, why: result.why })); if (!result.ok) process.exitCode = 1; return }
    if (!result.ok) { console.error(owner ? WHY[result.why ?? 'not_found'] : '认不出主人:access.json 里没有或不止一个管理员,用 --chat-id 指定'); process.exitCode = 1; return }
    console.log(`✅ 拆开了 #${id}:两个话题各回各的,挂着的文件夹也回去了;以后不会再自动合这一对`)
  },
})

export const topicsCmd = defineCommand({
  meta: { name: 'topics', description: '话题:看 / 拆开合并过的话题' },
  subCommands: { merges: topicsMergesCmd, unmerge: topicsUnmergeCmd },
})
