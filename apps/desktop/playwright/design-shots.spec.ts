// 设计验收出图(spec 2026-10-01 §7)。只有设了 WECHAT_CC_DESIGN_SHOTS 才跑,CI 跳过。
import {placeItem, placeRow, placeSession, routePlaces, routeRoster, rosterItem} from './roster-fixture'
import { join } from 'node:path'
import { test, expect, clickNav, clickRevealed } from './fixtures'
import { REPORTS } from './reports'

const OUT = process.env.WECHAT_CC_DESIGN_SHOTS
// 面板 / 抽屉有滑入动画,等它停稳再拍,别拍到半路。
const settle = (page: any) => page.waitForTimeout(700)
test.skip(!OUT, 'set WECHAT_CC_DESIGN_SHOTS=<dir> to capture design screenshots')

for (const scene of ['home', 'hand', 'hand-issue', 'hand-disconnected'] as const) {
  test(`连接面板 · ${scene}`, async ({ page, shimUrl, shim }) => {
    const hand = scene !== 'home'
    const issue = scene === 'hand-issue'
    const disconnected = scene === 'hand-disconnected'
    const local = { id: 'home', label: hand ? '笔记本' : '台式机', online: true, since: null, version: null }
    await page.setViewportSize({ width: 1200, height: 800 })
    await shim.invoke('demo.seed', { daemonAlive: true, connections: {
      generatedAt: Date.now(), sources: [], recent: [], outputs: [],
      computers: hand ? [local] : [local, { ...local, id: 'hand:1', label: '笔记本' }],
      ...(hand && !issue ? { homeConnection: disconnected ? 'disconnected' : 'connected' } : {}),
      brain: { provider: 'claude', name: 'Claude', model: null },
      capabilities: issue ? [{ id: 'terminal', name: '终端会话', state: 'needs_you', code: 'terminal.confirm', reason: '需要重新确认一次。' }] : [],
    } })
    const report = REPORTS.allGreen
    await shim.invoke('mock.doctor', { report: hand ? {
      ...report, hand: {}, checks: { ...report.checks, accounts: { ok: false, count: 0, items: [] } },
    } : report })
    try {
      await routeRoster(page, [])
      await routePlaces(page, issue ? [] : [placeItem('整理照片')])
      await page.goto(shimUrl)
      await expect(page.locator('html')).toHaveAttribute('data-mode', 'dashboard')
      const status = page.locator('#desk-cc-situation')
      await expect(status).toBeVisible()
      await expect(status).toHaveText(issue ? '有 1 个连接问题。' : '一件在做。')
      const banner = page.locator('#hand-banner')
      await expect(banner).toBeVisible({ visible: hand })
      if (hand) {
        const text = issue ? '家里的电脑' : disconnected ? '现在连不上家里的电脑' : '连着家里的电脑'
        await expect(banner.locator('svg')).toHaveCount(2)
        await expect(banner.locator('.hand-home')).toHaveText(text)
        await expect(banner).toHaveAttribute('aria-label', `这台是 CC 的手，${text}`)
      }
      if (scene === 'hand') {
        await settle(page)
        await page.screenshot({ path: join(OUT!, 'desktop-hand.png') })
      }
      await page.locator('#desk-cc-status').click()
      const panel = page.locator('#now-connections')
      await expect(panel.locator('.nc-title')).toHaveText(hand ? '这台是 CC 的手' : 'CC 在家')
      if (issue) await expect(panel.locator('.nc-status')).toBeHidden()
      else await expect(panel.locator('.nc-status')).toHaveText(await status.innerText())
      await expect(panel.locator('.nc-computer')).toHaveText(hand
        ? ['这台笔记本', issue ? '家里的电脑' : disconnected ? '家里的电脑连不上' : '家里的电脑连着']
        : ['家里的电脑台式机在线', '手笔记本在线'])
      await expect(panel.locator('.nc-computer .dot.ok')).toHaveCount(!hand ? 2 : scene === 'hand' ? 1 : 0)
      await expect(panel.locator('.nc-computer .dot.bad')).toHaveCount(disconnected ? 1 : 0)
      await expect(panel.locator('.nc-brain')).toBeVisible()
      if (issue) await expect(panel.locator('.nc-needs-you > summary')).toHaveText('1 个连接问题')
      else await expect(panel.locator('.nc-needs-you')).toHaveCount(0)
      await settle(page)
      await page.screenshot({ path: join(OUT!, `desktop-connections-${scene}.png`) })
    } finally {
      await shim.invoke('mock.doctor')
    }
  })
}

