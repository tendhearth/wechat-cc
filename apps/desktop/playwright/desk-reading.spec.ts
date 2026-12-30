import type { Locator, Page } from '@playwright/test'
import { test, expect } from './fixtures'
import { placeItem, placeSession, placeRow, rosterItem, routePlaces, routeRoster } from './roster-fixture'

test.use({ viewport: { width: 1280, height: 820 } })

const day = new Date(2026, 10, 18, 12).getTime()
const summary = '已把花园日记整理好了。'
const session = 'melu-terminal'
const row = (messageId: string, text: string, createdAt: number) => ({ kind: 'text', messageId, text, createdAt })
const recent = Array.from({ length: 35 }, (_, i) => row(`recent-${i}`, `最近的第 ${i} 条回复。`, day + i))
const old = row('old-rici', '前一天的菜谱回复。', day - 86_400_000)
const reading = (page: Page) => page.locator('#converse-scroll')
const earlier = (page: Page) => page.locator('#converse-earlier')
const select = (page: Page, name: string) => placeRow(page, name).locator('.place-row').click()

async function expectCentered(element: Locator, column: Locator) {
  await expect(element).toBeVisible()
  await expect.poll(async () => {
    const [box, target] = await Promise.all([element.boundingBox(), column.boundingBox()])
    return Math.abs(box!.x + box!.width / 2 - target!.x - target!.width / 2)
  }).toBeLessThanOrEqual(2)
}

test.beforeEach(async ({ page, shim }) => {
  await shim.invoke('demo.seed', {
    daemonAlive: true,
    cliSessions: [{ session_id: session, source: 'codex', displayName: 'Codex', status: 'idle',
      project: 'melu', last_summary: summary, last_event_at: day, pending: null }],
  })
  await routePlaces(page, [
    placeItem('rici', { unseen: true, moving: false, status: 'done', updatedAt: Date.now(), messageIds: ['recent-0', old.messageId] }),
    placeItem('melu', { line: summary, moving: false, status: 'done', updatedAt: Date.now(), sessionIds: [session], sessions: [placeSession(session, 'replied', day)] }),
  ])
  await routeRoster(page, [rosterItem(session, 'melu', {
    key: `terminal:${session}`, kind: 'terminal', status: 'replied', group: 'back', project: 'melu',
    updatedAt: day, terminal: { sessionId: session, code: 'melu', summary },
  })])
  await page.route('**/v1/protocol/capabilities', route => route.fulfill({ json: { routes: 'v1', topics: 'v1' } }))
  await page.route('**/v1/matter/owner-chat/work', route => route.fulfill({ json: { references: [], results: [] } }))
  await page.route('**/v1/matter/owner-chat/events**', route => route.fulfill({ json: { running: null, events: [], cursor: 0 } }))
  await page.route('**/v1/matter/owner-chat/window**', route => route.fulfill({ json: { messages: recent, earlier: 'p1' } }))
})

test('地方名、首日日期和正文各在自己的位置', async ({ page, shimUrl }) => {
  await page.goto(shimUrl)
  const name = placeRow(page, 'rici').locator('.place-name')
  const line = placeRow(page, 'rici').locator('.place-line')
  await expect(placeRow(page, 'rici')).toHaveAttribute('data-unseen', 'true')
  await expect(name).toHaveCSS('font-weight', '600')
  await expect(line).toHaveCSS('font-weight', '400')
  await expect(name).toHaveCSS('font-size', '13.5px')
  await expect(line).toHaveCSS('font-size', '12.5px')
  const scroll = reading(page)
  // 流最上面是「更早的对话」(翻到头才看得见),紧接着就是第一天的日期。
  await expect(scroll.locator(':scope > :first-child')).toHaveAttribute('id', 'converse-earlier')
  const first = scroll.getByTestId('thread-day').first()
  expect((await first.boundingBox())!.y).toBeLessThan((await scroll.locator('[data-converse-message]').first().boundingBox())!.y)
  // 打开时停在最新一条;翻到头才看得见第一天的日期。
  await expect(scroll.locator('[data-converse-message]').last()).toBeInViewport()
  await scroll.evaluate(node => { node.scrollTop = 0 })
  await expect(first).toBeInViewport()
  await expectCentered(first, scroll)
  await expect(page.locator('#desk-today')).toHaveCount(0)
  const title = page.locator('.desk-date-line')
  await expect(title).toHaveCount(0)
  const bubble = scroll.getByTestId('chat-bubble-cc').first()
  const bodyOffset = async () => (await bubble.boundingBox())!.x - (await scroll.boundingBox())!.x
  const inset = await scroll.evaluate(el => Math.max(36, (el.clientWidth - 712) / 2))
  expect(Math.abs(await bodyOffset() - inset)).toBeLessThanOrEqual(1)
  await expect(scroll.getByText('CC', { exact: true })).toHaveCount(0)
  await select(page, 'rici')
  await expect(placeRow(page, 'melu')).toHaveCSS('opacity', '1')
  const heading = page.locator('#thing-name')
  await expect(heading).toHaveText('rici')
  expect((await heading.boundingBox())!.x - (await page.locator('#thing-thread .thing-heading').boundingBox())!.x).toBe(28)
  await page.locator('#topbar-cc').click()
  await expect(title).toHaveCount(0)
})

