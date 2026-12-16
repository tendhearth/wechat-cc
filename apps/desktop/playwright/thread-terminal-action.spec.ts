import { expect, test } from './fixtures'
import { placeItem, placeRow, placeSession, routePlaces, routeRoster } from './roster-fixture'

test.use({viewport: {width: 1100, height: 760}})

test('跳回按钮属于当前会话标题，键盘可用，迟到的结果不会盖住别的会话', async ({page, shim, shimUrl}) => {
  const name = '构建验证与真机测试记录'
  const sessions = ['first', 'second', 'remote'].map((id, i) => placeSession(id, 'replied', 100 - i))
  const sent: string[] = []
  let finishFirst!: () => void
  await shim.invoke('demo.seed', {daemonAlive: true})
  await routePlaces(page, [placeItem(name, {sessions, sessionIds: sessions.map(s => s.sessionId)})])
  await routeRoster(page, [])
  await page.route('**/v1/cli/sessions**', route => route.fulfill({json: {sessions: sessions.map(s => ({
    session_id: s.sessionId, source: 'codex', displayName: 'Codex', status: 'idle',
    ...(s.sessionId === 'remote' ? {} : {can_focus: true, host: {kind: 'terminal', name: 'Terminal'}, terminal: {bundle_id: 'com.apple.Terminal'}}),
  }))}}))
  await page.route('**/v1/cli/activity**', route => route.fulfill({json: {items: []}}))
  await page.route('**/v1/cli/focus', async route => {
    const id = route.request().postDataJSON().session_id
    sent.push(id)
    if (id === 'first') await new Promise<void>(resolve => { finishFirst = resolve })
    await route.fulfill({json: {ok: false, reason: id === 'first' ? 'not_found' : 'automation_denied'}})
  })

  await page.goto(shimUrl)
  await placeRow(page, name).locator('.place-row').click()
  const pane = page.locator('#thing-thread')
  const heading = pane.locator('.thing-heading')
  const action = heading.getByRole('button', {name: '回到 Terminal', exact: true})
  await expect(action).toHaveAttribute('data-terminal-focus', 'first')
  const tab = pane.locator('[data-thread-session="terminal:first"]')
  await expect(tab).not.toContainText('Terminal')
  await expect(tab).not.toHaveAttribute('title', /Terminal/)
  await expect(tab).not.toHaveAccessibleName(/Terminal/)
  await expect(pane.locator('.thing-content [data-terminal-focus]')).toHaveCount(0)
  await action.focus()
  await page.keyboard.press('Enter')
  await expect.poll(() => sent).toEqual(['first'])
  await pane.locator('[data-thread-session="terminal:second"]').click()
  await expect(action).toHaveAttribute('data-terminal-focus', 'second')
  const finished = page.waitForResponse(r => new URL(r.url()).pathname === '/v1/cli/focus')
  finishFirst()
  await finished
  await expect(heading).not.toContainText('找不到那个窗口了')

  await page.setViewportSize({width: 760, height: 680})
  await action.focus()
  await page.keyboard.press('Space')
  await expect.poll(() => sent).toEqual(['first', 'second'])
  const feedback = heading.getByRole('status')
  await expect(feedback).toContainText('自动化')
  await expect(action).toBeFocused()
  const box = (await heading.boundingBox())!
  for (const item of [action, feedback]) {
    const bounds = (await item.boundingBox())!
    expect(bounds.x).toBeGreaterThanOrEqual(box.x - 1)
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(box.x + box.width + 1)
    expect(bounds.y + bounds.height).toBeLessThanOrEqual(box.y + box.height + 1)
  }
  await pane.locator('[data-thread-session="terminal:remote"]').click()
  await expect(action).toHaveCount(0)
  await expect(heading).not.toContainText('自动化')
})
