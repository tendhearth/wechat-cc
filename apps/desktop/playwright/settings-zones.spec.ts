// settings-zones.spec.ts — 2026-12-21 设置重排:居中面板、左边四个区、窄窗口变顶上一排、说明只在悬停。
import { test, expect, clickRevealed } from './fixtures'

/** 和别的用例一样:先放演示数据、等进了主界面,再点设置(没进主界面时「更多」看不见;窄窗口要先展开左栏)。 */
async function openSettings(page: import('@playwright/test').Page, shimUrl: string, shim: { invoke: (cmd: string, args: unknown) => Promise<unknown> }) {
  await shim.invoke('demo.seed', { chat_id: 'test_chat' })
  await page.goto(shimUrl)
  await expect(page.locator('main.dashboard')).toBeVisible({ timeout: 10_000 })
  // 窄窗口左栏收着,「更多」在左栏底部:先展开左栏(和主人在窄窗口里的路径一样)
  if (!(await page.locator('.topbar-more > summary').isVisible())) await page.locator('#desk-rail-toggle').click()
  await clickRevealed(page, '#settings-open')
  await expect(page.locator('#settings-drawer')).toHaveClass(/is-open/)
}

test('设置是居中面板,四个区,点哪区只显示哪区', async ({ page, shimUrl, shim }) => {
  await page.setViewportSize({ width: 1280, height: 800 })
  await openSettings(page, shimUrl, shim)
  const drawer = page.locator('#settings-drawer')
  await expect(drawer).toHaveClass(/is-open/)
  await expect(drawer).toHaveCSS('transform', 'matrix(1, 0, 0, 1, 0, 0)')
  const box = (await drawer.boundingBox())!
  expect(Math.abs(box.x + box.width / 2 - 640)).toBeLessThan(4)
  expect(Math.abs(box.y + box.height / 2 - 400)).toBeLessThan(4)
  await expect(drawer.getByRole('tab')).toHaveText(['和 CC', '连接', '偏好', '账号'])
  await drawer.getByRole('tab', { name: '偏好' }).click()
  await expect(page.locator('#autostart-toggle')).toBeVisible()
  await expect(page.locator('#settings-assignments')).toBeHidden()
  await expect(drawer).toHaveClass(/is-open/)
})

test('窄窗口:四个区排在顶上一排,都点得到', async ({ page, shimUrl, shim }) => {
  await page.setViewportSize({ width: 640, height: 800 })
  await openSettings(page, shimUrl, shim)
  const tabs = page.locator('#settings-drawer').getByRole('tab')
  const ys = await tabs.evaluateAll(els => els.map(e => Math.round(e.getBoundingClientRect().top)))
  expect(new Set(ys).size).toBe(1)
  for (const zone of ['cc', 'conn', 'pref', 'acct']) {
    await page.locator(`#settings-tab-${zone}`).click()
    await expect(page.locator(`#settings-zone-${zone}`)).toBeVisible()
    await expect(page.locator('#settings-drawer .settings-zone:visible')).toHaveCount(1)
  }
  await expect(page.locator('#license-status')).toBeVisible()
  await expect(page.locator('#settings-drawer')).toHaveClass(/is-open/)
})

test('「连不上时」点状态自检,结果在和 CC 区里看得见', async ({ page, shimUrl, shim }) => {
  await openSettings(page, shimUrl, shim)
  await page.locator('#settings-tab-conn').click()
  await page.locator('#settings-connection-checks > summary').click()
  await page.locator('#brain-selfcheck').click()
  await expect(page.locator('#settings-zone-cc')).toBeVisible()
  await expect(page.locator('#brain-health')).toBeVisible()
})

test('开关说明看不见,悬停文字在', async ({ page, shimUrl, shim }) => {
  await openSettings(page, shimUrl, shim)
  await page.locator('#settings-drawer').getByRole('tab', { name: '偏好' }).click()
  await expect(page.locator('#recap-toggle-description')).toHaveCSS('position', 'absolute')
  await expect(page.locator('#recap-settings-row .settings-label')).toHaveAttribute('title', /一件事聊了几轮/)
})
