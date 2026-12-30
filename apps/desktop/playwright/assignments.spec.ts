/**
 * 设置里的「谁来做」:真浏览器、真打包的手机画面,只有后台回包是假的。每件活写清是谁、为什么;点开就能换;换不成、连不上照实说。
 * 截图:设 WECHAT_CC_DESIGN_SHOTS=<dir>。
 */
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { Page } from '@playwright/test'
import { test, expect, clickRevealed } from './fixtures'

const codex = { id: 'codex', name: 'Codex', model: 'gpt-6.3-astra' }, api = { id: 'openai', name: '自定义 AI 服务', model: 'Qwen3.8' }
const agy = { id: 'agy', name: 'Gemini · 账号连接', model: 'gemini-4' }, off = { id: 'claude', name: 'Claude', reason: 'off' }
const first = () => [
  { id: 'chat', auto: false, now: api, ownModel: null, why: 'chosen', automatic: codex, options: [codex, api, agy] },
  { id: 'tasks', auto: true, now: codex, why: 'default', automatic: codex, options: [codex, api] },
  { id: 'scheduled', auto: true, now: codex, why: 'instead', missing: off, automatic: codex, options: [codex] },
  { id: 'opinion', auto: true, now: codex, why: 'first', automatic: codex, options: [codex] },
  { id: 'background', auto: false, now: agy, why: 'chosen', private: { ...api, model: 'DeepSeek-V4' }, automatic: { ...api, model: 'DeepSeek-V4' }, options: [{ ...api, model: 'DeepSeek-V4' }, agy, codex] },
] as Array<Record<string, any>>

const base = () => ({ now: codex, options: [codex, api, agy], models: [
  { ...codex, own: null, canClear: true }, { ...api, own: 'Qwen3.8', canClear: false }, { ...agy, own: null, canClear: false },
] }) as Record<string, any>

async function backend(page: Page, path = '**/v1/assignments') {
  const state = { rows: first(), base: base(), asked: [] as unknown[], fail: '' }
  await page.route(path, r => {
    if (state.fail) return r.fulfill({ status: 503, json: { error: state.fail } })
    if (r.request().method() === 'POST') {
      const body = r.request().postDataJSON() as { job: string; provider: string | null; model?: string }
      state.asked.push(body)
      if (body.job === 'default') state.base = { ...state.base, next: state.base.options.find((o: { id: string }) => o.id === body.provider) }
      if (body.job === 'model') state.base = { ...state.base, models: state.base.models.map((m: { id: string }) => m.id === body.provider ? { ...m, model: body.model ?? null, own: body.model ?? null } : m) }
      state.rows = state.rows.map(row => row.id !== body.job ? row : {
        ...row, auto: body.provider === null, why: body.provider === null ? 'default' : 'chosen', missing: undefined, ownModel: body.model ?? null,
        now: { ...(row.options.find((o: { id: string }) => o.id === body.provider) ?? codex), ...(body.model ? { model: body.model } : {}) },
      })
    }
    return r.fulfill({ json: { ok: true, rows: state.rows, base: state.base } })
  })
  await page.route('**/v1/workbench/models?*', r => r.fulfill({ json: { catalog: { source: 'native', models: ['DeepSeek-V4', 'KIMI', 'Qwen3.8'].map(id => ({ id, displayName: id, reasoningEfforts: [] })) } } }))
  return state
}
async function shot(page: Page, name: string) {
  const out = process.env.WECHAT_CC_DESIGN_SHOTS
  if (!out) return
  await mkdir(out, { recursive: true })
  await page.screenshot({ path: join(out, `assignments-${name}.png`) })
}

test('谁来做:每件活写清是谁和为什么,点开就能换', async ({ page, shim, shimUrl }) => {
  const errors: string[] = []
  page.on('pageerror', e => errors.push(String(e)))
  page.on('console', m => { if (m.type() === 'error' && /Content Security Policy|shared assignments failed/.test(m.text())) errors.push(m.text()) })
  const state = await backend(page)
  await page.setViewportSize({ width: 1280, height: 860 })
  await shim.invoke('demo.seed', { chat_id: 'test_chat' })
  await page.goto(shimUrl)
  await expect(page.locator('main.dashboard')).toBeVisible({ timeout: 10_000 })
  await clickRevealed(page, '#settings-open')
  await page.locator('#settings-assignments > summary').click()
  const job = (id: string) => page.getByTestId(`assignment-${id}`)
  await expect(job('chat')).toContainText('自定义 AI 服务 · Qwen3.8')
  await expect(job('scheduled')).toContainText('Claude 停用了，所以由 Codex 来做')
  await expect(job('background')).toContainText('私密的内容只交给 自定义 AI 服务 · DeepSeek-V4')
  await shot(page, 'list')

  await page.getByTestId('assignment-tasks-open').click()
  await expect(page.getByTestId('assignment-tasks-auto')).toHaveAttribute('aria-checked', 'true')
  await shot(page, 'open')
  await page.getByTestId('assignment-tasks-openai').click()
  await expect(page.getByTestId('assignment-tasks-openai')).toHaveAttribute('aria-checked', 'true')
  await expect(job('tasks')).toContainText('你选的')
  await page.getByTestId('assignment-tasks-auto').click()
  await expect(job('tasks')).toContainText('自动：默认的 AI')

  // 聊天还能挑模型
  await page.getByTestId('assignment-chat-open').click()
  await expect(page.getByTestId('assignment-model-default')).toHaveAttribute('aria-checked', 'true')
  await shot(page, 'chat')
  await page.getByTestId('assignment-model-KIMI').click()
  await expect(job('chat')).toContainText('自定义 AI 服务 · KIMI')
  await expect(page.getByTestId('assignment-model-KIMI')).toHaveAttribute('aria-checked', 'true')
  expect(state.asked).toEqual([{ job: 'tasks', provider: 'openai' }, { job: 'tasks', provider: null }, { job: 'chat', provider: 'openai', model: 'KIMI' }])

  // 换不成:说出来,勾还在原处
  state.fail = 'unavailable'
  await page.getByTestId('assignment-chat-agy').click()
  await expect(page.getByTestId('assignments-note')).toHaveText('没换成，再试一次。')
  await expect(page.getByTestId('assignment-chat-openai')).toHaveAttribute('aria-checked', 'true')
  expect(errors).toEqual([])
})

