/**
 * 聊天框里的模型菜单:写着真正在答的那个、能换、换不成说换不成;连不到家里就说连不到,不拿这台的模型顶上。
 * 截图:设 WECHAT_CC_DESIGN_SHOTS=<dir>。
 */
import { join } from 'node:path'
import { test, expect, clickRevealed } from './fixtures'
import { REPORTS } from './reports'

const SHOTS = process.env.WECHAT_CC_DESIGN_SHOTS

test('这台当手:菜单写的、换的都是家里那条对话;两种画面都在;失败和断线照实说;设置不冒充', async ({ page, shimUrl, shim }) => {
  await page.setViewportSize({ width: 1280, height: 820 })
  const local = { id: 'home', label: '笔记本', online: true, since: null, version: null }
  const connections = (homeConnection: string) => ({ daemonAlive: true, connections: { generatedAt: Date.now(), sources: [], recent: [], outputs: [], capabilities: [], computers: [local],
    homeConnection, brain: { provider: 'claude', name: 'Claude', model: null } } })
  await shim.invoke('demo.unseed')
  await shim.invoke('demo.seed', connections('connected'))
  await shim.invoke('mock.doctor', { report: { ...REPORTS.allGreen, hand: {}, checks: { ...REPORTS.allGreen.checks, accounts: { ok: false, count: 0, items: [] } } } })
  let pin: { provider: string; model: string | null } = { provider: 'openai', model: null }
  let fail = ''
  const saved: unknown[] = []
  await page.route('**/v1/matter/owner-chat/model', route => {
    if (fail) return route.fulfill({ status: 503, json: { error: fail } })
    if (route.request().method() === 'POST') { pin = route.request().postDataJSON(); saved.push(pin) }
    return route.fulfill({ json: { ok: true, mode: 'solo', ...pin, globalModel: pin.provider === 'openai' ? 'Qwen3.8' : 'gpt-6.3-astra',
      providers: [{ id: 'openai', name: '自定义 AI 服务' }, { id: 'codex', name: 'Codex' }] } })
  })
  await page.route('**/v1/workbench/models?*', route => {
    // codex 那边列不出来(家里版本旧 / 命令行没起来)
    const provider = new URL(route.request().url()).searchParams.get('providerId')
    return provider === 'codex'
      ? route.fulfill({ status: 503, json: { error: 'model_catalog_unavailable' } })
      : route.fulfill({ json: { catalog: { source: 'native', defaultModel: 'Qwen3.8', models: ['DeepSeek-V4', 'KIMI', 'Qwen3.8'].map(id => ({ id, displayName: id, reasoningEfforts: [], ...(id === 'KIMI' ? { description: '别名 k' } : {}) })) } } })
  })
  const claude = { id: 'claude', name: 'Claude', model: 'claude-opus-5-5' }
  await page.route('**/v1/assignments?here=1', route => route.fulfill({ json: { ok: true, base: { now: claude, options: [claude], models: [{ ...claude, own: null, canClear: true }] },
    rows: [{ id: 'chat', auto: true, now: claude, ownModel: null, why: 'default', automatic: claude, options: [claude] }] } }))
  await page.route('**/v1/model?*', route => route.fulfill({ json: { provider: 'claude', model: null, catalog: { source: 'native', models: [{ id: 'claude-sonnet-5-6', displayName: 'Sonnet 5.6', reasoningEfforts: [] }] } } }))
  try {
    await page.goto(shimUrl)
    await expect(page.locator('html')).toHaveAttribute('data-mode', 'dashboard')
    await page.locator('#topbar-cc').click()
    const trigger = page.locator('#converse-model'), panel = page.getByRole('dialog', { name: '这条对话用哪个模型' })
    await expect(trigger).toHaveText(/自定义 AI 服务 · Qwen3\.8/)

    // 现在用的打着勾,默认写着是谁
    await trigger.click()
    await expect(panel.getByRole('radio', { name: /跟随默认/ })).toHaveAttribute('aria-checked', 'true')
    await expect(panel.getByRole('radio', { name: /跟随默认/ })).toContainText('Qwen3.8')
    await expect(panel.getByRole('radio')).toHaveCount(4)
    await expect(panel).toBeInViewport({ ratio: 1 })
    if (SHOTS) await page.screenshot({ path: join(SHOTS, 'chat-model-menu.png') })
    await panel.getByRole('radio', { name: /KIMI/ }).click()
    await expect(panel).toBeHidden()
    await expect(trigger).toHaveText(/自定义 AI 服务 · KIMI/)
    await expect(trigger).toBeFocused()

    // 列不出模型的服务:照样能手写
    await page.locator('#converse-view-switch').click()
    await trigger.click()
    await panel.getByRole('button', { name: 'Codex' }).click()
    await expect(panel.getByRole('status')).toContainText('可以直接写模型 ID')
    if (SHOTS) await page.screenshot({ path: join(SHOTS, 'chat-model-menu-typed.png') })
    await panel.getByLabel('模型 ID').fill('gpt-6-sol')
    await page.keyboard.press('Enter')
    await expect(trigger).toHaveText(/Codex · gpt-6-sol/)
    expect(saved).toEqual([{ provider: 'openai', model: 'KIMI' }, { provider: 'codex', model: 'gpt-6-sol' }])

    // 没换成:原来的还在,写明没换成
    await trigger.click()
    await page.route('**/v1/matter/owner-chat/model', route => route.request().method() === 'POST'
      ? route.fulfill({ status: 503, json: { error: 'unavailable' } }) : route.fallback())
    await panel.getByRole('radio', { name: /跟随默认/ }).click()
    await expect(panel.getByRole('status')).toHaveText('没换成，稍后再试。')
    await expect(trigger).toHaveText(/Codex · gpt-6-sol/)
    await page.keyboard.press('Escape')
    await expect(panel).toBeHidden()

    // 设置里写清那几行管的是什么
    await page.locator('.topbar-more summary').click()
    await clickRevealed(page, '#settings-open')
    await expect(page.locator('#settings-ai-label')).toHaveText('这台接活用的 AI')
    await page.locator('#settings-ai > summary').click()
    await expect(page.locator('#settings-ai-here')).toContainText('和 CC 聊天由家里那台来答')
    // 问的是这台自己(here=1),只有默认的那家和各家用的模型,没有家里那几件活
    const here = page.locator('#assignments-here')
    await expect(here.getByTestId('assignment-default')).toContainText('Claude · claude-opus-5-5')
    await expect(here.getByTestId('assignment-chat')).toHaveCount(0)
    await here.getByTestId('assignment-default-open').click()
    await expect(here.getByTestId('assignment-default')).toContainText('家里派到这台、没点名的活交给它')
    // 模型列表也问这台:聊天那条列表要有主人的对话才答,当手的这台没有
    await here.getByTestId('assignment-models-open').click()
    await here.getByTestId('assignment-service-claude-open').click()
    await expect(here.getByTestId('assignment-service-claude-claude-sonnet-5-6')).toBeVisible()
    if (SHOTS) await page.screenshot({ path: join(SHOTS, 'chat-model-hand-settings.png') })
    await page.locator('#settings-close').click()

    // 断了:不留着刚才的,也不拿这台的 Claude 顶上
    fail = 'home_disconnected'
    await page.evaluate(() => document.dispatchEvent(new Event('desk-cc-availability')))
    await expect(trigger).toHaveText('没连上家里⌄')
    if (SHOTS) await page.screenshot({ path: join(SHOTS, 'chat-model-menu-offline.png') })
  } finally { await shim.invoke('mock.doctor') }
})
