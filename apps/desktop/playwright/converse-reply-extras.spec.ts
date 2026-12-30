/**
 * 「跟 CC 说」显示整个回复对象(回复交付,2026-10-04):过程(灰、默认收起)在回复之上,
 * 语音 / 表情 / 文件在回复之下。shim 的 agent_converse 在 DRY_RUN 下回演示回复对象(test-shim.ts)。
 *
 * 截图:设 WECHAT_CC_DESIGN_SHOTS=<dir> 时把这一轮存成 converse-reply-extras-*.png(与 design-shots.spec.ts 同一个开关)。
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
  await expect(page.locator('main.dashboard')).toBeVisible({ timeout: 5_000 })
  await page.locator('#topbar-cc').click()
  await expect(page.locator('#converse-scroll')).toBeVisible()
}

test.beforeEach(async ({ shim }) => {
  await shim.invoke('demo.unseed')
  await shim.invoke('demo.seed', { chat_id: 'test_chat' })
})

test('一条回复:语音 / 表情 / 文件在正文下面,过程收着能展开;朗读平时不显,指着或键盘走到才显', async ({ page, shimUrl, shim }) => {
  await openChat(page, shimUrl)
  await page.locator('#converse-input').fill('明天上午有空吗')
  await page.locator('#converse-send').click()

  const cc = page.locator('[data-converse-message]').last()
  const bubble = cc.getByTestId('chat-bubble-cc')
  await expect(bubble).toContainText('明天上午十点前都空着')

  // 过程:默认收起;展开看得到两段,说清没发到微信
  const process = cc.getByTestId('chat-process-toggle'), lines = cc.getByTestId('chat-process-lines')
  await expect(process).toHaveText(/过程 · 2 段/)
  await expect(process).toHaveAttribute('aria-expanded', 'false')
  await expect(lines).toHaveCount(0)
  if (SHOTS) await page.screenshot({ path: join(SHOTS, 'converse-reply-extras-collapsed.png') })
  await process.click()
  await expect(process).toHaveAttribute('aria-expanded', 'true')
  await expect(lines).toContainText('没有发到微信')
  await expect(lines).toContainText('我先看一下明天的日程。')
  await expect(lines).toContainText('再对一下已经设好的提醒,免得撞上。')

  // 从上到下:正文、附件、过程
  const [body, files, steps] = await Promise.all([bubble, cc.getByTestId('thread-attachments'), process].map(l => l.boundingBox()))
  expect(body!.y + body!.height).toBeLessThanOrEqual(files!.y)
  expect(files!.y + files!.height).toBeLessThanOrEqual(steps!.y)

  // 时间和朗读平时不显,显出来也不挤动正文
  const speak = cc.getByTestId('thread-speak'), foot = cc.locator('[data-message-foot]')
  await page.locator('#converse-input').hover()
  await expect(foot).toHaveCSS('opacity', '0')
  await bubble.hover()
  await expect(foot).toHaveCSS('opacity', '1')
  expect((await bubble.boundingBox())!.y).toBe(body!.y)
  await page.locator('#converse-input').hover()
  await expect(foot).toHaveCSS('opacity', '0')
  // 真的用键盘走过去:脚本直接 focus() 不算「键盘走到」
  await speak.focus()
  await page.keyboard.press('Shift+Tab')
  await expect(cc.getByTestId('thread-copy')).toBeFocused()
  await expect(foot).toHaveCSS('opacity', '1')

  // 附件:语音一行、本地表情是图(在 CSP 下用 data: 显示得出来)、联网表情只写情绪、文件名 + 在访达中显示
  await expect(cc.getByTestId('thread-voice')).toContainText('明天上午十点前都空着。')
  const sticker = cc.getByTestId('thread-sticker').first()
  await expect(sticker).toBeVisible()
  await expect.poll(() => sticker.locator('img').evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0)).toBe(true)
  await expect(cc.getByTestId('thread-attachments')).toContainText('表情 · 加油')
  await expect(cc.getByTestId('thread-file')).toContainText('明天的安排.md')
  if (SHOTS) await page.screenshot({ path: join(SHOTS, 'converse-reply-extras-open.png') })

  await cc.getByTestId('thread-voice').click()
  await cc.getByTestId('thread-reveal').click()
  await expect.poll(async () => ((await shim.invoke('mock.converse-calls')) as { result: { reveal: string[] } }).result.reveal).toEqual(['rf1'])
  // 播放失败 / 读不了都不该冒出错误行
  await expect(page.getByTestId('thread-line-error')).toHaveCount(0)
})

test('只有附件的一轮:表情就是 CC 那一行,没有空气泡,也没有「没有用文字回复」', async ({ page, shimUrl }) => {
  await openChat(page, shimUrl)
  await page.locator('#converse-input').fill('只要表情')
  await page.locator('#converse-send').click()
  const cc = page.locator('[data-converse-message]').last()
  await expect(cc.getByTestId('thread-sticker').first()).toBeVisible()
  await expect(cc.getByTestId('chat-bubble-cc')).toHaveCount(0)
  await expect(page.getByTestId('thread-line-system')).toHaveCount(0)
})

test('CC 还在答时接着说:收在输入框上方,能拿回来改,答完合成一句发出去', async ({ page, shimUrl }) => {
  await openChat(page, shimUrl)
  const sent: string[] = []
  let release: () => void = () => {}
  const held = new Promise<void>(done => { release = done })
  await page.route('**/__invoke', async route => {
    const body = route.request().postDataJSON()
    if (body?.command !== 'agent_converse') return route.fallback()
    sent.push(body.args.text)
    if (sent.length === 1) await held
    return route.fulfill({ json: { result: { reply: sent.length === 1 ? '可以去海边走走。' : '那就去近郊的湖边。' } } })
  })
  const input = page.locator('#converse-input'), waiting = page.locator('#converse-followup')
  await input.fill('周末去哪好')
  await input.press('Enter')
  await expect(input).toBeEnabled()
  await expect(input).toHaveValue('')
  await input.fill('两个人，别太远')
  await input.press('Enter')
  await expect(waiting).toContainText('CC 答完就发')
  await expect(waiting).toContainText('两个人，别太远')
  if (SHOTS) await page.screenshot({ path: join(SHOTS, 'converse-followup-waiting.png') })
  expect(sent).toEqual(['周末去哪好'])

  await waiting.getByRole('button', { name: '拿回来改' }).click()
  await expect(waiting).toBeHidden()
  await expect(input).toHaveValue('两个人，别太远')
  await input.fill('两个人，一小时内能到')
  await input.press('Enter')
  release()
  await expect(page.getByTestId('chat-bubble-cc').last()).toContainText('近郊的湖边')
  expect(sent).toEqual(['周末去哪好', '两个人，一小时内能到'])
  await expect(waiting).toBeHidden()
})

test('写到一半重开:输入框里的话还在,也不自动发', async ({ page, shimUrl }) => {
  await openChat(page, shimUrl)
  await page.locator('#converse-input').fill('周末想去海边,先')
  await openChat(page, shimUrl)
  await expect(page.locator('#converse-input')).toHaveValue('周末想去海边,先')
  await expect(page.getByTestId('chat-bubble-me')).toHaveCount(0)
})
