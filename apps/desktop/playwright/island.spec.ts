import { join } from 'node:path'
import type { Page } from '@playwright/test'
import { test, expect } from './fixtures'

// 屏幕顶上的小岛(设计稿 docs/superpowers/specs/2026-12-14-island-design.md)在浏览器预览里的样子:
// 没有原生宿主,鼠标进出用网页自己的事件,刘海大小从地址栏给。后台那一头在页面里假造:
// GET /v1/subscribe/terminal 按 since 挂着,push() 才回;POST /v1/cli/focus 记下来。
const ITERM = 'com.googlecode.iterm2'

type Row = Record<string, unknown>
const row = (over: Row = {}): Row => {
  const now = Date.now()
  return {
    session_id: 's1', code: 's1', source: 'claude', displayName: 'Claude Code', status: 'running', stale: false, project: 'wechat-cc', cwd: '/w/wechat-cc',
    machine: 'laptop', origin_agent: null, last_summary: null, last_event_at: now - 60_000, last_prompt_at: now - 5 * 60_000, created_at: now - 3_600_000, pending: null, ...over,
  }
}
const asking = (id: string, project: string, command: string, agoMs: number, over: Row = {}): Row => row({
  session_id: id, project, status: 'waiting', last_event_at: Date.now() - agoMs, pending: { tool: 'Bash', summary: command, since: Date.now() - agoMs },
  can_focus: true, terminal_app: ITERM, ...over,
})

async function open(page: Page, shimUrl: string, sessions: Row[], query = 'notch=200&bar=32') {
  await page.route('**/__dev_reload.js', route => route.fulfill({ contentType: 'application/javascript', body: '' }))
  await page.setViewportSize({ width: 560, height: 420 })
  await page.addInitScript(initial => {
    const state = { cursor: 100, sessions: initial, hang: null as null | (() => void), focused: [] as string[] }
    ;(window as any).__islandFake = {
      state,
      push(next: unknown[]) { state.cursor++; state.sessions = next; const release = state.hang; state.hang = null; release?.() },
    }
    ;(window as any).__TAURI__ = { core: { invoke: async (command: string, args: { path: string; body?: string }) => {
      if (command !== 'daemon_request') throw new Error(`unexpected host command ${command}`)
      const url = new URL(args.path, 'http://daemon.invalid')
      if (url.pathname === '/v1/subscribe/terminal') {
        const since = url.searchParams.get('since')
        if (since !== null && Number(since) === state.cursor && Number(url.searchParams.get('wait_ms')) > 0) await new Promise<void>(resolve => { state.hang = resolve })
        return JSON.stringify({ cursor: state.cursor, sessions: state.sessions })
      }
      if (url.pathname === '/v1/cli/focus') { state.focused.push(JSON.parse(args.body ?? '{}').session_id); return JSON.stringify({ ok: true, method: 'select' }) }
      throw new Error(`unexpected daemon path ${args.path}`)
    } } }
  }, sessions)
  await page.goto(new URL(`island.html?lab&${query}`, shimUrl).href)
  // 真窗口是透明的,底下是桌面和菜单栏;预览里垫一层浅色,黑色那一块才看得出形状。
  await page.addStyleTag({ content: 'html { background: linear-gradient(#e9e4da 0 32px, #cfd8d2 32px) !important; }' })
}

const shot = async (page: Page, name: string) => {
  const out = process.env.WECHAT_CC_DESIGN_SHOTS
  // 展开时列表有一小段动画(往下落 3 像素);截图不带动画,不然同一个状态每次截出来差一点
  if (out) await page.screenshot({ path: join(out, `island-${name}.png`), animations: 'disabled' })
}

