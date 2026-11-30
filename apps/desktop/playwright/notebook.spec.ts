import type { Page } from '@playwright/test'
import type { NotebookDeletionT, NotebookEntryT, NotebookPaperT, NotebookPenT } from '@wechat-cc/protocol'
import { test, expect, clickNav } from './fixtures'
import { NOTEBOOK_CACHE_KEY } from '../src/modules/notebook-state.js'

const october = '2026-10-28'
const november = '2026-11-04'
const pageDay = '2026-11-19'
const followingDay = '2026-11-20'
const writeInput = '#notebook-write'
const uniqueLine = 'notebook-private-71c6'
const pen: NotebookPenT = { font: 'kai', ink: 'blueBlack', reason: '慢一点写' }

function row(id: number, author: NotebookEntryT['author'], body: string, date: string, refId: string | null = null, refDay?: string): NotebookEntryT {
  return {
    id: `00000000-0000-4000-8000-${String(id).padStart(12, '0')}`, author, body,
    createdAt: new Date(`${date}T15:00:00`).getTime() + id, refId,
    day: date, refDay, struckAt: null, clientId: null, origin: 'desktop',
  }
}

function gate() {
  let release!: () => void
  const wait = new Promise<void>(resolve => { release = resolve })
  return { wait, release }
}

async function mockNotebook(page: Page, initial: Record<string, NotebookEntryT[]> = {}, pagePen = pen) {
  const entries = structuredClone(initial)
  const writes: { body: string, clientId: string }[] = []
  const reads: URLSearchParams[] = []
  const strikes: { id: string, struck: boolean }[] = []
  const deletes: string[] = []
  const deletions: NotebookDeletionT[] = []
  const settings: { paper: NotebookPaperT, failWrite: boolean, writeDelay: number, today: string, writeDay?: string, readGate?: Promise<void> } = {
    paper: 'ruled', failWrite: false, writeDelay: 0, today: pageDay,
  }
  await page.route(/\/v1\/notebook(\?.*)?$/, async route => {
    const query = new URL(route.request().url()).searchParams
    reads.push(query)
    const day = query.get('day') ?? settings.today
    await settings.readGate
    await route.fulfill({ json: {
      day, today: settings.today, days: Object.keys(entries).filter(day => entries[day]!.length).sort().reverse(),
      entries: entries[day] ?? [], pen: pagePen, penPending: false, paper: settings.paper,
    } })
  })
  await page.route('**/v1/notebook/write', async route => {
    const request = route.request().postDataJSON() as typeof writes[number]
    writes.push(request)
    if (settings.writeDelay) await new Promise(resolve => setTimeout(resolve, settings.writeDelay))
    if (settings.failWrite) {
      await route.fulfill({ status: 500, json: { error: 'notebook_unavailable' } })
      return
    }
    const writeDay = settings.writeDay ?? settings.today
    const current = entries[writeDay] ??= []
    const known = Object.values(entries).flat().find(entry => entry.clientId === request.clientId)
    // Keep the simulated browser timestamp independent of the daemon's day.
    const entry = known ?? { ...row(100 + current.length, 'owner', request.body, pageDay), day: writeDay, clientId: request.clientId }
    if (!known) current.push(entry)
    await route.fulfill({ json: { entry } })
  })
  await page.route('**/v1/notebook/strike', async route => {
    const request = route.request().postDataJSON() as typeof strikes[number]
    strikes.push(request)
    const entry = Object.values(entries).flat().find(entry => entry.id === request.id)!
    entry.struckAt = request.struck ? new Date(`${pageDay}T16:00:00`).getTime() : null
    await route.fulfill({ json: { ok: true } })
  })
  await page.route('**/v1/notebook/paper', async route => {
    settings.paper = route.request().postDataJSON().paper
    await route.fulfill({ json: { paper: settings.paper } })
  })
  await page.route(/\/v1\/notebook\/deletions\?/, async route => {
    const after = Number(new URL(route.request().url()).searchParams.get('after'))
    await route.fulfill({ json: { deleted: deletions.slice(after), nextAfter: deletions.length, more: false } })
  })
  await page.route('**/v1/notebook/delete', async route => {
    const { id } = route.request().postDataJSON() as { id: string }
    deletes.push(id)
    const entry = Object.values(entries).flat().find(row => row.id === id)
    const removed = Object.values(entries).flat().filter(row => row.id === id || (entry?.author === 'owner' && row.refId === id))
    const deleted = removed.map(({ id, clientId }) => ({ id, clientId, clearsPenReason: false }))
    deletions.push(...deleted)
    for (const day of Object.keys(entries)) entries[day] = entries[day]!.filter(row => !removed.includes(row))
    await route.fulfill({ json: { ok: true, deleted } })
  })
  return { entries, reads, writes, strikes, deletes, deletions, settings }
}