test('只有终端会话的地方打开全文，回 CC 保留全部对话', async ({ page, shimUrl }) => {
  await page.route('**/v1/cli/activity?**', route => route.fulfill({json:{ok:true,items:[{
    id:'speech',kind:'said',text:'短摘要',full:summary,at:day,
  }],earlier:null}}))
  await page.goto(shimUrl)
  await expect(earlier(page)).toBeVisible()
  await select(page, 'melu')
  const thread = page.locator('#thing-thread')
  const card = reading(page).locator(`[data-terminal-reference="${session}"]`)
  await expect(thread).toContainText(summary)
  await expect(reading(page).locator('.converse-place-empty')).toHaveCount(0)
  await expect(earlier(page)).toBeHidden()
  await expect(thread.locator('.converse-latest')).toBeHidden()
  await expect(thread.locator('.thing-sessions')).toBeHidden()
  await expect(page.locator('#roster-aside')).toBeHidden()
  await page.locator('#topbar-cc').click()
  await expect(card).toHaveCount(0)
  await expect(earlier(page)).toBeVisible()
})


test('全部对话往上加一页而阅读锚点不跳，收栏后按钮仍居中', async ({ page, shimUrl }) => {
  await page.route('**/v1/matter/owner-chat/window**', route => {
    const before = new URL(route.request().url()).searchParams.has('before')
    return route.fulfill({ json: before ? { messages: [old], earlier: null } : { messages: recent, earlier: 'p1' } })
  })
  await page.goto(shimUrl)
  const scroll = reading(page)
  const visibleRows = scroll.locator('[data-converse-message]')
  await expect(visibleRows).toHaveCount(recent.length)
  // 打开时停在最新一条;「更早的对话」在流的最上面,不压在正文上。
  await expect(visibleRows.last()).toBeInViewport()
  await expect(earlier(page)).not.toBeInViewport()
  await scroll.evaluate(node => { node.scrollTop = 0 })
  await expectCentered(earlier(page), scroll)
  await page.locator('#desk-rail-toggle').click()
  await expect(page.locator('#desk-rail-toggle')).toHaveAttribute('aria-expanded', 'false')
  await scroll.evaluate(node => { node.scrollTop = 0 })
  await expectCentered(earlier(page), scroll)
  const anchor = await scroll.evaluate(node => {
    const y = node.getBoundingClientRect().top
    const message = Array.from(node.querySelector('#converse-thread')!.shadowRoot!.querySelectorAll('[data-converse-message]')).find(child => child.getBoundingClientRect().bottom > y)!
    return { id: message.getAttribute('data-converse-message'), y: message.getBoundingClientRect().top }
  })
  await earlier(page).click()
  await expect(visibleRows.first()).toContainText(old.text)
  await expect(earlier(page)).toBeHidden()
  const y = await scroll.evaluate((node, id) =>
    node.querySelector('#converse-thread')!.shadowRoot!.querySelector(`[data-converse-message="${id}"]`)!.getBoundingClientRect().top, anchor.id)
  expect(Math.abs(y - anchor.y)).toBeLessThanOrEqual(2)
  await expect(page.locator('#converse-latest')).toBeHidden()
})