test('收起只说有几条在等你;移上去展开成三组;点一行跳回终端,那一问不再计数', async ({ page, shimUrl }) => {
  await open(page, shimUrl, [
    asking('a', 'wechat-cc', 'bun run verify', 2 * 60_000),
    asking('b', 'aimeter', 'git push origin main', 20_000, { source: 'codex', displayName: 'Codex' }),
    row({ session_id: 'c', project: 'tendhearth-site' }),
    row({ session_id: 'd', project: 'notes', source: 'codex', displayName: 'Codex', status: 'idle', last_event_at: Date.now() - 3 * 60_000, last_summary: '改好了,测试全绿' }),
  ])
  const island = page.locator('#island')
  await expect(island).toHaveAttribute('data-tone', 'waiting')
  await expect(page.locator('.island-count')).toHaveText('2')
  await expect(page.locator('#island-bar')).toHaveAttribute('aria-label', '2 条终端会话在等你')
  // 收起时页面里没有任何命令原文
  expect(await island.innerHTML()).not.toContain('bun run verify')
  expect(await page.evaluate(() => (window as any).__islandLab.size)).toEqual({ width: 200 + 2 * 68, height: 32 })
  await shot(page, 'collapsed')

  await island.hover()
  await expect(island).toHaveAttribute('data-expanded', 'true')
  await expect(page.locator('.island-group')).toHaveText(['在等你', '在做', '刚做完'])
  const rows = page.locator('.island-row')
  await expect(rows).toHaveCount(4)
  await expect(rows.nth(0)).toContainText('wechat-cc')
  await expect(rows.nth(0)).toContainText('bun run verify')
  await expect(rows.nth(0)).toContainText('2 分钟')
  await expect(rows.nth(3)).toContainText('改好了,测试全绿')
  await expect(page.locator('.island-footer-count')).toHaveText('2 条在等你,1 条在做')
  // 行高是定死的:算出来的高度装得下整张列表,不出滚动条
  expect(await page.locator('.island-list').evaluate(el => el.scrollHeight <= el.clientHeight)).toBe(true)
  // 鼠标底下那一行有底色(页面按宿主报的位置自己标的,不靠浏览器的 :hover),挪到别的行跟着换
  await page.locator('[data-session="b"]').hover()
  await expect(page.locator('[data-session="b"]')).toHaveAttribute('data-hover', 'true')
  await page.locator('[data-session="a"]').hover()
  await expect(page.locator('[data-session="a"]')).toHaveAttribute('data-hover', 'true')
  await expect(page.locator('[data-hover="true"]')).toHaveCount(1)
  await shot(page, 'expanded')

  await page.locator('[data-session="a"]').click()
  await expect(island).toHaveAttribute('data-expanded', 'false')
  expect(await page.evaluate(() => (window as any).__islandFake.state.focused)).toEqual(['a'])
  await expect(page.locator('.island-count')).toHaveText('1')
  // 列表收回去了,鼠标停在原地已经不在小岛上:不会自己再弹开,挪回来才展开
  await page.waitForTimeout(300)
  await expect(island).toHaveAttribute('data-expanded', 'false')
  await island.hover()
  await expect(island).toHaveAttribute('data-expanded', 'true')
  await expect(rows.nth(0)).toContainText('你去看过了')
  await shot(page, 'seen')
})

test('额度快用完的那一家:展开的列表里,那几行的来源图标上多一个小点;收起时没有', async ({ page, shimUrl }) => {
  // 预览里「哪几家快用完了」从地址栏给(真窗口里是宿主从这台电脑上读的)。
  await open(page, shimUrl, [
    asking('a', 'wechat-cc', 'bun run verify', 2 * 60_000),
    asking('b', 'aimeter', 'git push origin main', 20_000, { source: 'codex', displayName: 'Codex' }),
    row({ session_id: 'c', project: 'notes', source: 'codex', displayName: 'Codex' }),
    row({ session_id: 'd', project: 'far-away', source: 'codex', displayName: 'Codex', origin_agent: 'desk', machine: 'desk' }),
  ], 'notch=200&bar=32&quota=codex')
  const island = page.locator('#island')
  await expect(page.locator('.island-count')).toHaveText('2')
  await expect(page.locator('.island-row-quota')).toHaveCount(0)
  await island.hover()
  await expect(island).toHaveAttribute('data-expanded', 'true')
  // 这台电脑上的两条 Codex 会话有;Claude 那条没有;别的电脑转过来的那条 Codex 也没有(那边用的是那边的账号)
  await expect(page.locator('.island-row-quota')).toHaveCount(2)
  await expect(page.locator('[data-session="b"] .island-row-quota')).toHaveCount(1)
  await expect(page.locator('[data-session="c"] .island-row-quota')).toHaveCount(1)
  const box = (selector: string) => page.locator(selector).evaluate(el => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom } })
  // 小点压在图标上,不占位置:有点的行和没点的行,项目名从同一个位置开始;列表也没有因此多出滚动条
  const dot = await box('[data-session="b"] .island-row-quota'), avatar = await box('[data-session="b"] .th-agent')
  expect(dot.left < avatar.right && dot.right > avatar.left && dot.top < avatar.bottom && dot.bottom > avatar.top).toBe(true)
  expect((await box('[data-session="b"] .island-row-project')).left).toBe((await box('[data-session="a"] .island-row-project')).left)
  expect(await page.locator('.island-list').evaluate(el => el.scrollHeight <= el.clientHeight)).toBe(true)
  await shot(page, 'quota')
})

test('新来一问提示几秒;会话所在的终端在最前面待满五秒,数字熄掉;没有刘海的屏是个小胶囊', async ({ page, shimUrl }) => {
  const first = [row({ session_id: 'a' })]
  await open(page, shimUrl, first, 'notch=0&bar=24')
  const island = page.locator('#island')
  await expect(island).toHaveAttribute('data-tone', 'calm')
  expect(await page.evaluate(() => (window as any).__islandLab.size)).toEqual({ width: 60, height: 24 })
  await shot(page, 'capsule-calm')

  await page.evaluate(next => (window as any).__islandFake.push(next), [asking('a', 'wechat-cc', 'rm -rf ./dist', 0)])
  const cue = page.locator('#island-cue')
  await expect(cue).toBeVisible()
  await expect(cue).toHaveText('wechat-cc 在等你')
  expect(await island.innerHTML()).not.toContain('rm -rf')
  await expect(page.locator('.island-count')).toHaveText('1')
  await shot(page, 'capsule-cue')
  await expect(cue).toBeHidden({ timeout: 6_000 })

  await page.evaluate(app => (window as any).__islandLab.front(app), ITERM)
  await expect(island).toHaveAttribute('data-tone', 'calm', { timeout: 8_000 })
  await expect(page.locator('.island-count')).toHaveCount(0)
})