test('谁来做:家里的电脑没连上就说没连上,连上了能再读', async ({ page, shim, shimUrl }) => {
  const state = await backend(page)
  state.fail = 'home_disconnected'
  await shim.invoke('demo.seed', { chat_id: 'test_chat' })
  await page.goto(shimUrl)
  await expect(page.locator('main.dashboard')).toBeVisible({ timeout: 10_000 })
  await clickRevealed(page, '#settings-open')
  await page.locator('#settings-assignments > summary').click()
  await expect(page.getByTestId('assignments-state')).toContainText('家里的电脑没连上')
  state.fail = ''
  await page.getByTestId('assignments-retry').click()
  await expect(page.getByTestId('assignment-chat')).toBeVisible()
})

test('谁来做:默认的 AI 和各家用的模型也在这里;列不出模型的那家手写', async ({ page, shim, shimUrl }) => {
  const state = await backend(page)
  await page.setViewportSize({ width: 1280, height: 860 })
  await shim.invoke('demo.seed', { chat_id: 'test_chat' })
  await page.goto(shimUrl)
  await expect(page.locator('main.dashboard')).toBeVisible({ timeout: 10_000 })
  await clickRevealed(page, '#settings-open')
  await page.locator('#settings-assignments > summary').click()
  const fallback = page.getByTestId('assignment-default')
  await expect(fallback).toContainText('Codex · gpt-6.3-astra')
  await page.getByTestId('assignment-default-open').click()
  await page.getByTestId('assignment-default-openai').click()
  await expect(fallback).toContainText('自定义 AI 服务 · Qwen3.8')
  await expect(fallback).toContainText('CC 空下来会重启一下，在那之前还是 Codex')
  await shot(page, 'default')

  await page.getByTestId('assignment-models-open').click()
  await page.getByTestId('assignment-service-openai-open').click()
  await expect(page.getByTestId('assignment-service-openai-Qwen3.8')).toHaveAttribute('aria-checked', 'true')
  await expect(page.getByTestId('assignment-service-openai-default')).toHaveCount(0)
  await page.getByTestId('assignment-service-openai-KIMI').click()
  await expect(page.getByTestId('assignment-service-openai')).toContainText('KIMI')
  await shot(page, 'models')

  await page.route('**/v1/workbench/models?*', r => r.fulfill({ status: 503, json: { error: 'unavailable' } }))
  await page.getByTestId('assignment-service-agy-open').click()
  await page.getByTestId('assignment-service-agy-typed').fill('gemini-4-neon')
  await page.keyboard.press('Enter')
  await expect(page.getByTestId('assignment-service-agy')).toContainText('gemini-4-neon')
  expect(state.asked).toEqual([
    { job: 'default', provider: 'openai' }, { job: 'model', provider: 'openai', model: 'KIMI' }, { job: 'model', provider: 'agy', model: 'gemini-4-neon' },
  ])
})

test('连接面板里点「换」:带到设置,聊天那一行已经展开', async ({ page, shim, shimUrl }) => {
  await backend(page)
  await shim.invoke('demo.seed', { chat_id: 'test_chat', connections: {
    generatedAt: Date.now(), capabilities: [], sources: [], computers: [], recent: [], outputs: [], brain: { provider: 'codex', name: 'Codex', model: 'gpt-6.3' },
  } })
  await page.goto(shimUrl)
  await expect(page.locator('main.dashboard')).toBeVisible({ timeout: 10_000 })
  await page.locator('#dash-global-rail .cc-home-details > summary').click()
  await page.locator('#now-connections .nc-brain').getByRole('button', { name: '换模型' }).click()
  await expect(page.locator('#settings-drawer')).toHaveClass(/is-open/)
  await expect(page.getByTestId('assignment-chat-open')).toHaveAttribute('aria-expanded', 'true')
})
