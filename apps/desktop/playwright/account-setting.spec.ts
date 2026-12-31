import { join } from 'node:path'
import type { Locator, Page } from '@playwright/test'
import type { AccountAction, AccountStatus } from '@wechat-cc/protocol/desktop-api'
import { clickRevealed, expect, test } from './fixtures'
import { REPORTS } from './reports'

const code = 'ABCD-EFGH'
// The daemon has already rebuilt this URL from its account origin and the short code.
const activationUrl = 'https://account.example.test/activate?code=ABCD-EFGH'
const signedOut = { state: 'signed_out' } as const
const pending = {
  state: 'pending', attemptId: 'offline-attempt-42', userCode: code,
  verificationUri: activationUrl, expiresAt: 1_800_000_000_000,
} as const
const email = 'owner@example.test'
const joined = { state: 'signed_in', joined: true, email } as const

const actions: Record<string, AccountAction> = {
  '/v1/account/login': { ok: true, status: pending },
  '/v1/account/login/cancel': { ok: true, status: signedOut },
  '/v1/account/join': { ok: true, status: joined },
  '/v1/account/logout': { ok: false, status: signedOut, error: 'account_logout_unconfirmed' },
}

async function stubAccount(page: Page, shimUrl: string, initial: AccountStatus) {
  let status = initial
  const posts: Array<{ method: string; path: string }> = []
  const nativeCalls: unknown[] = []
  const origin = new URL(shimUrl).origin
  await page.context().route('**/*', route =>
    new URL(route.request().url()).origin === origin ? route.fallback() : route.abort('blockedbyclient'))
  await page.route('**/__dev_reload.js', route =>
    route.fulfill({ contentType: 'application/javascript', body: '' }))
  await page.route(url => url.origin === origin && url.pathname.startsWith('/v1/account'), route => {
    const method = route.request().method()
    const { pathname, search } = new URL(route.request().url())
    if (method === 'GET' && pathname === '/v1/account' && !search) return route.fulfill({ json: status })
    if (method === 'POST') posts.push({ method, path: pathname + search })
    const response = actions[pathname]
    if (method !== 'POST' || !response) return route.fulfill({ status: 404 })
    status = response.status
    return route.fulfill({ json: response })
  })
  await page.route('**/__invoke', route => {
    const call = route.request().postDataJSON()
    if (call.command !== 'open_url') return route.fallback()
    nativeCalls.push(call)
    return route.fulfill({ json: { result: null } })
  })
  // Keep writes in this page so parallel CI jobs and the host clipboard are isolated.
  await page.addInitScript(() => {
    let copied = ''
    Object.defineProperty(navigator, 'clipboard', {
      value: {
        writeText: async (text: string) => { copied = text },
        readText: async () => copied,
      },
    })
  })
  return { posts, nativeCalls, setStatus: (next: AccountStatus) => { status = next } }
}

async function openSettings(page: Page, shimUrl: string) {
  await page.goto(shimUrl)
  await expect(page.locator('main.dashboard')).toBeVisible()
  if (await page.locator('#dash-global-rail').isHidden()) await page.locator('#desk-rail-toggle').click()
  await clickRevealed(page, '#settings-open')
  await expect(page.locator('#settings-drawer')).toHaveClass(/is-open/)
  await page.locator('#settings-tab-acct').click()
}

async function openAccount(page: Page, shimUrl: string, status: AccountStatus) {
  const stub = await stubAccount(page, shimUrl, status)
  await openSettings(page, shimUrl)
  const account = page.locator('#account-setting')
  await expect(account).toHaveAttribute('lang', 'zh')
  await expect(account.getByRole('heading', { name: '账号', exact: true })).toBeVisible()
  return { account, ...stub }
}

const button = (account: Locator, name: string) => account.getByRole('button', { name, exact: true })

async function expectButtons(account: Locator, ...names: string[]) {
  await expect(account.getByRole('button')).toHaveText(names)
  for (const name of names) await expect(button(account, name)).toBeVisible()
}

