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
        // 诊断(#1153 三次 CI 红在卡片不出现):把页面报错、控制台和 __invoke 命令打进 CI 日志,定位后删掉。
        page.on('pageerror', e => console.log('[phone-join diag] pageerror', e.message))
        page.on('console', m => console.log('[phone-join diag] console', m.type(), m.text().slice(0, 300)))
        page.on('request', r => { if (r.url().endsWith('/__invoke')) console.log('[phone-join diag] invoke', r.postData()?.slice(0, 200)) })
        await page.goto(new URL('/companion-window.html', shimUrl).href)
        await page.waitForTimeout(3000)
        console.log('[phone-join diag] host', await page.locator('#pet-phone-join').evaluate(el => el.outerHTML.slice(0, 600)).catch(e => String(e)))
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