test.beforeEach(async ({ page, shim }) => {
  await shim.invoke('demo.seed', { daemonAlive: true })
  await page.clock.install({ time: new Date(`${pageDay}T15:00:00`) })
})

test('打开即聚焦，读取挂起和写响应延迟时仍立即落字，正文不进 console', async ({ page, shimUrl }) => {
  const { writes, settings } = await mockNotebook(page)
  const read = gate()
  settings.readGate = read.wait
  settings.writeDelay = 3000
  let leaked = false
  page.on('console', message => { leaked ||= message.text().includes(uniqueLine) })
  try {
    await page.goto(shimUrl)
    await clickNav(page, 'notebook')
    const input = page.locator(writeInput)
    await expect(input).toBeFocused()
    await expect(input).toHaveAttribute('placeholder', '接着写…')
    await input.fill(uniqueLine)
    await input.dispatchEvent('keydown', { key: 'Enter', isComposing: true })
    await expect(input).toHaveValue(uniqueLine)
    await input.press('Shift+Enter')
    await input.press('1')
    await expect(input).toHaveCSS('height', '72px')

    const pending = page.waitForResponse('**/v1/notebook/write')
    let responded = false
    void pending.then(() => { responded = true })
    await input.press('Enter')
    await expect(page.locator('.notebook-text')).toHaveText(`${uniqueLine} 1`)
    expect(responded).toBe(false)
    await expect(input).toBeFocused()
    await expect(input).toHaveValue('')
    await pending
    expect(writes).toHaveLength(1)
    read.release()
    await expect(page.locator('.notebook-strike')).toHaveCount(1)
    expect(leaked).toBe(false)
  } finally {
    read.release()
  }
})

test('失败的字一直在纸上，五秒后才标记，三十秒重发使用同一个 clientId', async ({ page, shimUrl }) => {
  const { writes, settings, entries } = await mockNotebook(page)
  settings.failWrite = true
  let dialogs = 0
  page.on('dialog', async dialog => { dialogs++; await dialog.dismiss() })
  await page.goto(shimUrl)
  await clickNav(page, 'notebook')
  const failed = page.waitForResponse('**/v1/notebook/write')
  await page.locator(writeInput).fill('留在纸上的字')
  await page.locator(writeInput).press('Enter')
  expect((await failed).status()).toBe(500)
  await expect(page.locator('.notebook-entry')).toContainText('留在纸上的字')
  const pending = page.getByText('还没存上')
  await expect(pending).toHaveCount(0)
  await page.clock.fastForward(5400)
  await expect(pending).toBeVisible()
  expect(dialogs).toBe(0)

  settings.failWrite = false
  await page.clock.fastForward(30_000)
  await expect(pending).toHaveCount(0)
  expect(writes).toHaveLength(2)
  expect(writes[1]!.clientId).toBe(writes[0]!.clientId)
  expect(entries[pageDay]).toHaveLength(1)
  await expect(page.locator('.notebook-text')).toHaveText('留在纸上的字')
})

test('两个人的字落在同一行距，CC 落款可翻到旧页，翻页跳过空白日期', async ({ page, shimUrl }) => {
  const old = row(1, 'owner', '第一笔', october)
  const { reads } = await mockNotebook(page, {
    [october]: [old],
    [november]: [row(2, 'owner', '第二笔', november)],
    [pageDay]: [row(3, 'owner', '今天写的', pageDay), row(4, 'cc', '接着那天的想法写', pageDay, old.id, october)],
  })
  await page.goto(shimUrl)
  await clickNav(page, 'notebook')
  const owner = page.locator('.notebook-entry[data-author="owner"]')
  const cc = page.locator('.notebook-entry[data-author="cc"]')
  await expect(cc).toContainText('CC，下午')
  const first = await owner.locator('p').evaluate(el => {
    return el.getBoundingClientRect().x
  })
  const second = await cc.locator('p').evaluate(el => {
    return el.getBoundingClientRect().x
  })
  expect(second - first).toBe(96)
  expect(reads.map(query => query.get('day'))).toEqual([pageDay])
  expect(await page.locator('.notebook-entry').evaluateAll(rows => rows.map(row => {
    const sheet = row.closest('.notebook-sheet')!
    return (row.getBoundingClientRect().top - sheet.getBoundingClientRect().top) % 36
  }))).toEqual([0, 0])

  await expect(page.getByRole('button', { name: '后一页' })).toBeDisabled()
  // 这个按钮是界面的字,不跟着 CC 的笔走:不斜,字体和主人那一列一样。
  const refButton = page.getByRole('button', { name: '接着你 10 月 28 日那一条' })
  await expect(refButton).toHaveCSS('font-style', 'normal')
  expect(await refButton.evaluate(node => getComputedStyle(node).fontFamily))
    .toBe(await page.locator('#notebook-write').evaluate(node => getComputedStyle(node).fontFamily))
  await refButton.click()
  await expect(page.getByText('第一笔', { exact: true })).toBeInViewport()
  await expect.poll(() => reads.map(query => query.get('day'))).toEqual([pageDay, october])
  await expect(page.locator('#notebook-date')).toHaveText('10 月 28 日')
  await expect(page.locator(writeInput)).toBeHidden()
  await expect(page.getByRole('button', { name: '前一页' })).toBeDisabled()
  await page.getByRole('button', { name: '后一页' }).click()
  await expect(page.locator('#notebook-date')).toHaveText('11 月 4 日')
  await expect(page.locator(writeInput)).toBeHidden()
  await page.getByRole('button', { name: '回到今天' }).click()
  await expect(page.locator(writeInput)).toBeFocused()
})

