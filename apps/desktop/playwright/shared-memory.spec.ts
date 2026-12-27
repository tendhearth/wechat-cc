// 新的记忆页:手机 App 的画面跑在桌面里(modules/shared-memory.js + generated/shared-ui.js)。真浏览器、真打包、带桌面的 CSP;只有后台的回包是假的。
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { Page } from '@playwright/test'
import { test, expect, clickNav } from './fixtures'
import { secondaryFixtures } from './secondary-fixtures'

const item = (id: string, text: string, extra: object = {}) => ({ id, text, display: text, due: null, due_label: null, person: null, changed: false, sources: [], ...extra })
const first = () => [
  { name: '偏好', items: [
    item('aa01', '回复喜欢直接，先说结论，再说为什么。', { sources: [{ ts: '2026-11-02', excerpt: '从 备忘录 导入', kind: 'import' }] }),
    item('aa02', '周末不安排工作会议。'), item('aa03', '咖啡只喝美式，下午三点以后不喝。'),
    item('aa04', '写给外人的邮件先给草稿，看过再发；标题写清楚是哪一件事，不要客套的开头。')] },
  { name: '承诺', items: [item('bb01', '把窗边植物的照片发给阿柚。', { due: '2026-12-28', due_label: '周日' })] },
  { name: '身边的人', items: [item('cc01', '阿柚是大学同学，住在杭州，养两只猫。', { person: { name: '阿柚', rel: '大学同学' } })] },
  { name: '近况', items: [item('dd01', '在学水彩，每周三晚上有课。'), item('dd02', '打算春天搬家，还没定去哪个区。')] },
]
async function backend(page: Page) {
  let sections = first()
  let taken: Array<Record<string, unknown>> = []
  const asked: unknown[] = []
  const before = new Map<string, { sections: typeof sections; taken: typeof taken }>()
  await secondaryFixtures(page)
  await page.route('**/v1/memory/curated', r => r.fulfill({ json: { ok: true, updated_at: '2026-12-25T04:00:00Z', when_label: '今天凌晨 4 点', mood: 'steady', failures: 0, changes: [], sections } }))
  await page.route('**/v1/memory/retractions', r => r.fulfill({ json: { ok: true, items: taken } }))
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 320"><circle cx="160" cy="150" r="70" fill="none" stroke="#5a3f2d" stroke-width="4"/></svg>'
  let written = 0, reads = 0
  const words = (insight: string, at: string) => ({ at, stale: false, insight, summary: '做事先看结果，再回头补细节。对熟人直来直去，对外人会多写一句。', tags: [], groups: [
    { kind: 'traits', cards: [{ title: '直接', body: '喜欢先听结论，不爱客套。', sources: ['memory.md'] }, { title: '愿意慢慢来', body: '重要的事会放几天再定。', sources: ['memory.md', 'people.md'] }] },
    { kind: 'preferences', cards: [{ title: '写给外人的先给草稿', body: '看过再发，标题写清楚是哪一件事。', sources: ['memory.md'] }] }] })
  await page.route('**/v1/memory/portrait/view', r => {
    const updating = written > 0 && ++reads < 2
    return r.fulfill({ json: { ok: true, svg, drawn_at: '2026-09-22T08:00:00Z', updating, failed: null, words: written && !updating ? words('先说结论，也愿意等一等的人。', new Date().toISOString()) : words('先说结论的人。', '2026-08-25T06:00:00Z') } })
  })
  await page.route('**/v1/memory/portrait/update', r => { written++; return r.fulfill({ json: { ok: true } }) })
  await page.route('**/v1/memory/correct', r => {
    const body = r.request().postDataJSON() as { id: string; verdict: string; text?: string }
    asked.push(body)
    const key = `c:t${asked.length}`
    before.set(key, { sections, taken })
    for (const s of sections) for (const it of s.items) if (it.id === body.id) taken = [...taken, { key, section: s.name, text: it.text, day: '2026-12-25', verdict: body.verdict, note: '' }]
    sections = sections.map(s => ({ ...s, items: s.items.flatMap(it => it.id !== body.id ? [it] : body.text ? [item(`o:${key.slice(2)}`, body.text, { owner: true })] : []) })).filter(s => s.items.length)
    return r.fulfill({ json: { ok: true, undo: key } })
  })
  await page.route('**/v1/memory/retractions/restore', r => {
    const body = r.request().postDataJSON() as { key: string };
    ({ sections, taken } = before.get(body.key)!)
    asked.push(body)
    return r.fulfill({ json: { ok: true, restored: [], note: '已经放回记忆里了。当初随这条一起从笔记里删掉的那几行不会回来。' } })
  })
  return asked
}
/** 两个话题:一个有会话、记下来的和聊到过的话,一个空的。 */
async function topics(page: Page) {
  const asked: Array<[string, unknown]> = []
  let title = '家里的备份'
  const row = (id: string, name: string, over: object = {}) => ({ id, title: name, description: '', summary: '', bubbleState: 'open', lastRecalledAt: null, lastOpenedByOwnerAt: null, activityRevision: 1, activity: { waiting: 0, running: 0, unread: 0, lastActiveAt: Date.now() - 3 * 86_400_000 }, matterSummary: { waiting: 0, running: 0, total: 0 }, ...over })
  const first = () => row('t1', title, { summary: '备份留在本地，每周核验一次', activity: { waiting: 1, running: 0, unread: 0, lastActiveAt: Date.now() - 3_600_000 } })
  const rest = ['春天搬家', '水彩课', '阿柚的生日', '修自行车', '读书笔记'].map((name, i) => row(`t${i + 2}`, name))
  const at = new Date(Date.now() - 3_600_000).toISOString()
  await page.route('**/v1/subscribe/topics**', r => new Promise(done => setTimeout(done, 5_000)).then(() => r.fulfill({ json: { revision: 'r1', topics: [] } })).catch(() => {}))
  await page.route('**/v1/memory/topics?**', r => r.fulfill({ json: { topics: [first(), ...rest], nextCursor: null, revision: 'r1' } }))
  await page.route('**/v1/memory/topics/detail**', r => {
    const id = new URL(r.request().url()).searchParams.get('id')!
    const full = id === 't1'
    return r.fulfill({ json: {
      topic: { ...(full ? { ...first(), description: '家里的服务放在哪、怎么备份' } : rest.find(t => t.id === id)!), mergedInto: null }, revision: 'r1', matters: [],
      entries: full ? [{ id: 'e1', threadId: id, kind: 'decision', line: '备份留在本地，不上云', body: '每周核验一次，坏了先换盘。', due: null, status: 'live', source: 'Codex 会话', matterId: 'cli:abc', supersededBy: null, createdTs: at, updatedTs: at, recalled: false }] : [],
      messages: full ? [{ id: 'm9', speaker: 'owner', excerpt: '备份放哪比较稳？', source: 'recall', ts: at }] : [],
      pages: { entries: { total: full ? 1 : 0, nextCursor: null }, matters: { total: 0, nextCursor: null }, messages: { total: full ? 1 : 0, nextCursor: null } } } })
  })
  for (const action of ['open', 'rename', 'merge', 'delete', 'entry/wrong']) await page.route(`**/v1/memory/topics/${action}`, r => {
    const body = r.request().postDataJSON() as { title?: string }
    if (action !== 'open') asked.push([action, body])
    if (action === 'rename') title = body.title!
    return r.fulfill({ json: { ok: true } })
  })
  return asked
}
async function shot(page: Page, name: string) {
  const out = process.env.WECHAT_CC_DESIGN_SHOTS
  if (!out) return
  await mkdir(out, { recursive: true })
  await page.screenshot({ path: join(out, `shared-memory-${name}.png`) })
}

