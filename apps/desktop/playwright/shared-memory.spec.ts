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
  await page.route('**/v1/memory/portrait', r => r.fulfill({ json: { ok: true, svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 320"><circle cx="160" cy="150" r="70" fill="none" stroke="#5a3f2d" stroke-width="4"/></svg>', generated_at: null } }))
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
async function shot(page: Page, name: string) {
  const out = process.env.WECHAT_CC_DESIGN_SHOTS
  if (!out) return
  await mkdir(out, { recursive: true })
  await page.screenshot({ path: join(out, `shared-memory-${name}.png`) })
}

test('试新的记忆页:分两栏、查找、改成对的、忘掉、撤销、恢复,再回原来的页面', async ({ page, shim, shimUrl }) => {
  const errors: string[] = []
  page.on('pageerror', e => errors.push(String(e)))
  page.on('console', m => { if (m.type() === 'error' && /Content Security Policy|shared memory page failed/.test(m.text())) errors.push(m.text()) })
  await shim.invoke('demo.seed', {})
  const asked = await backend(page)
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto(shimUrl)
  await clickNav(page, 'memory')
  // 缺省还是原来的页面
  await expect(page.locator('#memory-facts')).toBeVisible()
  await shot(page, 'old')
  await page.locator('#memory-try-new').click()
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
  await expect(page.getByTestId('memory-portrait-note')).toBeVisible()
  await shot(page, 'folds')

  // 选过就记住;重开直接是新的
  await page.reload()
  await clickNav(page, 'memory')
  await expect(page.getByTestId('memory-item-aa01')).toBeVisible()
  await page.getByTestId('memory-old-page').click()
  await expect(page.locator('#memory-facts')).toBeVisible()
  await expect(page.locator('#memory-shared')).toBeHidden()
  expect(errors).toEqual([])
})

test('窄窗口和手机一样在原地展开', async ({ page, shim, shimUrl }) => {
  await shim.invoke('demo.seed', {})
  await backend(page)
  await page.addInitScript(() => localStorage.setItem('cc.memoryPage', 'new'))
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