test('划掉和恢复只给主人，换纸由 daemon 保存，刷新时先画上次读的那天', async ({ page, shimUrl }) => {
  const old = row(1, 'owner', '上次翻的那一天', october)
  const { strikes, settings } = await mockNotebook(page, {
    [october]: [old, row(2, 'cc', '页边落款', october, old.id, october)],
  })
  await page.goto(shimUrl)
  await clickNav(page, 'notebook')
  await page.getByRole('button', { name: '前一页' }).click()
  const owner = page.locator('.notebook-entry[data-author="owner"]')
  const cc = page.locator('.notebook-entry[data-author="cc"]')
  await expect(cc.getByRole('button', { name: '接着你上面那一条' })).toBeVisible()
  await expect(cc.locator('.notebook-strike')).toHaveCount(0)
  const strike = owner.getByRole('button', { name: '划掉' })
  await expect(strike).toHaveCSS('opacity', '0')
  await strike.focus()
  await expect(strike).toHaveCSS('opacity', '1')
  await strike.press('Enter')
  await expect(owner.locator('p')).toHaveCSS('text-decoration-line', 'line-through')
  await owner.getByRole('button', { name: '恢复' }).click()
  await expect(owner.locator('p')).toHaveCSS('text-decoration-line', 'none')
  expect(strikes).toEqual([{ id: old.id, struck: true }, { id: old.id, struck: false }])

  const sheet = page.locator('.notebook-sheet')
  await expect(sheet).toHaveCSS('background-image', /repeating-linear-gradient/)
  await expect(page.getByRole('button', { name: '换成横线' })).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByRole('button', { name: '换成白纸' }).locator('svg')).toBeVisible()
  await page.getByRole('button', { name: '换成白纸' }).click()
  await expect(sheet).toHaveCSS('background-image', 'none')
  await expect(page.getByRole('button', { name: '换成白纸' })).toHaveAttribute('aria-pressed', 'true')
  const reading = gate()
  settings.readGate = reading.wait
  try {
    await page.reload()
    await clickNav(page, 'notebook')
    await expect(page.locator('#notebook-date')).toHaveText('10 月 28 日')
    await expect(owner).toContainText('上次翻的那一天')
    await expect(sheet).toHaveCSS('background-image', 'none')
    await expect(page.getByRole('button', { name: '换成横线' })).toBeVisible()
  } finally {
    reading.release()
  }
})

test('删除前可取消，删 CC 的一行与删主人原文时的提示和结果各自正确', async ({ page, shimUrl }) => {
  const owner = row(1, 'owner', '主人原文', pageDay)
  const reply = row(2, 'cc', 'CC 的第一条回复', pageDay, owner.id, pageDay)
  const otherReply = row(3, 'cc', 'CC 的另一条回复', pageDay, owner.id, pageDay)
  const { deletes } = await mockNotebook(page, { [pageDay]: [owner, reply, otherReply] })
  await page.goto(shimUrl)
  await clickNav(page, 'notebook')
  const dialog = page.getByRole('dialog', { name: '删掉这一行？' })
  const line = (entry: NotebookEntryT) => page.locator('.notebook-entry').filter({ hasText: entry.body })
  const startDelete = async (entry: NotebookEntryT) => {
    await line(entry).hover()
    await line(entry).getByRole('button', { name: '删除', exact: true }).click()
    await expect(dialog).toBeVisible()
  }
  await startDelete(owner)
  await expect(page.locator('.notebook-hint')).toHaveText('划掉的，CC 以后不会再读。')
  await expect(dialog.getByText('删掉后 CC 以后也读不到了。', { exact: false })).toBeVisible()
  const buttonStyle = (label: string) => dialog.getByRole('button', { name: label }).evaluate(el => {
    const { color, fontWeight } = getComputedStyle(el)
    return { color, weight: Number(fontWeight) }
  })
  const deletion = await buttonStyle('删除')
  const cancel = await buttonStyle('取消')
  expect(deletion.weight).toBeGreaterThan(cancel.weight)
  expect(deletion.color).not.toBe(cancel.color)
  await expect(dialog.getByText('CC 对它的回复也会一起删掉。')).toBeVisible()
  await dialog.getByRole('button', { name: '取消' }).click()
  await expect(line(owner)).toBeVisible()
  expect(deletes).toEqual([])
  await startDelete(reply)
  await expect(dialog.getByText('CC 对它的回复也会一起删掉。')).toBeHidden()
  expect(deletes).toEqual([])
  await dialog.getByRole('button', { name: '删除', exact: true }).click()
  await expect(line(reply)).toHaveCount(0)
  await expect(line(otherReply)).toBeVisible()
  await expect(line(owner)).toBeVisible()
  await startDelete(owner)
  await dialog.getByRole('button', { name: '删除', exact: true }).click()
  await expect(page.locator('.notebook-entry')).toHaveCount(0)
  expect(deletes).toEqual([reply.id, owner.id])
})

