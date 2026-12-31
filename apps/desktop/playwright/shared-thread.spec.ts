/**
 * 对话区(和手机同一套画面):说一轮、附件和朗读还接在桌面上、选着的字不被重画冲掉、
 * 往上读着的时候来新回复不跳;打不开时有备用的画法,再试一次能换回来。
 *
 * 截图:设 WECHAT_CC_DESIGN_SHOTS=<dir>(与 design-shots.spec.ts 同一个开关)。
 */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, expect } from './fixtures'
import { placeItem, rosterItem, routePlaces, routeRoster } from './roster-fixture'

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

test('对话画面:照常说话和打开东西,读着的时候不跳', async ({ page, shimUrl, shim }) => {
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

  await expect(page.locator('#converse-view-retry')).toBeHidden()
  await say('明天上午有空吗')
  await expect(page.getByTestId('chat-bubble-me').last()).toHaveText('明天上午有空吗')
  await expect(page.locator('#converse-scroll .converse-bubble')).toHaveCount(0)
  // CC 的话用它的手写字,而且那份字体真的载进来了(不是退回系统字)
  await expect(page.getByTestId('chat-bubble-cc').last().getByText('明天上午有空吗')).toHaveCSS('font-family', /THPenHand-Regular/)
  await expect.poll(() => page.evaluate(() => [...document.fonts].find(f => f.family.includes('THPenHand-Regular'))?.status)).toBe('loaded')
  await expect(page.getByTestId('thread-voice')).toBeVisible()
  await expect(page.getByTestId('thread-sticker').first()).toBeVisible()
  if (SHOTS) await page.screenshot({ path: join(SHOTS, 'shared-thread.png') })
  await page.getByTestId('thread-reveal').click()
  await expect.poll(async () => ((await shim.invoke('mock.converse-calls')) as { result: { reveal: string[] } }).result.reveal).toContain('rf1')

  // 复制:拿到的是原文,在原处说一声
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
  const mine = page.getByRole('group', { name: '我' }).last()
  await page.locator('#converse-input').focus()
  await mine.hover()
  await mine.getByTestId('thread-copy').click()
  await expect(mine.getByTestId('thread-copy')).toHaveText('已复制')
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('明天上午有空吗')

  // 点过复制,焦点还在输入框:跑到消息里的话,来了新消息不会再跟到最新
  await expect(page.locator('#converse-input')).toBeFocused()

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

  expect(errors).toEqual([])
})

test('对话画面打不开:用备用的画法照常说话,再试一次换回来,说过的都在', async ({ page, shimUrl, shim }) => {
  await shim.invoke('demo.unseed')
  await shim.invoke('demo.seed', { chat_id: 'test_chat' })
  await page.route('**/generated/shared-ui.js*', r => r.abort())
  await openChat(page, shimUrl)
  const retry = page.locator('#converse-view-retry')
  await expect(retry).toBeVisible()
  await page.locator('#converse-input').fill('还能说话吗')
  await page.locator('#converse-send').click()
  await expect(page.locator('#converse-scroll .converse-msg-cc .converse-bubble').last()).toContainText('还能说话吗')
  await page.unroute('**/generated/shared-ui.js*')
  await retry.click()
  await expect(page.getByTestId('chat-bubble-cc').last()).toContainText('还能说话吗')
  await expect(page.locator('#converse-scroll .converse-bubble')).toHaveCount(0)
  await expect(retry).toBeHidden()
})

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

