import { join } from 'node:path'
import { expect, test } from './fixtures'
import { routePresenceTopic } from './presence-topic'

for (const lang of ['zh', 'en'] as const) {
  test.describe(lang, () => {
    test.use({ locale: lang === 'zh' ? 'zh-CN' : 'en-US', serviceWorkers: 'block' })
    for (const width of [200, 360]) {
      test(`new phone check code and decision fit at ${width}px`, async ({ page, shimUrl }) => {
        await page.setViewportSize({ width, height: width === 200 ? 250 : 380 })
        const origin = new URL(shimUrl).origin
        await page.context().route('**/*', route =>
          new URL(route.request().url()).origin === origin ? route.fallback() : route.abort('blockedbyclient'))
        // 陪伴窗不像 index.html 那样由 shim 注入 Tauri 桥;照 companion-status.spec 给一个把命令转发到 /__invoke 的桥,
        // 否则桌面走 mockInvoke,`daemon_request` 恒为 {},卡片永远拿不到待批准项(#1153 前三次 CI 就红在这)。
        await page.addInitScript(() => {
          ;(window as any).__TAURI__ = { core: { invoke: async (command: string, args: any) => {
            const response = await fetch('/__invoke', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ command, args }) })
            const value = await response.json()
            if (value.error) throw new Error(value.error)
            return value.result
          } } }
        })
        await routePresenceTopic(page, {
          presence: () => ({ presence: 'online', activity: { kind: 'idle' }, news: { unread: 0 } }),
          pet: () => ({ owner_last_contact_at: null, last_done_at: null, turn: { phase: 'idle', since: null }, pending_permissions: [] }),
        })
        const name = lang === 'zh' ? '小林的手机' : 'Lin’s phone'
        const now = Math.floor(Date.now() / 1000)
        const item = { requestId: 'offline-phone-join', phoneName: name, code: 'PAB2CD', expiresAt: now + 570, createdAt: now }
        let pending = true
        const decisions: unknown[] = []
        // 浏览器 shim 下桌面把授权接口包成 POST /__invoke {command:'daemon_request', args:{method,path,body?}},
        // 应答是 {result: JSON 字符串}(同 presence-topic.ts 里权限卡那一份)。直接打 /v1 的路由在 shim 下不会被走到。
        await page.route('**/__invoke', route => {
          const call = route.request().postDataJSON() as { command?: string; args?: { method?: string; path?: string; body?: string } } | null
          if (call?.command === 'notify_user') return route.fulfill({ json: { result: null } })
          if (call?.command === 'daemon_request' && call.args?.method === 'GET' && call.args.path === '/v1/account/phone-joins') {
            return route.fulfill({ json: { result: JSON.stringify({ items: pending ? [item] : [] }) } })
          }
          if (call?.command === 'daemon_request' && call.args?.method === 'POST' && call.args.path === '/v1/account/phone-joins/resolve') {
            decisions.push(JSON.parse(call.args.body ?? 'null'))
            pending = false
            return route.fulfill({ json: { result: JSON.stringify({ state: 'approved' }) } })
          }
          return route.fallback()
        })
        await page.goto(new URL('/companion-window.html', shimUrl).href)
        const card = page.getByRole('group', { name: lang === 'zh' ? '连接新手机' : 'Connect a new phone' })
        const allow = card.getByRole('button', { name: lang === 'zh' ? '允许' : 'Allow', exact: true })
        const deny = card.getByRole('button', { name: lang === 'zh' ? '拒绝' : 'Deny', exact: true })
        await expect(card.getByText(name, { exact: true })).toBeVisible()
        await expect(card.getByText('PAB2CD', { exact: true })).toBeVisible()
        await expect(card.getByText(/\d+:\d{2}/)).toBeVisible()
        await expect(allow).toBeInViewport({ ratio: 1 })
        await expect(deny).toBeInViewport({ ratio: 1 })
        const out = process.env.WECHAT_CC_DESIGN_SHOTS
        if (out) {
          await page.evaluate(() => document.fonts.ready)
          await page.screenshot({ animations: 'disabled', path: join(out, `desktop-phone-join-${lang}-${width}.png`) })
        }
        await allow.click()
        await expect.poll(() => decisions).toEqual([{ requestId: item.requestId, decision: 'allow' }])
        await expect(card).toBeHidden()
        await expect(page.locator('#pet-phone-join [role=status]')).toHaveText(lang === 'zh' ? '已允许连接。' : 'Connection allowed.')
      })
    }
  })
}
