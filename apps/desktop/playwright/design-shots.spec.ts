// 设计验收出图(spec 2026-10-01 §7)。只有设了 WECHAT_CC_DESIGN_SHOTS 才跑,CI 跳过。
import {routeRoster,rosterItem} from './roster-fixture'
import { join } from 'node:path'
import { test, expect, clickNav, clickRevealed } from './fixtures'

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
    await shim.invoke('demo.seed', { chat_id: 'test_chat', daemonAlive: true, connections: {
      generatedAt: Date.now(), capabilities: [], sources: [], computers: [], recent: [], outputs: [],
      brain: { provider: 'agy', name: 'Gemini', model: 'gemini-4-hydrogen-medium' },
    } })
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
    await page.route('**/v1/model?*', route => {
      const query = new URL(route.request().url()).searchParams
      if (query.get('scope') === 'owner') return route.fulfill({ json: {
        provider: 'agy', scope: 'conversation', chatId: 'test_chat', model: null, providerModel: 'gemini-4-hydrogen-medium',
      } })
      const providers = ['codex', 'agy', 'claude']
      if (query.get('provider') === 'agy') return route.fulfill({ json: {
        provider: 'agy', providers, model: 'gemini-4-hydrogen-medium', canClear: false,
        ...(query.has('status') ? {} : { catalog: { source: 'native', models: [
          { id: 'gemini-4-hydrogen-medium', displayName: 'Gemini 4 Hydrogen (Medium)', reasoningEfforts: [] },
        ] } }),
      } })
      return route.fulfill({ json: { provider: query.get('provider') ?? 'claude', providers, model: null, cliLabel: query.get('provider') === 'codex' ? 'Codex' : 'Claude Code' } })
    })
    await page.locator('.topbar-more summary').click()
    await clickRevealed(page, '#settings-open')
    await expect(page.locator('#settings-drawer')).toHaveClass(/is-open/)
    await expect(page.locator('#settings-model')).toContainText('默认')
    const defaults = page.locator('#provider-model-settings')
    await expect(defaults).not.toHaveAttribute('open', '')
    await settle(page)
    await page.screenshot({ path: join(OUT!, `d09-settings-${label}.png`) })
    await defaults.getByText('各服务的默认模型').click()
    const model = defaults.locator('button[aria-controls="provider-model-agy-menu"]')
    await expect(model).toHaveText(/Gemini 4 Hydrogen · Medium/)
    await model.scrollIntoViewIfNeeded()
    await model.click()
    await expect(defaults.getByRole('menuitemradio', { name: 'Gemini 4 Hydrogen · Medium' })).toBeFocused()
    await page.keyboard.press('Escape')
    await settle(page)
    await page.screenshot({ path: join(OUT!, `d09-models-${label}.png`) })
    await page.locator('#settings-close').click()
    await page.locator('#dash-global-rail .cc-home-details > summary').click()
    await page.locator('#now-connections').getByRole('button', { name: '换模型' }).click()
    const follow = page.locator('#owner-model-menu').getByRole('menuitemradio', { name: /跟随大脑的默认模型/ })
    await expect(follow).toBeFocused()
    await expect(follow).toContainText('Hydrogen · Medium')
    await page.keyboard.press('Escape')
    await expect(page.locator('#settings-owner-model')).toBeFocused()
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