async function boot(page: any, shimUrl: string) {
  await page.goto(shimUrl)
  await page.waitForFunction(() => document.documentElement.dataset.mode && document.documentElement.dataset.mode !== 'loading', { timeout: 15_000 })
  await page.evaluate(() => { document.documentElement.dataset.mode = 'dashboard' })
}
async function mockNow(page: any) {
  await routeRoster(page,[rosterItem('t1','让作品集在手机上更好看'),rosterItem('t2','整理下周出差安排')])
  await page.route('**/v1/matter/owner-chat', (r: any) => r.fulfill({ json: { events: [
    { kind: 'user', text: '帮我看看下周出差', createdAt: Date.now() - 3_600_000 },
    { kind: 'text', text: '行程的几个备选方案整理好了，你看看？', createdAt: Date.now() - 1_800_000 } ] } }))
  await page.route('**/v1/workbench/attention**', (r: any) => r.fulfill({ json: { tasks: [
    { id: 't1', title: '让作品集在手机上更好看', providerId: 'claude', pendingPermissionCount: 1, pendingQuestionCount: 0, attentionKey: '["p1"]', first: { kind: 'permission', text: 'Bash: npm install sharp' } },
    { id: 't2', title: '整理下周出差安排', providerId: 'claude', pendingPermissionCount: 0, pendingQuestionCount: 1, attentionKey: '["q1"]', first: { kind: 'question', text: '可以安装图片处理组件吗?' } } ] } }))
}

for (const [label, size] of [['wide', { width: 1440, height: 900 }], ['narrow', { width: 900, height: 1100 }]] as const) {
  test(`design shots · ${label}`, async ({ page, shimUrl, shim }) => {
    await page.setViewportSize(size)
    await shim.invoke('demo.seed', { chat_id: 'test_chat', daemonAlive: true, connections: {
      generatedAt: Date.now(), capabilities: [], sources: [], computers: [], recent: [], outputs: [],
      brain: { provider: 'agy', name: 'Gemini', model: 'gemini-4-hydrogen-medium' },
    } })
    await mockNow(page)
    await boot(page, shimUrl)
    await expect(page.locator('#topbar-cc')).toHaveAttribute('data-cc', 'here', { timeout: 25_000 })
    await expect(page.locator('#topbar-cc')).toBeVisible({ timeout: 10_000 })
    await settle(page)
    await page.screenshot({ path: join(OUT!, `d01-now-here-${label}.png`) })
    await page.locator('#topbar-cc').click()
    await settle(page)
    await page.screenshot({ path: join(OUT!, `d02-now-chat-${label}.png`) })
    // 搜索放在最后拍，编号沿用原顺序。
    const panes = ['workbench', 'recollections', 'memory', 'todos', 'a2a-agents', 'sessions'] as const
    for (const pane of [...panes.slice(1), panes[0]]) {
      await clickNav(page, pane)
      await settle(page)
    await page.screenshot({ path: join(OUT!, `d${String(panes.indexOf(pane) + 3).padStart(2, '0')}-${pane}-${label}.png`) })
    }
    await clickNav(page, 'overview')
    await page.route('**/v1/model?*', route => {
      const query = new URL(route.request().url()).searchParams
      if (query.get('scope') === 'owner') return route.fulfill({ json: {
        provider: 'agy', scope: 'conversation', chatId: 'test_chat', model: null, providerModel: 'gemini-4-hydrogen-medium',
      } })
      const providers = ['codex', 'agy', 'claude']
      if (query.get('provider') === 'agy') return route.fulfill({ json: {
        provider: 'agy', providers, model: 'gemini-4-hydrogen-medium', canClear: false,
        ...(query.has('status') ? {} : { catalog: { source: 'native', models: [
          { id: 'gemini-4-hydrogen-medium', displayName: 'Gemini 4 Hydrogen (Medium)', reasoningEfforts: [] },
        ] } }),
      } })
      return route.fulfill({ json: { provider: query.get('provider') ?? 'claude', providers, model: null, cliLabel: query.get('provider') === 'codex' ? 'Codex' : 'Claude Code' } })
    })
    await page.locator('.topbar-more summary').click()
    await clickRevealed(page, '#settings-open')
    await expect(page.locator('#settings-drawer')).toHaveClass(/is-open/)
    await expect(page.locator('#settings-model')).toContainText('默认')
    const defaults = page.locator('#provider-model-settings')
    await expect(defaults).not.toHaveAttribute('open', '')
    await page.locator('#settings-ai > summary').click()
    await settle(page)
    await page.screenshot({ path: join(OUT!, `d09-settings-${label}.png`) })
    await defaults.getByText('各服务的默认模型').click()
    const model = defaults.locator('button[aria-controls="provider-model-agy-menu"]')
    await expect(model).toHaveText(/Gemini 4 Hydrogen · Medium/)
    await model.scrollIntoViewIfNeeded()
    await model.click()
    await expect(defaults.getByRole('menuitemradio', { name: 'Gemini 4 Hydrogen · Medium' })).toBeFocused()
    await page.keyboard.press('Escape')
    await settle(page)
    await page.screenshot({ path: join(OUT!, `d09-models-${label}.png`) })
    await page.locator('#settings-close').click()
    await page.locator('#dash-global-rail .cc-home-details > summary').click()
    await page.locator('#now-connections').getByRole('button', { name: '换模型' }).click()
    const follow = page.locator('#owner-model-menu').getByRole('menuitemradio', { name: /跟随大脑的默认模型/ })
    await expect(follow).toBeFocused()
    await expect(follow).toContainText('Hydrogen · Medium')
    await page.keyboard.press('Escape')
    await expect(page.locator('#settings-owner-model')).toBeFocused()
  })
}
test('design shots · away', async ({ page, shimUrl, shim }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await shim.invoke('demo.seed', { chat_id: 'test_chat', presenceDown: true })
  await mockNow(page)
  await boot(page, shimUrl)
  await expect(page.locator('#topbar-cc')).toHaveAttribute('data-cc', 'away', { timeout: 25_000 })
  await settle(page)
    await page.screenshot({ path: join(OUT!, 'd10-now-away-wide.png') })
})


