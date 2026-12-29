/**
 * 会话派出去的小助手:真浏览器、真打包的手机画面,只有后台回包是假的。没派过不出现;派过收成一行;点开看每个在做什么,再点看它做的步。
 * 截图:设 WECHAT_CC_DESIGN_SHOTS=<dir>。
 */
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { Page } from '@playwright/test'
import { expect, test } from './fixtures'
import { placeItem, placeRow, placeSession, routePlaces, routeRoster } from './roster-fixture'

test.use({ viewport: { width: 1280, height: 860 } })
const helper = (id: string, over: object) => ({ id, job: '', kind: null, model: 'claude-opus-5-6', parent: null, state: 'done', startedAt: 1, updatedAt: 1, now: null, ...over })

async function shot(page: Page, name: string) {
  const out = process.env.WECHAT_CC_DESIGN_SHOTS
  if (!out) return
  await mkdir(out, { recursive: true })
  await page.screenshot({ path: join(out, `helpers-${name}.png`) })
}

test('会话派出去的小助手:一行总说,点开看各自在做什么和做过什么', async ({ page, shim, shimUrl }) => {
  const errors: string[] = []
  page.on('pageerror', e => errors.push(String(e)))
  page.on('console', m => { if (m.type() === 'error' && /Content Security Policy|session helpers failed/.test(m.text())) errors.push(m.text()) })
  const name = '修复登录页', sessions = ['busy', 'alone'].map((id, i) => placeSession(id, 'replied', 100 - i))
  const rows = [
    helper('a1', { job: '查登录流程', startedAt: 1 }),
    helper('a2', { job: '核对接口', model: 'claude-sonnet-5-6', startedAt: 2, state: 'running', now: { text: '读 auth.ts', verb: 'read', target: 'auth.ts' } }),
    helper('a3', { job: '试另一种写法', model: 'haiku', startedAt: 3, state: 'stopped' }),
  ]
  await shim.invoke('demo.seed', { daemonAlive: true })
  await routePlaces(page, [placeItem(name, { sessions, sessionIds: sessions.map(s => s.sessionId) })])
  await routeRoster(page, [])
  await page.route('**/v1/cli/sessions**', route => route.fulfill({ json: { sessions: sessions.map(s => ({ session_id: s.sessionId, source: 'claude', displayName: 'Claude', status: 'running' })) } }))
  await page.route('**/v1/cli/activity**', route => route.fulfill({ json: { ok: true, items: [{ id: '1', kind: 'you', text: '登录页点了没反应，修一下', at: 1 }, { id: '2', kind: 'said', text: '我先分头查一查。', at: 2 }], earlier: null } }))
  await page.route('**/v1/cli/helpers**', route => {
    const q = new URL(route.request().url()).searchParams
    if (q.get('session_id') !== 'busy') return route.fulfill({ json: { ok: true, helpers: [] } })
    const one = q.get('helper')
    return route.fulfill({ json: { ok: true, helpers: rows.filter(r => !one || r.id === one), ...(one ? { items: [
      { id: '1', kind: 'you', text: '看看登录按钮点了以后走到哪', at: 1 }, { id: '2', kind: 'step', text: '读 login.ts', at: 2 },
      { id: '3', kind: 'said', text: '按钮的事件没有接上，少了一次注册。', at: 3 }] } : {}) } })
  })

  await page.goto(shimUrl)
  await placeRow(page, name).locator('.place-row').click()
  const pane = page.locator('#thing-thread')
  await pane.locator('[data-thread-session="terminal:busy"]').click()
  const toggle = page.getByTestId('helpers-toggle')
  await expect(toggle).toContainText('3 个小助手 · 1 个在做')
  await shot(page, 'line')
  await toggle.click()
  await expect(page.getByTestId('helper-a2')).toContainText('Sonnet 5.6 · 读 auth.ts')
  await expect(page.getByTestId('helper-a3')).toContainText('停了，没说做完')
  await expect(pane.locator('textarea')).toBeVisible()
  await shot(page, 'open')
  await page.getByTestId('helper-a1').click()
  await expect(page.getByTestId('helper-detail')).toContainText('按钮的事件没有接上')
  await shot(page, 'one')
  await page.getByTestId('helper-back').click()
  await expect(page.getByTestId('helper-a1')).toBeVisible()

  // 看过的会话页还留在 DOM 里(藏着),只看得见的那一页算数
  const asked = page.waitForResponse(r => r.url().includes('/v1/cli/helpers?session_id=alone'))
  await pane.locator('[data-thread-session="terminal:alone"]').click()
  await asked
  await expect(pane.locator('textarea:visible')).toHaveCount(1)
  await expect(pane.locator('.thing-helpers:visible')).toHaveCount(0)
  expect(errors).toEqual([])
})