test('记忆页:分两栏、查找、改成对的、忘掉、撤销、恢复,再回原来的页面', async ({ page, shim, shimUrl }) => {
  const errors: string[] = []
  page.on('pageerror', e => errors.push(String(e)))
  page.on('console', m => { if (m.type() === 'error' && /Content Security Policy|shared memory page failed/.test(m.text())) errors.push(m.text()) })
  await shim.invoke('demo.seed', {})
  const asked = await backend(page)
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto(shimUrl)
  await clickNav(page, 'memory')
  // 缺省就是新的
  await expect(page.getByTestId('memory-item-aa01')).toBeVisible()
  await expect(page.locator('#memory-facts')).toBeHidden()
  await shot(page, 'new')

  await page.getByTestId('memory-item-aa01').click()
  await expect(page.getByTestId('memory-detail-text')).toHaveText('回复喜欢直接，先说结论，再说为什么。')
  await expect(page.getByTestId('memory-source')).toHaveText('从 备忘录 导入')
  // 右边那一栏真的在右边,点开不挤动左边的列表
  const row = (await page.getByTestId('memory-item-aa01').boundingBox())!, side = (await page.getByTestId('memory-side').boundingBox())!
  expect(side.x).toBeGreaterThanOrEqual(row.x + row.width)
  await shot(page, 'detail')

  await page.getByTestId('memory-search').fill('美式')
  await expect(page.getByTestId('memory-item-aa03')).toBeVisible()
  await expect(page.getByTestId('memory-item-aa01')).toHaveCount(0)
  await page.getByTestId('memory-search').fill('')

  // 键盘也走得通:回车只算一下
  await page.getByTestId('memory-item-aa02').focus()
  await page.keyboard.press('Enter')
  await expect(page.getByTestId('memory-detail-text')).toHaveText('周末不安排工作会议。')
  await page.getByTestId('memory-forget').click()
  await expect(page.getByTestId('memory-item-aa02')).toHaveCount(0)
  await expect(page.getByTestId('memory-note')).toContainText('忘掉了')
  await shot(page, 'forgot')
  await page.getByTestId('memory-undo').click()
  await expect(page.getByTestId('memory-item-aa02')).toBeVisible()
  await expect(page.getByTestId('memory-note')).toContainText('已经放回')

  // 改成对的:原话已经填好,改完回车就存;左边原来的位置就是新的那句
  await page.getByTestId('memory-item-aa02').click()
  await page.getByTestId('memory-edit').click()
  await expect(page.getByTestId('memory-draft')).toBeFocused()
  await expect(page.getByTestId('memory-draft')).toHaveValue('周末不安排工作会议。')
  await expect(page.getByTestId('memory-save')).toBeDisabled()
  await page.getByTestId('memory-draft').fill('周末不安排会议，急事可以打电话。')
  await shot(page, 'edit')
  await page.keyboard.press('Enter')
  await expect(page.getByTestId('memory-item-o:t3')).toContainText('急事可以打电话')
  await expect(page.getByTestId('memory-note')).toContainText('照你说的记')
  expect(asked).toEqual([{ id: 'aa02', verdict: 'delete' }, { key: 'c:t1', undo: true }, { id: 'aa02', verdict: 'wrong', text: '周末不安排会议，急事可以打电话。' }])
  await page.getByTestId('memory-item-o:t3').click()
  await expect(page.getByTestId('memory-source')).toHaveText('你自己说的')
  await shot(page, 'yours')

  await page.getByTestId('memory-retractions-toggle').click()
  await page.getByTestId('memory-restore-c:t3').click()
  await expect(page.getByTestId('memory-item-aa02')).toBeVisible()
  await expect(page.getByTestId('memory-restore-note')).toContainText('已经放回')
  await page.getByTestId('memory-portrait-toggle').click()
  await expect(page.getByTestId('memory-portrait-words')).toContainText('先说结论的人。')
  await page.getByTestId('memory-more-tools').scrollIntoViewIfNeeded()
  await shot(page, 'folds')
  // 更新在后台跑:说一声在更新,好了自己换上新的
  await page.getByTestId('memory-portrait-update').click()
  await expect(page.getByTestId('memory-portrait-state')).toContainText('正在更新')
  await expect(page.getByTestId('memory-portrait-words')).toContainText('也愿意等一等', { timeout: 10_000 })
  await expect(page.getByTestId('memory-portrait-state')).toHaveCount(0)

  await page.getByTestId('memory-old-page').click()
  await expect(page.locator('#memory-facts')).toBeVisible()
  await expect(page.locator('#memory-shared')).toBeHidden()
  await shot(page, 'old')
  // 选了原来的页面就记住;重开还是它,也能再回来
  await page.reload()
  await clickNav(page, 'memory')
  await expect(page.locator('#memory-facts')).toBeVisible()
  await page.locator('#memory-try-new').click()
  await expect(page.getByTestId('memory-item-aa01')).toBeVisible()
  expect(errors).toEqual([])
})

