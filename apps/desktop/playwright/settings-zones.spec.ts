// settings-zones.spec.ts — 2026-12-21 设置重排:居中面板、左边四个区、窄窗口变顶上一排、说明只在悬停。
import { test, expect, clickRevealed } from './fixtures'

test('设置是居中面板,四个区,点哪区只显示哪区', async ({ page, shimUrl }) => {
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.goto(shimUrl)
  await clickRevealed(page, '#settings-open')
  const drawer = page.locator('#settings-drawer')
  await expect(drawer).toHaveClass(/is-open/)
  await expect(drawer).toHaveCSS('transform', 'matrix(1, 0, 0, 1, 0, 0)')
  const box = (await drawer.boundingBox())!
  expect(Math.abs(box.x + box.width / 2 - 640)).toBeLessThan(4)
  expect(Math.abs(box.y + box.height / 2 - 400)).toBeLessThan(4)
  await expect(drawer.getByRole('tab')).toHaveText(['和 CC', '连接', '偏好', '账号'])
  await drawer.getByRole('tab', { name: '偏好' }).click()
  await expect(page.locator('#autostart-toggle')).toBeVisible()
  await expect(page.locator('#settings-brain')).toBeHidden()
  await expect(drawer).toHaveClass(/is-open/)
})

test('窄窗口:四个区排在顶上一排,都点得到', async ({ page, shimUrl }) => {
  await page.setViewportSize({ width: 640, height: 800 })
  await page.goto(shimUrl)
  await clickRevealed(page, '#settings-open')
  const tabs = page.locator('#settings-drawer').getByRole('tab')
  const ys = await tabs.evaluateAll(els => els.map(e => Math.round(e.getBoundingClientRect().top)))
  expect(new Set(ys).size).toBe(1)
  await page.locator('#settings-drawer').getByRole('tab', { name: '账号' }).click()
  await expect(page.locator('#license-status')).toBeVisible()
})

test('开关说明看不见,悬停文字在', async ({ page, shimUrl }) => {
  await page.goto(shimUrl)
  await clickRevealed(page, '#settings-open')
  await page.locator('#settings-drawer').getByRole('tab', { name: '偏好' }).click()
  await expect(page.locator('#recap-toggle-description')).toHaveCSS('position', 'absolute')
  await expect(page.locator('#recap-settings-row .settings-label')).toHaveAttribute('title', /一件事聊了几轮/)
})
