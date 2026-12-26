/**
 * 对话区的新画面(和手机同一套,试用):换过去、说一轮、附件和朗读还接在桌面上、选着的字不被重画冲掉、
 * 往上读着的时候来新回复不跳、重开还记得、再换回来。缺省仍是原来的画面。
 *
 * 截图:设 WECHAT_CC_DESIGN_SHOTS=<dir>(与 design-shots.spec.ts 同一个开关)。
 */
import { join } from 'node:path'
import { test, expect } from './fixtures'

const SHOTS = process.env.WECHAT_CC_DESIGN_SHOTS

async function openChat(page: import('@playwright/test').Page, shimUrl: string) {
  await page.goto(shimUrl)
  await page.waitForFunction(() => {
    const m = document.documentElement.dataset.mode
    return m !== undefined && m !== 'loading'
  }, { timeout: 15_000 })
  await page.evaluate(() => { document.documentElement.dataset.mode = 'dashboard' })
  await page.locator('#topbar-cc').click()
  await expect(page.locator('#converse-scroll')).toBeVisible()
}

test('新的对话画面:能换过去、照常说话和打开东西、记得住、能换回来', async ({ page, shimUrl, shim }) => {
  const errors: string[] = []
  page.on('pageerror', e => errors.push(String(e)))
  await shim.invoke('demo.unseed')
  await shim.invoke('demo.seed', { chat_id: 'test_chat' })
  await openChat(page, shimUrl)
  const say = async (text: string) => {
    await page.locator('#converse-input').fill(text)
    await page.locator('#converse-send').click()
    await expect(page.getByTestId('chat-bubble-cc').last()).toContainText(text)
  }
  const top = () => page.locator('#converse-scroll').evaluate(el => ({ top: el.scrollTop, left: el.scrollHeight - el.clientHeight - el.scrollTop }))

  await expect(page.getByTestId('thread')).toHaveCount(0)
  await page.locator('#converse-view-switch').click()
  await say('明天上午有空吗')
  await expect(page.getByTestId('chat-bubble-me').last()).toContainText('明天上午有空吗')
  await expect(page.locator('#converse-scroll .converse-bubble')).toHaveCount(0)
  await expect(page.getByTestId('thread-voice')).toBeVisible()
  await expect(page.getByTestId('thread-sticker').first()).toBeVisible()
  if (SHOTS) await page.screenshot({ path: join(SHOTS, 'shared-thread.png') })
  await page.getByTestId('thread-reveal').click()
  await expect.poll(async () => ((await shim.invoke('mock.converse-calls')) as { result: { reveal: string[] } }).result.reveal).toContain('rf1')

  // 说到一屏装不下:自己说的跟到最新
  for (const text of ['第二句', '第三句', '第四句']) await say(text)
  await expect.poll(async () => (await top()).left).toBeLessThanOrEqual(2)

  // 选着字、往上读着:来新回复不跳、选的还在,给「有新回复」
  await page.locator('#converse-input').fill('第五句')
  await page.locator('#converse-scroll').evaluate(el => { el.scrollTop = 0 })
  await page.getByTestId('chat-bubble-me').first().getByText('明天上午有空吗').selectText()
  await page.locator('#converse-send').evaluate(el => (el as HTMLButtonElement).click())
  await page.locator('#converse-scroll').evaluate(el => { el.scrollTop = 0 })
  await expect(page.getByTestId('chat-bubble-cc').last()).toContainText('第五句')
  await expect(page.locator('#converse-latest')).toBeVisible()
  expect((await top()).top).toBeLessThan(40)
  if (SHOTS) await page.screenshot({ path: join(SHOTS, 'shared-thread-reading.png') })
  await page.locator('#converse-latest').click()
  await expect.poll(async () => (await top()).left).toBeLessThanOrEqual(2)

  await openChat(page, shimUrl)
  await expect(page.locator('#converse-view-switch')).toHaveText('用原来的画面')
  await say('重开以后')
  await page.locator('#converse-view-switch').click()
  await expect(page.locator('#converse-scroll .converse-bubble').last()).toContainText('重开以后')
  await expect(page.getByTestId('thread')).toHaveCount(0)
  expect(errors).toEqual([])
})