async function capture(account: Locator, state: string, lang: 'zh' | 'en', width: string) {
  await account.evaluate(el => el.scrollIntoView({ block: 'center', behavior: 'instant' }))
  await expect(account).toBeInViewport({ ratio: 1 })
  const fits = await account.evaluate(el => el.scrollWidth <= el.clientWidth + 1)
  expect(fits).toBe(true)
  // 「账号」和下面「会员」的图标同一条左边线。
  const left = (at: Locator) => at.evaluate(el => Math.round(el.getBoundingClientRect().left))
  expect(await left(account.locator('h3 .settings-ic'))).toBe(await left(account.page().locator('#settings-license .settings-ic').first()))
  const out = process.env.WECHAT_CC_DESIGN_SHOTS
  if (out) await account.page().screenshot({
    animations: 'disabled',
    path: join(out, `desktop-account-${state}-${lang}-${width}.png`),
  })
}

test.use({ locale: 'zh-CN', serviceWorkers: 'block' })
test.beforeEach(async ({ shim }) => {
  await shim.invoke('demo.unseed')
  await shim.invoke('demo.seed', { chat_id: 'account-setting-offline' })
  await shim.invoke('mock.doctor', { report: REPORTS.allGreen })
})

test('账号关闭时设置没有账号小节、标题或占位', async ({ page, shimUrl }) => {
  await stubAccount(page, shimUrl, { state: 'disabled' })
  const status = page.waitForResponse(response => new URL(response.url()).pathname === '/v1/account'
    && response.request().method() === 'GET')
  await openSettings(page, shimUrl)
  expect(await (await status).json()).toEqual({ state: 'disabled' })
  const account = page.locator('#account-setting')
  await expect(account).toBeHidden()
  await expect(account.locator('h3, button')).toHaveCount(0)
  expect(await account.boundingBox()).toBeNull()
})