test('对话画面:往前翻不跳、搜到能定位、交办和终端打得开、发出去的图和文件打得开、分段回复各带各的附件', async ({ page, shimUrl, shim }) => {
  await page.setViewportSize({ width: 1280, height: 820 })
  const errors: string[] = []
  page.on('pageerror', e => errors.push(String(e)))
  const at = new Date(2026, 10, 18, 12).getTime()
  const row = (messageId: string, text: string, createdAt: number, more = {}) => ({ kind: 'text', messageId, text, createdAt, ...more })
  const file = (name: string) => ({ kind: 'file', name })
  const task = { id: 'aabbccdd', title: '检查备份', path: '/offline/backup', providerId: 'codex', status: 'running', createdAt: 1, updatedAt: 2 }
  const latest = [
    ...Array.from({ length: 25 }, (_, i) => row(`recent-${i}`, `最近的第 ${i} 条回复。`, at + i)),
    row('multi', '日程看过了。要点写好了。', at + 30, {
      attachments: [file('日程.md'), file('要点.md'), file('补充.md')],
      replyParts: [
        { speaker: 'cc', text: '日程看过了。', attachmentIndexes: [0], narrationIndexes: [] },
        { speaker: 'agent', provider: 'codex', text: '要点写好了。', attachmentIndexes: [0, 1], narrationIndexes: [] },
      ],
    }),
  ]
  const older = Array.from({ length: 6 }, (_, i) => row(`older-${i}`, `前一天的第 ${i} 条回复。`, at - 86_400_000 + i))
  const far = row('far', '去海边那次的清单。', at - 9 * 86_400_000)
  const notes = Buffer.from('# 记下的事')

  await shim.invoke('demo.unseed')
  await shim.invoke('demo.seed', { daemonAlive: true, cliSessions: [{ session_id: 'garden', source: 'codex', displayName: 'Codex', status: 'running', project: '花园终端', last_summary: '正在核对文件', last_event_at: at, pending: null }] })
  await routePlaces(page, [placeItem('花园', { sessionIds: ['garden'] }), placeItem('备份', { matterIds: [task.id] })])
  await routeRoster(page, [rosterItem(task.id, task.title, { group: 'working', status: 'working' })])
  await page.route('**/v1/protocol/capabilities', r => r.fulfill({ json: { routes: 'v1', topics: 'v1' } }))
  await page.route('**/v1/matter/owner-chat/events**', r => r.fulfill({ json: { running: null, events: [], cursor: 0 } }))
  await page.route('**/v1/matter/owner-chat/work', r => r.fulfill({ json: { references: [{ id: `work:${task.id}`, matterId: task.id, messageId: 'multi', kind: 'task', title: task.title, createdAt: at + 40, detailRoute: `/v1/matter?id=${task.id}` }], results: [] } }))
  await page.route('**/v1/matter/owner-chat/window**', r => {
    const q = new URL(r.request().url()).searchParams
    return r.fulfill({ json: q.has('anchor') ? { messages: [far], anchor: 'far', earlier: null, later: null }
      : q.has('q') ? { messages: q.get('q') === '海边' ? [far] : [], earlier: null }
        : q.has('before') ? { messages: older, earlier: 'p2' } : { messages: latest, earlier: 'p1' } })
  })
  await page.route('**/v1/matter/owner-chat/file**', r => r.fulfill({ json: { name: 'notes.md', mime: 'text/markdown', size: notes.length, sha256: createHash('sha256').update(notes).digest('hex'), offset: 0, nextOffset: notes.length, contentBase64: notes.toString('base64') } }))
  await page.route('**/v1/cli/activity?**', r => r.fulfill({ json: { ok: true, items: [{ id: 'said', kind: 'said', text: '花园这边的原话', at }], earlier: null } }))
  await page.route('**/v1/matter?id=*', r => r.fulfill({ json: { matter: { ...task, kind: 'task' } } }))
  await page.route(/\/v1\/workbench(?:\?.*)?$/, r => r.fulfill({ json: { tasks: [task], projects: [], providers: [{ id: 'codex', displayName: 'Codex' }], defaultProvider: 'codex', canWechat: false } }))
  await page.route('**/v1/workbench/task?*', r => r.fulfill({ json: { task, runId: 'run', events: [{ id: 1, taskId: task.id, kind: 'text', text: '备份这边的原话', createdAt: 2 }], permissions: [], questions: [], artifacts: [] } }))
  await openChat(page, shimUrl)
  const scroll = page.locator('#converse-scroll')
  const message = (text: string) => scroll.locator('[data-converse-message]').filter({ hasText: text })

  // 分段:三段,每个附件只出现一次、在自己那一段
  const parts = message('日程看过了').getByTestId(/^chat-message-/)
  await expect(parts).toHaveCount(3)
  for (const [i, [text, name]] of [['日程看过了', '日程.md'], ['要点写好了', '要点.md'], ['', '补充.md']].entries()) {
    await expect(parts.nth(i)).toContainText(text!)
    await expect(parts.nth(i).getByTestId('thread-file')).toHaveCount(1)
    await expect(parts.nth(i).getByTestId('thread-file')).toContainText(name!)
  }
  await expect(message('最近的第 0 条').getByTestId('thread-file')).toHaveCount(0)

  // 往前翻一页:正在读的那条不动
  await scroll.evaluate(el => { el.scrollTop = 0 })
  const reading = message('最近的第 0 条')
  const before = (await reading.boundingBox())!.y
  await page.locator('#converse-earlier').click()
  await expect(message('前一天的第 0 条')).toHaveCount(1)
  await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))))
  expect(Math.abs((await reading.boundingBox())!.y - before)).toBeLessThanOrEqual(2)
  await expect(page.locator('#converse-latest')).toBeHidden()

  // 搜到更早的一句:落在那一句上
  await page.locator('#topbar-search').click()
  await page.locator('#wb-search').fill('海边')
  await page.locator('[data-desk-search-section="chat"]').getByRole('option').click()
  await expect(scroll.locator('[data-converse-message]:focus')).toContainText('去海边那次的清单')
  await expect(message('去海边那次的清单')).toBeInViewport()

  // 交办的事
  const matter = scroll.locator(`[data-matter-id="${task.id}"]`)
  await expect(matter).toContainText('检查备份')
  await matter.click()
  await expect(page.locator('#conversation-matter-layer')).toContainText('备份这边的原话')
  await page.locator('#topbar-cc').click()

  // 终端会话
  await page.locator('.conversation-add summary').click()
  await page.locator('.conversation-add').getByRole('button', { name: '电脑上的会话', exact: true }).click()
  await page.getByRole('dialog', { name: '电脑上的会话', exact: true }).getByRole('button', { name: /花园终端/ }).click()
  const terminal = scroll.locator('[data-terminal-reference="garden"]')
  await expect(terminal).toBeInViewport()
  await terminal.locator('summary').click()
  await expect(terminal).toContainText('正在核对文件')
  if (SHOTS) await page.screenshot({ path: join(SHOTS, 'shared-thread-references.png') })
  await terminal.getByRole('button', { name: '看过程、接着说或停止' }).click()
  await expect(page.locator('#thing-thread')).toContainText('花园这边的原话')
  await page.locator('#topbar-cc').click()

  // 刚发出去的图和文件:还在等回复时就能打开,关掉以后焦点回到点的那个
  let release = () => {}
  const held = new Promise<void>(done => { release = done })
  await page.route('**/__invoke', async r => {
    if (r.request().postDataJSON()?.command === 'agent_converse') await held
    return r.fallback()
  })
  await page.evaluate(png => {
    const data = new DataTransfer()
    data.items.add(new File([Uint8Array.from(atob(png), c => c.charCodeAt(0))], 'shot.png', { type: 'image/png' }))
    data.items.add(new File(['# 记下的事'], 'notes.md', { type: 'text/markdown' }))
    document.querySelector('#converse-input')!.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }))
  }, PNG)
  await page.locator('#converse-input').fill('看看这两个')
  await page.locator('#converse-send').click()
  const image = page.getByTestId('thread-sent-image')
  await image.click()
  const imageDialog = page.getByRole('dialog', { name: '你发的图片' })
  await expect.poll(() => imageDialog.locator('img').evaluate(el => (el as HTMLImageElement).naturalWidth)).toBe(1)
  if (SHOTS) await page.screenshot({ path: join(SHOTS, 'shared-thread-sent-image.png') })
  await imageDialog.locator('[data-close]').click()
  await expect(image).toBeFocused()
  await page.getByTestId('thread-sent-file').click()
  const notesDialog = page.getByRole('dialog', { name: 'notes.md' })
  await expect(notesDialog).toContainText('记下的事')
  await notesDialog.locator('[data-close]').click()
  if (SHOTS) await page.screenshot({ path: join(SHOTS, 'shared-thread-sent.png') })

  // 存下来以后换成记录里的那一条,文件从记录里打开
  latest.push({ ...row('sent', '看看这两个', Date.now()), kind: 'user', attachments: [file('shot.png'), file('notes.md')] } as typeof latest[number])
  release()
  await expect(page.getByTestId('thread-sent-image')).toHaveCount(0)
  await expect(message('看看这两个')).toHaveCount(1)
  await message('看看这两个').getByTestId('thread-open').nth(1).click()
  await expect(notesDialog).toContainText('记下的事')
  await notesDialog.locator('[data-close]').click()
  expect(errors).toEqual([])
})

