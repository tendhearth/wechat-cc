// 网页点选(2027-01-02):上半是放进网页里的那段脚本(真的鼠标点),下半是会话页:打开 → 点到 → 附在那句话里发出去。
import { readFileSync } from 'node:fs'
import type { Page } from '@playwright/test'
import { test, expect } from './fixtures'
import { placeItem, placeRow, placeSession, rosterItem, routePlaces, routeRoster } from './roster-fixture'

const SCRIPT = readFileSync(new URL('../src-tauri/src/web_pick.js', import.meta.url), 'utf8')
const PAGE = `<!doctype html><title>我的站</title><style>body{margin:0}button{margin:80px;width:200px;height:60px}</style>
<main><ul><li>一</li><li class="row hot">二</li></ul><button id="buy" onclick="window.bought=(window.bought||0)+1">立即
购买</button></main>`
const poll = (page: Page, on: boolean) => page.evaluate(v => JSON.parse((window as any).__ccPick.poll(v)), on)

test.describe('网页里的那段脚本', () => {
  test.beforeEach(async ({ page }) => {
    await page.addInitScript(SCRIPT)
    await page.route('http://localhost:59999/', r => r.fulfill({ contentType: 'text/html; charset=utf-8', body: PAGE }))
    await page.goto('http://localhost:59999/')
  })

  test('没叫它点选时网页照常用；点选时点不动网页，只交出点了什么；截完图才放开', async ({ page }) => {
    await page.locator('#buy').click()
    expect(await page.evaluate(() => (window as any).bought)).toBe(1)
    expect(await poll(page, true)).toEqual({ off: false })
    await page.locator('#buy').click()
    expect(await page.evaluate(() => (window as any).bought)).toBe(1)
    let got: any
    await expect.poll(async () => { got = await poll(page, true); return !!got.pick }).toBe(true)
    expect(got.pick).toMatchObject({ selector: 'button#buy', text: '立即 购买', title: '我的站' })
    expect((await poll(page, true)).pick).toBeUndefined()
    await page.locator('li.hot').click()
    await expect.poll(async () => (got = await poll(page, true)).pick?.selector).toBe('body > main > ul > li.row.hot:nth-of-type(2)')
    expect(await page.locator(got.pick.selector).textContent()).toBe('二')
    await poll(page, false)
    await page.locator('#buy').click()
    expect(await page.evaluate(() => (window as any).bought)).toBe(2)
  })

  test('网页自己造的点击不算；按 Esc 就不点了', async ({ page }) => {
    await poll(page, true)
    await page.evaluate(() => document.querySelector<HTMLElement>('#buy')!.click())
    await page.waitForTimeout(300)
    expect(await poll(page, true)).toEqual({ off: false })
    await page.keyboard.press('Escape')
    expect(await poll(page, true)).toEqual({ off: true })
  })
})

