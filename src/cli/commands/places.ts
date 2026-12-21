// 「地方」新旧两份自动合并(v132)的查看与撤销 —— 主人说「那个合错了」时,CC 在家里那台跑这两条。
import { defineCommand } from 'citty'
import { STATE_DIR } from '../../lib/config'

async function withMerges<T>(fn: (m: import('../../adapters/store/place-merges').PlaceMerges) => T): Promise<T> {
  const { openWechatDb } = await import('../../lib/db')
  const { makePlaceMerges } = await import('../../adapters/store/place-merges')
  const { placeKey } = await import('../../features/roster')
  const db = openWechatDb(STATE_DIR)
  try { return fn(makePlaceMerges(db, placeKey)) } finally { db.close() }
}

const when = (t: number) => new Date(t).toLocaleString('zh-CN', { hour12: false })

export const placesMergesCmd = defineCommand({
  meta: { name: 'merges', description: '列出自动合并过的「地方」(旧大脑留下的那行并进了手送来的那行)' },
  args: { json: { type: 'boolean', description: 'JSON envelope' } },
  async run({ args }) {
    const list = await withMerges(m => m.list())
    if (args.json) { console.log(JSON.stringify({ ok: true, merges: list })); return }
    if (!list.length) { console.log('没有合并过的地方'); return }
    for (const m of list) {
      console.log(`#${m.id}  [${m.reason}]  ${m.fromName}  ${m.fromRoot} → ${m.intoRoot}  ${when(m.mergedAt)}${m.undoneAt ? `  (已撤销 ${when(m.undoneAt)})` : ''}`)
    }
    console.log('撤销:wechat-cc places unmerge <编号>')
  },
})

export const placesUnmergeCmd = defineCommand({
  meta: { name: 'unmerge', description: '撤销一次自动合并:旧的那行放回,新的那行恢复原样;这一对以后不再自动合' },
  args: {
    id: { type: 'positional', required: true, description: '编号(places merges 里的 #)', valueHint: 'id' },
    json: { type: 'boolean', description: 'JSON envelope' },
  },
  async run({ args }) {
    const id = Number(String(args.id).replace(/^#/, ''))
    const ok = Number.isInteger(id) && id > 0 && await withMerges(m => m.undo(id, Date.now()))
    if (args.json) { console.log(JSON.stringify({ ok, id })); if (!ok) process.exitCode = 1; return }
    if (!ok) { console.error(`没有 #${args.id},或者已经撤销过了`); process.exitCode = 1; return }
    console.log(`✅ 撤销了 #${id}:两行又各是各的,以后不会再自动合这一对`)
  },
})

export const placesUnlinkCmd = defineCommand({
  meta: { name: 'unlink', description: '把一个文件夹从它挂的话题上摘下来:回到自己那一行,以后不再自动挂到这个话题' },
  args: {
    root: { type: 'positional', required: true, description: '文件夹(places links 里箭头左边那一列)', valueHint: 'path' },
    json: { type: 'boolean', description: 'JSON envelope' },
  },
  async run({ args }) {
    const root = String(args.root)
    const ok = await withMerges(m => m.unlinkFolder(root, Date.now()))
    if (args.json) { console.log(JSON.stringify({ ok, root })); if (!ok) process.exitCode = 1; return }
    if (!ok) { console.error(`${root} 没挂在话题上(places links 看看)`); process.exitCode = 1; return }
    console.log(`✅ ${root} 摘下来了:回到自己那一行,以后不会再自动挂到这个话题`)
  },
})

export const placesLinksCmd = defineCommand({
  meta: { name: 'links', description: '列出文件夹挂在哪个话题上(auto = 证据唯一自动挂;owner = 主人定的)' },
  args: { json: { type: 'boolean', description: 'JSON envelope' } },
  async run({ args }) {
    const { openWechatDb } = await import('../../lib/db')
    const { makeFolderTopics } = await import('../../adapters/store/folder-topics')
    const db = openWechatDb(STATE_DIR)
    let links
    try { links = makeFolderTopics(db).list() } finally { db.close() }
    if (args.json) { console.log(JSON.stringify({ ok: true, links: links.map(l => ({ root: l.root, topicId: l.topicId, title: l.title, how: l.how })) })); return }
    if (!links.length) { console.log('还没有文件夹挂到话题上'); return }
    for (const l of links) console.log(`${l.root}  →  ${l.title}${l.private ? '(私人,不上正面)' : ''}  [${l.how}]`)
    console.log('挂错了:wechat-cc places unlink <文件夹>')
  },
})

export const placesCmd = defineCommand({
  meta: { name: 'places', description: '「地方」(项目那几行):查看 / 撤销自动合并,看文件夹挂在哪个话题上' },
  subCommands: { merges: placesMergesCmd, unmerge: placesUnmergeCmd, links: placesLinksCmd, unlink: placesUnlinkCmd },
})