for (const width of ['default', '390'] as const) {
  test.describe(width, () => {
    if (width === '390') test.use({ viewport: { width: 390, height: 844 } })

    test('登录后可打开确认页、选中和复制短码，再取消指定尝试', async ({ page, shimUrl }) => {
      const { account, posts, nativeCalls } = await openAccount(page, shimUrl, signedOut)
      await expect(account).toContainText('登录 Tendhearth 账号，把这台电脑加入账号。')
      await expectButtons(account, '登录')
      await capture(account, 'signed-out', 'zh', width)

      await button(account, '登录').click()
      const shortCode = account.locator('code')
      await expect(shortCode).toHaveText(code)
      await expect(account).toContainText('在浏览器里登录后，手动输入这个码确认。')
      await expectButtons(account, '在浏览器打开', '复制短码', '取消')
      const openCall = { command: 'open_url', args: { url: activationUrl } }
      await expect.poll(() => nativeCalls).toEqual([openCall])
      await capture(account, 'pending', 'zh', width)

      await button(account, '在浏览器打开').click()
      await expect.poll(() => nativeCalls).toEqual([openCall, openCall])

      await shortCode.scrollIntoViewIfNeeded()
      const rect = await shortCode.boundingBox()
      expect(rect).not.toBeNull()
      const { x, y, width: codeWidth, height } = rect!
      await page.mouse.move(x + 1, y + height / 2)
      await page.mouse.down()
      await page.mouse.move(x + codeWidth - 1, y + height / 2, { steps: 8 })
      await page.mouse.up()
      expect(await page.evaluate(() => window.getSelection()?.toString())).toBe(code)
      await button(account, '复制短码').click()
      await expect(account.getByRole('status')).toHaveText('已复制')
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(code)

      await button(account, '取消').click()
      await expectButtons(account, '登录')
      await expect(shortCode).toHaveCount(0)
      expect(posts).toEqual([
        { method: 'POST', path: '/v1/account/login' },
        { method: 'POST', path: '/v1/account/login/cancel?attempt=offline-attempt-42' },
      ])
    })

    test('轮询从待确认进入正在加入，再显示已加入和邮箱', async ({ page, shimUrl }) => {
      await page.clock.install()
      const { account, setStatus, posts } = await openAccount(page, shimUrl, pending)
      await expect(account.locator('code')).toHaveText(code)

      setStatus({ state: 'signed_in', joined: false, joining: true, email })
      await page.clock.runFor(1000)
      await expect(account).toContainText('正在加入…')
      await expectButtons(account, '退出')
      await expect(account.locator('code')).toHaveCount(0)
      await capture(account, 'joining', 'zh', width)

      setStatus(joined)
      await page.clock.runFor(1000)
      await expect(account).toContainText('这台电脑已加入')
      await expect(account.getByText(email, { exact: true })).toBeVisible()
      await expectButtons(account, '退出')
      await capture(account, 'joined', 'zh', width)
      expect(posts).toEqual([])
    })

    test('加入失败保留账号，重试可加入', async ({ page, shimUrl }) => {
      const { account, posts } = await openAccount(page, shimUrl, {
        ...joined, joined: false, error: 'account_join_failed',
      })
      await expect(account.getByText(email, { exact: true })).toBeVisible()
      await expect(account).toContainText('这台电脑还没加入')
      await expectButtons(account, '重试', '退出')
      await capture(account, 'join-failed', 'zh', width)

      await button(account, '重试').click()
      await expect(account).toContainText('这台电脑已加入')
      await expectButtons(account, '退出')
      expect(posts).toEqual([{ method: 'POST', path: '/v1/account/join' }])
    })

    test('会话失效时提示重新登录', async ({ page, shimUrl }) => {
      const { account, posts } = await openAccount(page, shimUrl, { state: 'reauth_required' })
      await expect(account).toContainText('请重新登录 Tendhearth 账号。')
      await expectButtons(account, '登录')
      await capture(account, 'reauth-required', 'zh', width)

      await button(account, '登录').click()
      await expect(account.locator('code')).toHaveText(code)
      expect(posts).toEqual([{ method: 'POST', path: '/v1/account/login' }])
    })

    test('退出后清除邮箱，并提示服务器未确认', async ({ page, shimUrl }) => {
      const escapedEmail = '<b>owner</b>@example.test'
      const { account, posts } = await openAccount(page, shimUrl, { ...joined, email: escapedEmail })
      await expect(account.getByText(escapedEmail, { exact: true })).toBeVisible()
      await expect(account.locator('b')).toHaveCount(0)

      await button(account, '退出').click()
      await expect(account).toContainText('本机已退出，服务端没确认。')
      await expect(account.getByText(escapedEmail, { exact: true })).toHaveCount(0)
      await expectButtons(account, '登录')
      await capture(account, 'logout-unconfirmed', 'zh', width)
      expect(posts).toEqual([{ method: 'POST', path: '/v1/account/logout' }])
    })

    test('已加入时可以补读邮箱', async ({ page, shimUrl }) => {
      const { account, posts } = await openAccount(page, shimUrl, { state: 'signed_in', joined: true })
      await expect(account.getByText('已登录', { exact: true })).toBeVisible()
      await expect(account).toContainText('这台电脑已加入')
      await expectButtons(account, '重试读取邮箱', '退出')
      await capture(account, 'missing-email', 'zh', width)

      await button(account, '重试读取邮箱').click()
      await expect(account.getByText(email, { exact: true })).toBeVisible()
      await expectButtons(account, '退出')
      expect(posts).toEqual([{ method: 'POST', path: '/v1/account/join' }])
    })

    test.describe('英文系统语言', () => {
      test.use({ locale: 'en-US' })

      test('短码和确认操作沿用桌面中文', async ({ page, shimUrl }) => {
        const { account } = await openAccount(page, shimUrl, pending)
        await expect(account.locator('code')).toHaveText(code)
        await expect(account).toContainText('在浏览器里登录后，手动输入这个码确认。')
        await expectButtons(account, '在浏览器打开', '复制短码', '取消')
        await capture(account, 'pending', 'en', width)
      })

      test('加入状态沿用桌面中文并显示邮箱', async ({ page, shimUrl }) => {
        const { account } = await openAccount(page, shimUrl, joined)
        await expect(account.getByText(email, { exact: true })).toBeVisible()
        await expect(account).toContainText('这台电脑已加入')
        await expectButtons(account, '退出')
        await capture(account, 'joined', 'en', width)
      })
    })
  })
}