test.describe('会话页', () => {
  test.use({ viewport: { width: 1280, height: 820 } })
  const now = Date.now()
  const pick = { selector: 'main > button#buy', text: '立即购买', title: '我的站', source: '/site/src/Buy.tsx:12', component: 'Buy' }
  const IMAGE = Buffer.from('not really a jpeg').toString('base64')
  const SENT = '这个按钮太小\n\n【网页点选】http://localhost:5173/shop\n元素：main > button#buy，上面写着「立即购买」\n代码：/site/src/Buy.tsx:12，组件 Buy'

  async function open(page: Page, shimUrl: string, o: { here?: boolean; images?: boolean } = {}) {
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'platform', { value: 'MacIntel' })
      const w = window as any
      w.__pick = { calls: [], next: { open: true, off: false, url: 'http://localhost:5173/shop' } }
      let real: any
      // 桌面壳那两条命令由测试来答,别的照旧
      Object.defineProperty(w, '__TAURI__', { configurable: true, get: () => real, set: value => {
        const invoke = value.core.invoke
        real = { ...value, core: { ...value.core, invoke: async (cmd: string, args: any) => {
          if (cmd === 'web_pick_open') { w.__pick.calls.push(args.url); if (/example/.test(args.url)) throw 'web_pick_local_only'; return null }
          if (cmd === 'web_pick_poll') { const { pick, image, ...rest } = w.__pick.next; if (!args.armed) { w.__pick.calls.push('stop'); return rest } delete w.__pick.next.pick; delete w.__pick.next.image; return { ...rest, ...(pick ? { pick } : {}), ...(image ? { image } : {}) } }
          if (cmd === 'show_main_window') { w.__pick.calls.push('front'); return null }
          return invoke(cmd, args)
        } } }
      } })
    })
    await routePlaces(page, () => [placeItem('花园', { sessionIds: ['solo'], updatedAt: now, sessions: [placeSession('solo', 'replied', now)] })])
    await routeRoster(page, [rosterItem('solo', 'solo', { id: 'solo', key: 'terminal:solo', kind: 'terminal', group: 'back', status: 'replied', terminal: { sessionId: 'solo', code: 'solo' }, waiting: undefined, updatedAt: now })])
    await page.route('**/v1/cli/sessions**', r => r.fulfill({ json: { ok: true, sessions: [{ session_id: 'solo', source: 'codex', displayName: 'Codex', status: 'idle', pending: null, stale: false, project: '花园', ...(o.images === false ? {} : { say_images: true }) }] } }))
    await page.route('**/v1/cli/activity**', r => r.fulfill({ json: { ok: true, items: [{ id: 'a', kind: 'said', text: '做好了', at: now }], earlier: null } }))
    await page.route('**/v1/cli/pages**', r => r.fulfill({ json: o.here === false ? { ok: true, here: false, pages: [] } : { ok: true, here: true, pages: [{ url: 'http://localhost:5173/', title: '我的站' }] } }))
    const sent: { uploads: any[]; says: any[]; refuse: boolean } = { uploads: [], says: [], refuse: false }
    await page.route('**/v1/workbench/attachment', r => { const b = r.request().postDataJSON(); sent.uploads.push(b); return sent.refuse ? r.fulfill({ status: 400, json: { error: 'invalid_attachment' } }) : r.fulfill({ json: { attachment: { id: b.id, name: b.name, mime: b.mime, size: 1 } } }) })
    await page.route('**/v1/cli/session-say', r => { sent.says.push(r.request().postDataJSON()); return r.fulfill({ json: { ok: true, accepted: true } }) })
    await page.goto(shimUrl)
    await placeRow(page, '花园').locator('.place-row').click()
    const line = page.locator('#thing-thread .thing-terminal:visible')
    return { line, sent, button: line.locator('.thing-pick'), say: line.locator('textarea'), send: line.getByRole('button', { name: '发送', exact: true }) }
  }
  const arrive = (page: Page, image: string | null = IMAGE) => page.evaluate(([p, i]) => { Object.assign((window as any).__pick.next, { pick: p, ...(i ? { image: i } : {}) }) }, [pick, image] as const)
  const calls = (page: Page) => page.evaluate(() => (window as any).__pick.calls)

  test.beforeEach(async ({ shim }) => { await shim.invoke('demo.seed', { daemonAlive: true }) })

  test('选中正开着的网页，点到的那一处连截图附在这句话里；网页自己发不出去', async ({ page, shimUrl }) => {
    const { line, sent, button, say, send } = await open(page, shimUrl)
    await button.click()
    await line.getByRole('button', { name: '我的站 · localhost:5173' }).click()
    await expect(button).toHaveText('停止点选')
    await arrive(page)
    const chip = line.locator('.thing-pick-chip')
    await expect(chip).toContainText('立即购买')
    await expect(chip.locator('img')).toHaveCount(1)
    await expect(say).toBeFocused()
    await expect(send).toBeDisabled()
    expect(sent.says).toEqual([])
    await say.fill('这个按钮太小')
    await send.click()
    await expect.poll(() => sent.says).toEqual([{ session_id: 'solo', text: SENT, draftId: expect.any(String), attachmentIds: [expect.any(String)] }])
    expect(sent.uploads).toEqual([{ id: sent.says[0].attachmentIds[0], draftId: sent.says[0].draftId, name: '网页点选-1.jpg', mime: 'image/jpeg', base64: IMAGE }])
    await expect(chip).toHaveCount(0)
    await button.click()
    await expect(button).toHaveText('点选网页')
    expect(await calls(page)).toEqual(['http://localhost:5173/', 'front', 'stop'])
  })

  test('图没传成：一个字都没发，话和点到的都还在；能移除再发', async ({ page, shimUrl }) => {
    const { line, sent, button, say, send } = await open(page, shimUrl)
    await button.click()
    await line.getByRole('button', { name: '我的站 · localhost:5173' }).click()
    await arrive(page)
    await expect(line.locator('.thing-pick-chip')).toBeVisible()
    sent.refuse = true
    await say.fill('这个按钮太小')
    await send.click()
    await expect(line.locator('.thing-compose-status [role=status]')).toHaveText(/没发出去/)
    await expect(say).toHaveValue('这个按钮太小')
    expect(sent.says).toEqual([])
    await line.getByRole('button', { name: '移除「立即购买」' }).click()
    await send.click()
    await expect.poll(() => sent.says).toEqual([{ session_id: 'solo', text: '这个按钮太小' }])
  })

  test('那边收不了图就只带位置；外面的网址打不开；会话在别的电脑上时说清楚', async ({ page, shimUrl }) => {
    const { line, sent, button, say, send } = await open(page, shimUrl, { images: false })
    await button.click()
    await line.getByRole('textbox', { name: '网页地址' }).fill('https://example.com')
    await line.getByRole('button', { name: '打开', exact: true }).click()
    await expect(line.locator('.thing-compose-status [role=status]')).toHaveText(/只能打开这台电脑上的网页/)
    await line.getByRole('button', { name: '我的站 · localhost:5173' }).click()
    await arrive(page)
    await expect(line.locator('.thing-pick-chip')).toBeVisible()
    await say.fill('这个按钮太小')
    await send.click()
    await expect.poll(() => sent.says).toEqual([{ session_id: 'solo', text: SENT }])
    expect(sent.uploads).toEqual([])
    await page.evaluate(() => { (window as any).__pick.next.open = false })
    await expect(button).toHaveText('点选网页')
    await page.route('**/v1/cli/pages**', r => r.fulfill({ json: { ok: true, here: false, pages: [] } }))
    await button.click()
    await expect(line.locator('.thing-compose-status [role=status]')).toHaveText(/在另一台电脑上/)
  })
})
