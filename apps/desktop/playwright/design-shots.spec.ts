// 设计验收出图(spec 2026-10-01 §7)。只有设了 WECHAT_CC_DESIGN_SHOTS 才跑,CI 跳过。
import { routeRoster, rosterItem, placeItem as x1130Place, routePlaces as x1130RoutePlaces } from './roster-fixture'
import { mkdir as x1130Mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { Page as X1130Page } from '@playwright/test'
import type { CheckupView as X1130CheckupView, NotebookEntryT as X1130Entry, NotebookPaperT as X1130Paper } from '@wechat-cc/protocol'
import { test, expect, clickNav, clickRevealed } from './fixtures'
import { PRESENCE_OK as X1130Presence, routePresenceTopic as x1130RoutePresence } from './presence-topic'

const OUT = process.env.WECHAT_CC_DESIGN_SHOTS
// 面板 / 抽屉有滑入动画,等它停稳再拍,别拍到半路。
const settle = (page: any) => page.waitForTimeout(700)
test.skip(!OUT, 'set WECHAT_CC_DESIGN_SHOTS=<dir> to capture design screenshots')

async function boot(page: any, shimUrl: string) {
  await page.goto(shimUrl)
  await page.waitForFunction(() => document.documentElement.dataset.mode && document.documentElement.dataset.mode !== 'loading', { timeout: 15_000 })
  await page.evaluate(() => { document.documentElement.dataset.mode = 'dashboard' })
}
async function mockNow(page: any) {
  await routeRoster(page,[rosterItem('t1','让作品集在手机上更好看'),rosterItem('t2','整理下周出差安排')])
  await page.route('**/v1/matter/owner-chat', (r: any) => r.fulfill({ json: { events: [
    { kind: 'user', text: '帮我看看下周出差', createdAt: Date.now() - 3_600_000 },
    { kind: 'text', text: '行程的几个备选方案整理好了，你看看？', createdAt: Date.now() - 1_800_000 } ] } }))
  await page.route('**/v1/workbench/attention**', (r: any) => r.fulfill({ json: { tasks: [
    { id: 't1', title: '让作品集在手机上更好看', providerId: 'claude', pendingPermissionCount: 1, pendingQuestionCount: 0, attentionKey: '["p1"]', first: { kind: 'permission', text: 'Bash: npm install sharp' } },
    { id: 't2', title: '整理下周出差安排', providerId: 'claude', pendingPermissionCount: 0, pendingQuestionCount: 1, attentionKey: '["q1"]', first: { kind: 'question', text: '可以安装图片处理组件吗?' } } ] } }))
}

for (const [label, size] of [['wide', { width: 1440, height: 900 }], ['narrow', { width: 900, height: 1100 }]] as const) {
  test(`design shots · ${label}`, async ({ page, shimUrl, shim }) => {
    await page.setViewportSize(size)
    await shim.invoke('demo.seed', { chat_id: 'test_chat', daemonAlive: true })
    await mockNow(page)
    await boot(page, shimUrl)
    await expect(page.locator('#topbar-cc')).toHaveAttribute('data-cc', 'here', { timeout: 25_000 })
    await expect(page.locator('#topbar-cc')).toBeVisible({ timeout: 10_000 })
    await settle(page)
    await page.screenshot({ path: join(OUT!, `d01-now-here-${label}.png`) })
    await page.locator('#topbar-cc').click()
    await settle(page)
    await page.screenshot({ path: join(OUT!, `d02-now-chat-${label}.png`) })
    // 搜索放在最后拍，编号沿用原顺序。
    const panes = ['workbench', 'recollections', 'memory', 'todos', 'a2a-agents', 'sessions'] as const
    for (const pane of [...panes.slice(1), panes[0]]) {
      await clickNav(page, pane)
      await settle(page)
    await page.screenshot({ path: join(OUT!, `d${String(panes.indexOf(pane) + 3).padStart(2, '0')}-${pane}-${label}.png`) })
    }
    await clickNav(page, 'overview')
    await page.locator('.topbar-more summary').click()
    await clickRevealed(page, '#settings-open')
    await expect(page.locator('#settings-drawer')).toHaveClass(/is-open/)
    await settle(page)
    await page.screenshot({ path: join(OUT!, `d09-settings-${label}.png`) })
  })
}
test('design shots · away', async ({ page, shimUrl, shim }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await shim.invoke('demo.seed', { chat_id: 'test_chat', presenceDown: true })
  await mockNow(page)
  await boot(page, shimUrl)
  await expect(page.locator('#topbar-cc')).toHaveAttribute('data-cc', 'away', { timeout: 25_000 })
  await settle(page)
    await page.screenshot({ path: join(OUT!, 'd10-now-away-wide.png') })
})

test.describe('1130 出图', () => {
  test.use({ viewport: { width: 1100, height: 860 }, deviceScaleFactor: 1 })

  async function x1130Shot(page: X1130Page, file: string) {
    await settle(page)
    await page.screenshot({ path: join(OUT!, file) })
  }

  test.beforeEach(async ({ page, shim }) => {
    await x1130Mkdir(OUT!, { recursive: true })
    // 只用离线 shim 启动桌面壳；截图内容由下面的页面路由提供。
    await shim.invoke('demo.seed', { chat_id: 'test_chat', daemonAlive: true })
    await x1130RoutePresence(page, { presence: () => X1130Presence })

    const now = Date.now()
    const work = [
      { id: '11300001', name: '作品集', title: '检查作品集的手机排版', line: '在对照手机上的首页和作品页' },
      { id: '11300002', name: '出差安排', title: '整理下周出差的车次', line: '在比较周三上午的两趟车' },
    ]
    await x1130RoutePlaces(page, work.map(({ id, name, line }) =>
      x1130Place(name, { line, matterIds: [id], updatedAt: now })))
    await routeRoster(page, work.map(({ id, title }) => rosterItem(id, title, {
      group: 'working', status: 'working', waiting: null, updatedAt: now,
      agents: [{ id: 'claude', name: 'Claude Code', current: true }],
    })))

    const messages = [
      { kind: 'user', text: '周三去西雅图，帮我看看上午的车。尽量别太早。' },
      { kind: 'text', text: '我先找九点之后出发的。十点半前能到的优先，留点时间吃早饭。' },
      { kind: 'user', text: '也帮我看一眼作品集的手机版，首页那张图好像切得太紧。' },
      { kind: 'text', text: '我在对照首页和作品页。先把首图的裁切单独记下来，晚点把两种排法放一起给你看。' },
    ].map((message, index) => ({
      ...message, messageId: `1130-chat-${index + 1}`, createdAt: now - (4 - index) * 60_000,
    }))
    await page.route('**/v1/protocol/capabilities', route => route.fulfill({ json: { routes: 'v1', topics: 'v1' } }))
    await page.route('**/v1/matter/owner-chat/window**', route => route.fulfill({
      json: { messages, anchor: null, earlier: null, later: null },
    }))
    await page.route('**/v1/matter/owner-chat', route => route.fulfill({ json: { events: messages } }))
    await page.route('**/v1/matter/owner-chat/work', route => route.fulfill({ json: { references: [], results: [] } }))
    await page.route('**/v1/matter/owner-chat/events**', route => route.fulfill({ json: { running: null, events: [], cursor: 0 } }))
    await page.route('**/v1/workbench/attention**', route => route.fulfill({ json: { tasks: [] } }))
    await page.route('**/v1/notebook/unseen', route => route.fulfill({ json: { ok: true, unseen: false, day: null } }))
  })

  async function x1130BootHome(page: X1130Page, shimUrl: string) {
    await boot(page, shimUrl)
    await expect(page.locator('#desk-cc-presence')).toHaveText('CC 在家')
    await expect(page.locator('#desk-cc-situation')).toHaveText('两件在做。')
    await expect(page.locator('#converse-scroll')).toContainText('晚点把两种排法放一起给你看')
  }

  test('首页左栏展开、收起和浮出', async ({ page, shimUrl }) => {
    await x1130BootHome(page, shimUrl)
    const rail = page.locator('#dash-global-rail')
    const toggle = page.locator('#desk-rail-toggle')
    await expect(rail).toBeVisible()
    await expect(toggle).toHaveAttribute('aria-expanded', 'true')
    await x1130Shot(page, 'x01-expanded.png')

    await toggle.click()
    await page.mouse.move(1050, 400)
    await expect(rail).toBeHidden()
    await x1130Shot(page, 'x02-collapsed.png')

    await toggle.hover()
    await expect(page.locator('html[data-desk-peeking]')).toHaveCount(1)
    await expect(rail).toBeVisible()
    await x1130Shot(page, 'x03-peek.png')
  })

  test('CC 状态面板和模型设置', async ({ page, shimUrl }) => {
    const now = Date.now()
    const models = [
      { id: 'default', displayName: 'Default' },
      { id: 'claude-opus-5-5', displayName: 'Opus 5.5' },
      { id: 'claude-fable-5-2', displayName: 'Fable 5.2' },
      { id: 'claude-sonnet-5-5', displayName: 'Sonnet 5.5' },
      { id: 'claude-haiku-5-5', displayName: 'Haiku 5.5' },
      { id: 'claude-opus-4-8', displayName: 'Opus 4.8' },
    ]
    const checkup: X1130CheckupView = {
      target: { provider: 'claude', model: 'Sonnet 5.5', address: 'default', windowTokens: 200_000, windowKnown: true },
      profile: null, attempt: null, periodicProbe: false, suspectedChanged: false,
    }
    await page.route('**/v1/connections**', route => route.fulfill({ json: {
      generatedAt: now, starting: false,
      computers: [{ id: 'home', label: 'Nate 的 MacBook Pro', online: true, since: now - 86_400_000, version: null }],
      brain: { provider: 'claude', name: 'Claude Code', model: null },
      sources: [{ id: 'knowledge', kind: 'knowledge', name: '知识库', state: 'ready', latestAt: null, syncedAt: now }],
      capabilities: [{
        id: 'wechat', name: '微信', state: 'needs_you', code: 'wechat.rebind',
        reason: '登录已过期，需要重新扫码。', action: { label: '重新扫码', where: 'desktop' },
      }],
      recent: [], outputs: [],
    } }))
    await page.route('**/v1/checkup', route => route.fulfill({ json: checkup }))
    await page.route('**/v1/model?*', route => route.fulfill({ json: {
      provider: 'claude', model: null, cliLabel: 'Claude Code', catalog: { source: 'native', models },
    } }))
    await x1130BootHome(page, shimUrl)

    const status = page.locator('#desk-cc-status')
    const panel = page.getByRole('region', { name: 'CC 的连接' })
    const attention = panel.locator('.nc-diagnostics')
    const checkupDisclosure = panel.locator('.nc-checkup')
    await status.click()
    await expect(status).toHaveAttribute('aria-expanded', 'true')
    await expect(panel.locator('.nc-title')).toHaveText('CC 在家 · 两件在做。')
    await expect(panel.locator('.nc-computer')).toContainText('Nate 的 MacBook Pro')
    await expect(attention.locator(':scope > summary')).toHaveText('1 件事要你处理')
    await expect(attention).not.toHaveAttribute('open')
    await expect(checkupDisclosure).not.toHaveAttribute('open')
    await x1130Shot(page, 'x04-status-panel.png')

    await attention.locator(':scope > summary').click()
    await checkupDisclosure.locator(':scope > summary').click()
    await expect(attention.locator('.nc-capability')).toBeVisible()
    await expect(checkupDisclosure.locator('.nc-butler')).toContainText('还没体检')
    await x1130Shot(page, 'x05-status-panel-open.png')

    await panel.getByRole('button', { name: '换模型' }).click()
    await expect(page.locator('#settings-drawer')).toHaveClass(/is-open/)
    const select = page.getByLabel('模型', { exact: true })
    await expect(select).toBeEnabled()
    await expect(select.locator('option')).toHaveText(['默认（跟随 Claude Code）', ...models.slice(1).map(model => model.displayName)])
    // 原生弹出菜单在页面截图之外；把同一个 select 展开成页面内的列表。
    await select.evaluate((element: HTMLSelectElement) => { element.size = element.options.length })
    await select.focus()
    await select.scrollIntoViewIfNeeded()
    await x1130Shot(page, 'x06-model-settings.png')
  })

  test('本子横线、白纸、行操作和删除确认', async ({ page, shimUrl }) => {
    const day = '2026-11-30'
    const afternoon = new Date(`${day}T15:00:00`).getTime()
    const x1130Entry = (id: number, author: X1130Entry['author'], body: string): X1130Entry => ({
      id: `00000000-0000-4000-8000-${String(id).padStart(12, '0')}`,
      author, body, day, createdAt: afternoon + id * 60_000,
      refId: null, struckAt: null, clientId: null, origin: 'desktop',
    })
    const first = x1130Entry(1, 'owner', '早上走到湖边才发现没带耳机。路上很安静，倒也挺好。')
    const replyTo = x1130Entry(2, 'owner', '作品集的首页想松一点，第一张照片留一点天空。')
    const reply = { ...x1130Entry(3, 'cc', '记下了。等两种排法放在一起，再看看哪一种更像你那天看到的样子。'), refId: replyTo.id, refDay: day }
    const crossed = { ...x1130Entry(4, 'owner', '周三订最早一班车。'), struckAt: afternoon + 5 * 60_000 }
    const last = x1130Entry(5, 'owner', '走之前记得把窗台上的薄荷浇透。')
    let paper: X1130Paper = 'ruled'
    await page.route(/\/v1\/notebook(?:\?.*)?$/, route => route.fulfill({ json: {
      day, today: day, days: [day], entries: [first, replyTo, reply, crossed, last],
      pen: { font: 'kai', ink: 'blueBlack', reason: '慢一点写' }, penPending: false, paper,
    } }))
    await page.route('**/v1/notebook/paper', route => {
      paper = route.request().postDataJSON().paper
      return route.fulfill({ json: { paper } })
    })
    await x1130BootHome(page, shimUrl)
    await clickNav(page, 'notebook')

    const sheet = page.locator('.notebook-sheet')
    const lines = sheet.locator('.notebook-entry')
    await expect(lines).toHaveCount(5)
    await expect(lines.filter({ hasText: crossed.body }).locator('.notebook-text')).toHaveCSS('text-decoration-line', 'line-through')
    await expect(sheet).toHaveCSS('background-image', /repeating-linear-gradient/)
    await x1130Shot(page, 'x07-notebook-ruled.png')

    const plain = page.getByRole('button', { name: '换成白纸' })
    const savedPaper = page.waitForResponse('**/v1/notebook/paper')
    await plain.click()
    expect((await savedPaper).ok()).toBe(true)
    await expect(plain).toHaveAttribute('aria-pressed', 'true')
    await expect(sheet).toHaveCSS('background-image', 'none')
    await x1130Shot(page, 'x08-notebook-plain.png')

    const line = sheet.locator('.notebook-entry[data-author="owner"]').filter({ hasText: replyTo.body })
    const remove = line.getByRole('button', { name: '删除', exact: true })
    await line.hover()
    await expect(line.getByRole('button', { name: '划掉', exact: true })).toHaveCSS('opacity', '1')
    await expect(remove).toHaveCSS('opacity', '1')
    await x1130Shot(page, 'x09-notebook-row-hover.png')

    await remove.click()
    const confirmation = page.getByRole('dialog', { name: '删掉这一行？' })
    await expect(confirmation).toBeVisible()
    await expect(confirmation.getByText('CC 对它的回复也会一起删掉。')).toBeVisible()
    await x1130Shot(page, 'x10-notebook-delete-confirm.png')
  })
})
