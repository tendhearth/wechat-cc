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
        await page.route('**/v1/account/phone-joins', route => route.fulfill({ json: { items: pending ? [item] : [] } }))
        await page.route('**/v1/account/phone-joins/resolve', route => {
          decisions.push(route.request().postDataJSON())
          pending = false
          return route.fulfill({ json: { state: 'approved' } })
        })
        await page.route('**/__invoke', route => route.request().postDataJSON()?.command === 'notify_user'
          ? route.fulfill({ json: { result: null } }) : route.fallback())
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