test('窄窗口和手机一样在原地展开', async ({ page, shim, shimUrl }) => {
  await shim.invoke('demo.seed', {})
  await backend(page)
  await page.setViewportSize({ width: 900, height: 800 })
  await page.goto(shimUrl)
  await clickNav(page, 'memory')
  await page.getByTestId('memory-item-aa01').click()
  await expect(page.getByTestId('memory-fix')).toBeVisible()
  await expect(page.getByTestId('memory-side')).toHaveCount(0)
  await shot(page, 'narrow')
  // 忘掉之后,撤销就写在那一条原来的位置
  await page.getByTestId('memory-forget').click()
  const undo = (await page.getByTestId('memory-undo').boundingBox())!, next = (await page.getByTestId('memory-item-aa02').boundingBox())!
  expect(undo.y).toBeLessThan(next.y)
  await shot(page, 'narrow-forgot')
})

test('话题在同一页:列表在左、点开在右,能找、能改名,Esc 收起', async ({ page, shim, shimUrl }) => {
  const errors: string[] = []
  page.on('pageerror', e => errors.push(String(e)))
  await shim.invoke('demo.seed', {})
  await backend(page)
  const asked = await topics(page)
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto(shimUrl)
  await clickNav(page, 'memory')
  await page.getByTestId('memory-tab-topics').click()
  await expect(page.getByTestId('topic-t1')).toBeVisible()
  await expect(page.getByTestId('memory-search')).toHaveCount(0)
  await shot(page, 'topics')

  await page.getByTestId('topic-t1').click()
  await expect(page.getByTestId('topic-title')).toHaveText('家里的备份')
  const row = (await page.getByTestId('topic-t1').boundingBox())!, side = (await page.getByTestId('topic-side').boundingBox())!
  expect(side.x).toBeGreaterThanOrEqual(row.x + row.width)
  await page.getByTestId('topic-entry-e1').click()
  await expect(page.getByTestId('topic-source-e1')).toBeVisible()
  await shot(page, 'topic')

  await page.getByTestId('topics-search').fill('搬家')
  await expect(page.getByTestId('topic-t2')).toBeVisible()
  await expect(page.getByTestId('topic-t1')).toHaveCount(0)
  await page.getByTestId('topics-search').fill('')

  await page.getByTestId('topic-manage').click()
  await shot(page, 'topic-manage')
  await page.getByLabel('话题名称').fill('家里的服务器')
  await page.getByRole('button', { name: '改名', exact: true }).click()
  await expect(page.getByTestId('topic-title')).toHaveText('家里的服务器')
  expect(asked).toEqual([['rename', { id: 't1', title: '家里的服务器' }]])

  // 在别的页面按 Esc 不会把这里的话题收起来
  await clickNav(page, 'overview')
  await page.locator('body').press('Escape')
  await clickNav(page, 'memory')
  await expect(page.getByTestId('topic-title')).toHaveText('家里的服务器')
  await page.getByTestId('topic-title').click()
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('topic-side')).toHaveCount(0)

  // 窄窗口:点开的那个占满,收起回到列表
  await page.setViewportSize({ width: 900, height: 800 })
  await page.getByTestId('topic-t1').click()
  await expect(page.getByTestId('topic-title')).toBeVisible()
  await expect(page.getByTestId('topics-search')).toHaveCount(0)
  await shot(page, 'topic-narrow')
  await page.getByTestId('topic-close').click()
  await expect(page.getByTestId('topics-search')).toBeVisible()
  expect(errors).toEqual([])
})