test('项目小结和历史会话各有出处', async ({ page, shimUrl, shim }) => {
  await page.setViewportSize({ width: 1096, height: 854 })
  await shim.invoke('demo.seed', { daemonAlive: true })
  const now = Date.now()
  const day = 86_400_000
  const sessions = [
    { ...placeSession('build-40', 'replied', now - day), agent: 'codex', matterId: 'dead0040', title: '提交外测审核' },
    { ...placeSession('build-37', 'replied', now - 8 * day), agent: 'claude', title: '看一下上架审核进展' },
    ...['整理测试反馈', '检查构建设置', '处理旧版截图'].map((title, i) =>
      ({ ...placeSession('archive-' + i, 'done', now - (i + 2) * day), agent: 'claude', title })),
  ]
  await routeRoster(page, [])
  await routePlaces(page, [placeItem('melu', {
    updatedAt: now - day, moving: false, status: 'replied', sessions,
    sessionIds: sessions.map(row => row.sessionId), matterIds: ['dead0040'],
    recap: { text: 'build 40 已经提交，正在等 Apple 的外测审核。', source: 'cc',
      at: now - day, awayFrom: now - 2 * day, sessionId: 'build-40' },
  })])
  await page.route('**/v1/matter?id=dead0040', route => route.fulfill({ json: {
    matter: { id: 'dead0040', kind: 'terminal', title: '外测审核' },
    bindings: ['review-notes', 'build-40'].map(surfaceKey => ({ surface: 'cli', surfaceKey })),
    items: [], turns: [],
  } }))
  await page.route('**/v1/cli/sessions**', route => route.fulfill({ json: { ok: true,
    sessions: sessions.filter(row => !row.endedAt).map(row => ({
      session_id: row.sessionId, source: row.agent, status: 'idle', stale: false, live_window: true,
      pending: null, last_event_at: row.updatedAt,
    })),
  } }))
  await page.route('**/v1/cli/activity**', route => {
    const old = new URL(route.request().url()).searchParams.get('session_id') === 'build-37'
    const at = now - (old ? 8 : 1) * day
    const items = old ? [
      { id: 'one', kind: 'step', notice: 'claude_compaction', text: 'Claude 恢复了上下文', full: '<system-reminder>已保存的上下文记录</system-reminder>', at },
      { id: 'two', kind: 'you', text: '看一下上架审核进展', at },
      { id: 'three', kind: 'said', text: 'build 37 仍在等审核。这次提交选择了审核通过后自动发布。', at },
    ] : [{ id: 'one', kind: 'said', text: 'build 40 的外测版本已经提交。', at }]
    return route.fulfill({ json: { ok: true, items, earlier: null } })
  })
  await page.goto(shimUrl)
  const row = placeRow(page, 'melu')
  await row.locator('.place-row').click()
  const thread = page.locator('#thing-thread')
  await thread.getByRole('button', { name: /看一下上架审核进展/ }).click()
  const folded = thread.locator('.thing-terminal:visible details.thing-context')
  await expect(folded.locator('summary')).toHaveText('Claude 恢复了上下文')
  await expect(folded.locator('pre')).toBeHidden()
  await thread.locator('[data-thread-more]').click()
  await expect(thread.getByText('处理旧版截图', { exact: true })).toBeVisible()
  await page.screenshot({ path: join(OUT!, 'desktop-project-history.png') })
  await page.keyboard.press('Escape')
  await row.getByRole('button', { name: /查看这条小结所在的会话/ }).click()
  await expect(thread.locator('.thing-terminal:visible')).toContainText('build 40 的外测版本已经提交。')
})