test('六十秒静静刷页，保留焦点和草稿，CC 等主人放下笔再出现', async ({ page, shimUrl }) => {
  const original = row(1, 'owner', '先写一笔', pageDay)
  const fillers = Array.from({ length: 18 }, (_, i) => row(i + 10, 'owner', `同一天的第 ${i + 2} 笔`, pageDay))
  const { entries } = await mockNotebook(page, { [pageDay]: [original, ...fillers] })
  await page.goto(shimUrl)
  await clickNav(page, 'notebook')
  await expect(page.locator('.notebook-text').first()).toHaveText(original.body)
  const input = page.locator(writeInput)
  await input.fill('正在想')
  const scroll = page.locator('.notebook-scroll')
  await scroll.evaluate(el => { el.scrollTop = 180 })
  entries[pageDay]!.push(row(50, 'cc', '后来添的一笔', pageDay))
  const updated = page.waitForResponse(/\/v1\/notebook\?day=/)
  await page.clock.fastForward(60_000)
  await updated
  await expect.poll(() => page.evaluate(key => JSON.parse(localStorage.getItem(key) ?? '{}').entries?.length, NOTEBOOK_CACHE_KEY))
    .toBe(fillers.length + 2)
  expect(await scroll.evaluate(el => el.scrollTop)).toBe(180)
  await expect(input).toBeFocused()
  await expect(input).toHaveValue('正在想')
  await expect(page.locator('.notebook-entry[data-author="cc"]')).toHaveCount(0)
  await input.evaluate(el => {
    (el as HTMLTextAreaElement).value = ''
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await expect(page.locator('.notebook-entry[data-author="cc"]')).toContainText('后来添的一笔')
  expect(await scroll.evaluate(el => el.scrollTop)).toBe(180)
  await expect(input).toBeFocused()
})

for (const [font, family] of [
  ['kai', 'TH Pen Kai'], ['hand', 'TH Pen Hand'], ['fangsong', 'TH Pen Fangsong'], ['songItalic', null],
] as const) {
  test(`CC 用 ${font} 写字，桌面报全四支笔`, async ({ page, shimUrl }) => {
    const { reads } = await mockNotebook(page, {
      [pageDay]: [row(1, 'owner', '主人写字', pageDay), row(2, 'cc', 'CC 写字', pageDay)],
    }, { ...pen, font })
    await page.goto(shimUrl)
    await clickNav(page, 'notebook')
    const style = (author: string) => page.locator(`[data-author="${author}"] .notebook-text`).evaluate(el => {
      const { fontFamily, fontStyle, color } = getComputedStyle(el)
      return { fontFamily, fontStyle, color }
    })
    const owner = await style('owner')
    const cc = await style('cc')
    expect(reads[0]?.get('fonts')?.split(',')).toEqual(['kai', 'hand', 'fangsong', 'songItalic'])
    if (family) {
      expect(cc.fontFamily.replace(/^"/, '').startsWith(family)).toBe(true)
      expect(cc.fontStyle).toBe('normal')
      expect(await page.evaluate(name => document.fonts.check(`400 19px "${name}"`, '写字')
        && [...document.fonts].some(face => face.family.replaceAll('"', '') === name && face.status === 'loaded'), family)).toBe(true)
      await expect(page.locator('[data-author="cc"] .notebook-meta')).toHaveCSS('font-family', cc.fontFamily)
    } else {
      expect(cc.fontFamily).toBe(owner.fontFamily)
      expect(cc.fontStyle).toBe('italic')
    }
    expect([cc.fontFamily, cc.fontStyle]).not.toEqual([owner.fontFamily, owner.fontStyle])
    expect(cc.color).not.toBe(owner.color)
  })
}

test('缓存里的 CC 字等随包字体加载，失败后直接画成宋体斜', async ({ page, shimUrl }) => {
  const font = gate()
  const cc = row(2, 'cc', '缓存中的 CC 字', pageDay)
  await page.addInitScript(({ key, entry, pagePen }) => {
    localStorage.setItem(key, JSON.stringify({
      day: entry.day, today: entry.day, days: [entry.day], entries: [entry], pen: pagePen, paper: 'ruled',
    }))
  }, { key: NOTEBOOK_CACHE_KEY, entry: cc, pagePen: pen })
  await mockNotebook(page, { [pageDay]: [cc] })
  await page.route('**/th-pen-kai.woff2', async route => {
    await font.wait
    await route.abort()
  })
  const request = page.waitForRequest('**/th-pen-kai.woff2')
  try {
    await page.goto(shimUrl)
    await clickNav(page, 'notebook')
    await request
    await expect(page.locator(writeInput)).toBeFocused()
    await expect(page.getByText(cc.body)).toHaveCount(0)
  } finally {
    font.release()
  }
  await expect(page.getByText(cc.body)).toHaveCSS('font-style', 'italic')
  await expect(page.getByText(cc.body)).toHaveCSS('font-family', await page.locator(writeInput).evaluate(el => getComputedStyle(el).fontFamily))
})

test('静静取页跟着 daemon 跨午夜，保留草稿和焦点，补写按回执挪页', async ({ page, shimUrl }) => {
  const { reads, settings } = await mockNotebook(page, {
    [pageDay]: [row(1, 'owner', '旧页原有的一笔', pageDay)],
    [followingDay]: [row(2, 'owner', '新页原有的一笔', followingDay)],
  })
  settings.failWrite = true
  await page.goto(shimUrl)
  await clickNav(page, 'notebook')
  const input = page.locator(writeInput)
  await expect(page.getByText('旧页原有的一笔')).toBeVisible()
  const failure = page.waitForResponse('**/v1/notebook/write')
  await input.fill('跨午夜补送的一笔')
  await input.press('Enter')
  expect((await failure).status()).toBe(500)
  await expect(page.getByText('跨午夜补送的一笔')).toBeVisible()
  await input.fill('跨午夜还在写的草稿')
  settings.today = followingDay
  await page.clock.fastForward(60_000)
  await expect(page.getByText('新页原有的一笔')).toBeVisible()
  expect(reads.map(query => query.get('day'))).toEqual([pageDay, pageDay, followingDay])
  await expect(input).toBeFocused()
  await expect(input).toHaveValue('跨午夜还在写的草稿')
  await expect(page.locator('#notebook-date')).toHaveText('今天')
  await expect(page.getByText('跨午夜补送的一笔')).toHaveCount(0)
  await page.getByRole('button', { name: '前一页' }).click()
  await expect(input).toBeHidden()
  await expect(page.getByText('跨午夜补送的一笔')).toBeVisible()
  settings.failWrite = false
  await page.clock.fastForward(30_000)
  await expect(page.getByText('跨午夜补送的一笔')).toHaveCount(0)
  await page.getByRole('button', { name: '回到今天' }).click()
  await expect(page.getByText('跨午夜补送的一笔')).toHaveCount(1)
  await expect(input).toHaveValue('跨午夜还在写的草稿')
})

test('同日同一时段的连续 CC 留言只在末条落款，引用各自保留', async ({ page, shimUrl }) => {
  const old = row(1, 'owner', '旧页文字', october)
  const owner = row(4, 'owner', '主人夹写的一笔', pageDay)
  await mockNotebook(page, {
    [october]: [old],
    [pageDay]: [
      row(2, 'cc', '连续第一条', pageDay, old.id, october),
      row(3, 'cc', '连续第二条', pageDay, old.id, october),
      owner,
      row(5, 'cc', '主人写过后的留言', pageDay, owner.id, pageDay),
      { ...row(6, 'cc', '换时段后的留言', pageDay, old.id), createdAt: new Date(`${pageDay}T18:00:00`).getTime() },
    ],
  })
  await page.goto(shimUrl)
  await clickNav(page, 'notebook')
  const cc = page.locator('[data-author="cc"]')
  await expect(cc).toHaveCount(4)
  await expect(cc.nth(0).getByText('CC，下午')).toHaveCount(0)
  await expect(cc.nth(1).getByText('CC，下午')).toBeVisible()
  await expect(cc.nth(2).getByText('CC，下午')).toBeVisible()
  await expect(cc.nth(3).getByText('CC，傍晚')).toBeVisible()
  for (const index of [0, 1]) {
    await expect(cc.nth(index).getByRole('button', { name: '接着你 10 月 28 日那一条' })).toBeVisible()
  }
  await expect(cc.nth(2).getByRole('button', { name: '接着你上面那一条' })).toBeVisible()
  // 换了时段的那条没有「接着…」;CC 的行现在多了删除(11-30),所以只断言没有引用按钮
  await expect(cc.nth(3).getByRole('button', { name: /^接着/ })).toHaveCount(0)
  await expect(cc.nth(3).getByRole('button', { name: '删除', exact: true })).toHaveCount(1)
})

for (const width of [1280, 760]) {
  test(`${width} 窗口里本子是记忆前面唯一的入口，页面与现有工作台对齐`, async ({ page, shimUrl }) => {
    await page.setViewportSize({ width, height: 820 })
    await mockNotebook(page)
    await page.goto(shimUrl)
    const rail = page.locator('#dash-global-rail')
    const entry = rail.getByRole('button', { name: '本子' })
    if (width === 760) {
      await expect(rail).toBeHidden()
      await page.locator('#desk-rail-toggle').click()
    }
    await expect(entry).toHaveCount(1)
    expect(await entry.evaluate(el => (el.nextElementSibling as HTMLElement)?.dataset.pane)).toBe('memory')
    await clickNav(page, 'notebook')
    await expect(entry).toHaveAttribute('aria-current', 'page')
    const panel = page.locator('#notebook-pane')
    await expect(panel).toBeVisible()
    await expect(page.locator('.cc-now-pane')).toBeHidden()
    const box = (await panel.boundingBox())!
    if (width === 1280) {
      await expect(rail.locator('.places-strip')).toBeVisible()
      expect(box.x).toBeGreaterThanOrEqual(284)
    } else {
      await page.locator('#desk-rail-toggle').click()
      await expect(rail).toBeHidden()
      const compactBox = (await panel.boundingBox())!
      expect(compactBox.x).toBeLessThan(box.x)
      expect(compactBox.width).toBeGreaterThan(box.width)
      expect(compactBox.x + compactBox.width).toBeLessThanOrEqual(width)
    }
  })
}

const mailPath = '**/v1/notebook/unseen'
const seenPath = '**/v1/notebook/seen'
const mailName = '本子上有 CC 的回信'
const mailDot = '#desk-notebook-dot'
const emptyMail = { ok: true, unseen: false, day: null }

for (const via of ['信封', '本子行'] as const) {
  test(`点${via}翻到回信那天，读回来以后信封和小点消失`, async ({ page, shimUrl }) => {
    await page.setViewportSize({ width: 1280, height: 820 })
    const owner = row(901, 'owner', 'fixture', october)
    const reply = row(902, 'cc', 'fixture', october, owner.id)
    const { reads, settings } = await mockNotebook(page, { [october]: [owner, reply] })
    const read = gate()
    settings.readGate = read.wait
    const confirmed: string[][] = []
    await page.route(seenPath, route => {
      confirmed.push(route.request().postDataJSON().ids)
      return route.fulfill({ json: { ok: true } })
    })
    await page.route(mailPath, route => route.fulfill({ json: confirmed.length
      ? emptyMail : { ok: true, unseen: true, day: october } }))
    try {
      await page.goto(shimUrl)
      await expect(page.locator('#dash-global-rail')).toBeVisible()
      const envelope = page.getByRole('button', { name: mailName, exact: true })
      const notebook = page.getByRole('button', { name: '本子，有回信', exact: true })
      await expect(envelope).toBeVisible()
      await expect(envelope).toHaveAttribute('title', mailName)
      await expect(envelope.locator('img')).toHaveCSS('width', '22px')
      await expect(page.locator(mailDot)).toBeVisible()
      await page.locator('#topbar-cc').focus()
      await page.keyboard.press('Tab')
      await expect(page.locator('#desk-cc-status')).toBeFocused()
      await page.keyboard.press('Tab')
      await expect(envelope).toBeFocused()
      if (via === '信封') await page.keyboard.press('Enter')
      else await notebook.click()
      await expect(page.locator('#notebook-date')).toHaveText('10 月 28 日')
      await expect.poll(() => reads.map(q => q.get('day'))).toEqual([october])
      await expect(envelope).toBeVisible()
      read.release()
      await expect(envelope).toBeHidden()
      expect(confirmed).toEqual([[reply.id]])
      await expect(page.locator(mailDot)).toBeHidden()
      await expect(page.getByRole('button', { name: '本子', exact: true })).toBeVisible()
    } finally {
      read.release()
    }
  })
}

for (const leaveNotebook of [false, true]) {
  test(leaveNotebook ? '切到别页后窗口回到前台也不确认回信' : '后台刷出回信后，等窗口可见再确认', async ({ page, shimUrl }) => {
    await page.setViewportSize({ width: 1280, height: 820 })
    await page.addInitScript(() => {
      let visible = true
      Object.defineProperties(document, {
        visibilityState: { get: () => visible ? 'visible' : 'hidden' },
        hidden: { get: () => !visible },
      })
      document.addEventListener('test-visibility', event => {
        visible = (event as CustomEvent<boolean>).detail
        document.dispatchEvent(new Event('visibilitychange'))
      })
    })
    const setVisible = (visible: boolean) => page.evaluate(value => {
      document.dispatchEvent(new CustomEvent('test-visibility', { detail: value }))
    }, visible)
    const owner = row(903, 'owner', 'fixture', pageDay)
    const reply = row(904, 'cc', 'fixture', pageDay, owner.id)
    const { entries } = await mockNotebook(page, { [pageDay]: [owner] })
    const confirmed: string[][] = []
    await page.route(seenPath, route => {
      confirmed.push(route.request().postDataJSON().ids)
      return route.fulfill({ json: { ok: true } })
    })
    await page.route(mailPath, route => route.fulfill({ json: confirmed.length
      ? emptyMail : { ok: true, unseen: true, day: pageDay } }))

    await page.goto(shimUrl)
    await expect(page.locator('#dash-global-rail')).toBeVisible()
    const envelope = page.getByRole('button', { name: mailName, exact: true })
    await expect(envelope).toBeVisible()
    await envelope.click()
    await expect(page.locator('.notebook-entry[data-author="owner"]')).toBeVisible()

    await setVisible(false)
    entries[pageDay]!.push(reply)
    await page.clock.fastForward(60_000)
    await expect(page.locator('.notebook-entry[data-author="cc"]')).toBeVisible()
    await page.clock.runFor(100)
    expect(confirmed).toEqual([])
    await expect(envelope).toBeVisible()
    await expect(page.locator(mailDot)).toBeVisible()

    if (leaveNotebook) await clickNav(page, 'overview')
    const recheck = page.waitForResponse(mailPath)
    await setVisible(true)
    await recheck
    if (leaveNotebook) {
      await page.clock.runFor(100)
      expect(confirmed).toEqual([])
      await expect(envelope).toBeVisible()
      await expect(page.locator(mailDot)).toBeVisible()
      await envelope.click()
    }
    await expect(envelope).toBeHidden()
    await expect(page.locator(mailDot)).toBeHidden()
    expect(confirmed).toEqual([[reply.id]])
  })
}

test('刷新后回信还在滚动区下方，滚到眼前才确认并收起信', async ({ page, shimUrl }) => {
  await page.setViewportSize({ width: 1280, height: 820 })
  const owners = Array.from({ length: 40 }, (_, index) => row(1000 + index, 'owner', 'fixture', pageDay))
  const reply = row(1050, 'cc', 'fixture', pageDay, owners[0]!.id)
  const { entries } = await mockNotebook(page, { [pageDay]: owners })
  const confirmed: string[][] = []
  await page.route(seenPath, route => {
    confirmed.push(route.request().postDataJSON().ids)
    return route.fulfill({ json: { ok: true } })
  })
  await page.route(mailPath, route => route.fulfill({ json: entries[pageDay]!.includes(reply) && !confirmed.length
    ? { ok: true, unseen: true, day: pageDay } : emptyMail }))

  await page.goto(shimUrl)
  await expect(page.locator('#dash-global-rail')).toBeVisible()
  await clickNav(page, 'notebook')
  await expect(page.locator('.notebook-entry[data-author="owner"]')).toHaveCount(owners.length)
  const scroll = page.locator('.notebook-scroll')
  await scroll.evaluate(node => { node.scrollTop = 0 })
  entries[pageDay]!.push(reply)
  await page.clock.fastForward(60_000)
  const replyRow = page.locator('.notebook-entry[data-author="cc"]')
  await expect(replyRow).toHaveCount(1)
  await expect(replyRow).not.toBeInViewport()
  await page.clock.runFor(100)
  const envelope = page.getByRole('button', { name: mailName, exact: true })
  await expect(envelope).toBeVisible()
  await expect(page.locator(mailDot)).toBeVisible()
  expect(confirmed).toEqual([])

  await scroll.evaluate(node => { node.scrollTop = node.scrollHeight })
  await expect(replyRow).toBeInViewport({ ratio: 0.5 })
  await expect(envelope).toBeHidden()
  await expect(page.locator(mailDot)).toBeHidden()
  expect(confirmed).toEqual([[reply.id]])
})


test('宽窗口没有回信就不摆信，写成功后每 20 秒查一次', async ({ page, shimUrl }) => {
  await page.setViewportSize({ width: 1280, height: 820 })
  const { reads } = await mockNotebook(page)
  let checks = 0
  await page.route(mailPath, route => {
    checks++
    return route.fulfill({ json: emptyMail })
  })
  await page.goto(shimUrl)
  await expect(page.locator('#dash-global-rail')).toBeVisible()
  await clickNav(page, 'notebook')
  await expect.poll(() => reads.length).toBeGreaterThan(0)
  await expect.poll(() => checks).toBeGreaterThanOrEqual(1)
  await expect(page.locator('#desk-notebook-envelope')).toBeHidden()
  await expect(page.locator(mailDot)).toBeHidden()
  const saved = page.waitForResponse('**/v1/notebook/write')
  await page.locator(writeInput).fill('fixture')
  await page.locator(writeInput).press('Enter')
  expect((await saved).ok()).toBe(true)
  await expect(page.locator('.notebook-strike')).toBeVisible()
  const before = checks
  await page.clock.fastForward(20_100)
  await expect.poll(() => checks).toBe(before + 1)
  await page.clock.fastForward(20_000)
  await expect.poll(() => checks).toBe(before + 2)
})

test('CC 停止的宽窗口没有信，也不查回信', async ({ page, shim, shimUrl }) => {
  await shim.invoke('demo.seed', { daemonAlive: false })
  await page.setViewportSize({ width: 1280, height: 820 })
  await mockNotebook(page)
  let checks = 0
  await page.route(mailPath, route => {
    checks++
    return route.fulfill({ json: { ok: true, unseen: true, day: october } })
  })
  await page.goto(shimUrl)
  await expect(page.locator('#dash-global-rail')).toBeVisible()
  await expect(page.locator('#desk-cc-presence')).toHaveText('CC 没在运行')
  await clickNav(page, 'notebook')
  await expect(page.locator('#notebook-date')).toHaveText('今天')
  await page.clock.fastForward(61_000)
  await expect(page.locator('#desk-notebook-envelope')).toBeHidden()
  await expect(page.locator(mailDot)).toBeHidden()
  expect(checks).toBe(0)
})

test('主人和 CC 的第二行跟横线同节距，字在横线上方', async ({ page, shimUrl }) => {
  const owner = row(1, 'owner', '主人写的第一行\n主人写的第二行', pageDay)
  const reply = row(2, 'cc', 'CC 写的第一行\nCC 写的第二行', pageDay, owner.id, pageDay)
  await mockNotebook(page, { [pageDay]: [owner, reply] })
  await page.goto(shimUrl)
  await clickNav(page, 'notebook')
  await expect(page.locator('.notebook-text')).toHaveCount(2)
  const measurements = await page.locator('.notebook-text').evaluateAll(elements => elements.map(el => {
    const sheet = el.closest('.notebook-sheet')!
    const style = getComputedStyle(sheet)
    const interval = Number.parseFloat(style.getPropertyValue('--notebook-line'))
    // A run containing only the second line returns one text rectangle.
    const node = el.firstChild!
    const range = document.createRange()
    range.setStart(node, el.textContent!.indexOf('\n') + 1)
    range.setEnd(node, el.textContent!.length)
    const bottom = range.getBoundingClientRect().bottom - sheet.getBoundingClientRect().top
    return { height: el.getBoundingClientRect().height, interval, bottom: bottom % interval, background: style.backgroundImage }
  }))
  for (const line of measurements) {
    expect(line.height).toBe(line.interval * 2)
    expect(line.background).toContain('32px')
    expect(line.bottom).toBeLessThanOrEqual(32)
    expect(line.bottom).toBeGreaterThan(20)
  }
})

test('同步别端删除后清掉另一日的缓存', async ({ page, shimUrl }) => {
  const owner = { ...row(1, 'owner', '别端删掉的原文', october), clientId: 'deleted-write' }
  const reply = row(2, 'cc', '别端删掉的回信', november, owner.id, october)
  const today = row(3, 'owner', '当天保留', pageDay)
  const previous = row(4, 'owner', '前一天保留', november)
  const { entries, deletions, settings } = await mockNotebook(page, { [pageDay]: [today], [november]: [previous, reply], [october]: [owner] })
  await page.goto(shimUrl)
  await clickNav(page, 'notebook')
  await expect(page.getByText(today.body)).toBeVisible()
  await page.getByRole('button', { name: '前一页' }).click()
  await expect(page.getByText(reply.body)).toBeVisible()
  await page.getByRole('button', { name: '后一页' }).click()
  await expect(page.getByText(today.body)).toBeVisible()
  entries[november] = [previous]
  entries[october] = []
  deletions.push(...[owner, reply].map(({ id, clientId }) => ({ id, clientId, clearsPenReason: false })))
  const synced = page.waitForResponse(async response =>
    response.url().includes('/v1/notebook/deletions?') && (await response.json()).deleted.length === 2)
  await page.clock.fastForward(60_000)
  await synced
  // Lose the connection before revisiting the page that formerly contained the reply.
  const read = gate()
  settings.readGate = read.wait
  try {
    await page.getByRole('button', { name: '前一页' }).click()
    await expect(page.getByText(previous.body)).toBeVisible()
    await expect(page.getByText(reply.body)).toHaveCount(0)
  } finally { read.release() }
})