test('对话画面:图片和表情直接显示,快滚到才取;读着旧话时图到了不跳', async ({ page, shimUrl, shim }) => {
  await page.setViewportSize({ width: 1280, height: 820 })
  const errors: string[] = []
  page.on('pageerror', e => errors.push(String(e)))
  const at = new Date(2026, 10, 18, 12).getTime()
  const picture = (path: string) => readFileSync(new URL(`../../../${path}`, import.meta.url))
  const phone = picture('docs/screenshots/chat-detail.png'), sticker = picture('assets/starter-stickers/cc-ink-v1-happy-light.png')
  const talk = (from: number) => Array.from({ length: 12 }, (_, i) => ({ kind: 'text', messageId: `said-${from + i}`, text: `第 ${from + i} 条回复。`, createdAt: at + from + i }))
  const messages = [
    { kind: 'text', messageId: 'old', text: '上次的样子。', createdAt: at, attachments: [{ kind: 'file', name: 'old.png' }] },
    ...talk(1),
    { kind: 'text', messageId: 'new', text: '第一页画好了。', createdAt: at + 50, attachments: [{ kind: 'file', name: 'page-1.png' }, { kind: 'file', name: '说明.md' }, { kind: 'sticker', label: '放空', file: 'calm.png' }] },
  ]
  const reads: string[] = []
  let letOld = () => {}
  const oldReady = new Promise<void>(resolve => { letOld = resolve })
  await shim.invoke('demo.unseed')
  await shim.invoke('demo.seed', { daemonAlive: true })
  await page.route('**/v1/protocol/capabilities', r => r.fulfill({ json: { routes: 'v1', topics: 'v1' } }))
  await page.route('**/v1/matter/owner-chat/events**', r => r.fulfill({ json: { running: null, events: [], cursor: 0 } }))
  await page.route('**/v1/matter/owner-chat/work', r => r.fulfill({ json: { references: [], results: [] } }))
  await page.route('**/v1/matter/owner-chat/window**', r => r.fulfill({ json: { messages, earlier: null } }))
  await page.route('**/v1/matter/owner-chat/file**', async r => {
    const q = new URL(r.request().url()).searchParams, id = q.get('id')!, offset = Number(q.get('offset'))
    if (!offset) reads.push(`${id}:${q.get('i')}`)
    if (id === 'old') await oldReady
    const bytes = q.get('i') === '2' ? sticker : phone, end = Math.min(bytes.length, offset + 128 * 1024)
    await r.fulfill({ json: { name: 'x.png', mime: 'image/png', size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), offset, nextOffset: end, contentBase64: bytes.subarray(offset, end).toString('base64') } })
  })
  await openChat(page, shimUrl)
  const scroll = page.locator('#converse-scroll')
  const pictures = scroll.getByTestId('thread-picture')
  await expect(pictures).toHaveCount(2)
  await expect(pictures.first()).toHaveAttribute('aria-label', '打开图片 page-1.png')
  // 在桌面的 CSP 下真的画得出来;文件照旧点开才取;停在最新那一条
  for (const i of [0, 1]) await expect.poll(() => pictures.nth(i).locator('img').evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0)).toBe(true)
  await expect(scroll.getByTestId('thread-open')).toHaveCount(1)
  expect([...reads].sort()).toEqual(['new:0', 'new:2'])
  await expect.poll(() => scroll.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThanOrEqual(2)
  if (SHOTS) await page.screenshot({ path: join(SHOTS, 'shared-thread-pictures.png') })

  // 点一下放大,用的是同一份
  await pictures.first().click()
  await expect(page.locator('dialog img')).toBeVisible()
  if (SHOTS) await page.screenshot({ path: join(SHOTS, 'shared-thread-picture-open.png') })
  await page.keyboard.press('Escape')
  expect(reads).toHaveLength(2)

  // 往上读:上面那张图这时才取;它到了、占的地方变高,正在读的那一条不动
  const reading = scroll.locator('[data-converse-message]').filter({ hasText: '第 3 条回复。' })
  await reading.evaluate(el => { const box = document.getElementById('converse-scroll')!; box.scrollTop += el.getBoundingClientRect().top - box.getBoundingClientRect().top - 4 })
  await expect.poll(() => reads).toContain('old:0')
  await page.waitForTimeout(300)
  const y = (await reading.boundingBox())!.y
  letOld()
  await expect(pictures).toHaveCount(3)
  expect(Math.abs((await reading.boundingBox())!.y - y)).toBeLessThanOrEqual(1)
  expect(errors).toEqual([])
})
