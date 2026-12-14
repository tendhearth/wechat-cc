// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest'
import { mountModelSetting } from './model-setting.js'

afterEach(() => { document.body.replaceChildren(); vi.useRealTimers() })

function form(call: Parameters<typeof mountModelSetting>[0]['call'], owner = false, fixedProvider: string | undefined = undefined) {
  const host = document.createElement('div')
  host.innerHTML = `<span data-model-label></span>
    <button class="provider-switch" aria-expanded="false"><span class="provider-chip"></span></button>
    <div role="menu" hidden></div><p data-model-description></p><p role="status"></p>
    <button data-model-retry hidden>重试</button>${fixedProvider ? '<form data-model-manual hidden><input required><button>保存</button></form>' : ''}`
  document.body.append(host)
  const trigger = host.querySelector<HTMLButtonElement>('.provider-switch')!
  const menu = host.querySelector<HTMLElement>('[role="menu"]')!
  const description = host.querySelector('[data-model-description]')!
  const status = host.querySelector('[role="status"]')!
  const ui = mountModelSetting({ host, call, owner, fixedProvider })
  const options = () => [...menu.querySelectorAll('button')]
  function choose(value: string) {
    if (menu.hidden) trigger.click()
    options().find(option => option.dataset.model === value)!.click()
  }
  return { ...ui, host, trigger, menu, options, description, status, choose }
}

it('names the built-in model when the service has no explicit pin', async () => {
  const call = vi.fn().mockResolvedValue({
    provider: 'agy', model: null, canClear: false, defaultModel: 'gemini-4-hydrogen-medium',
    catalog: { models: [{ id: 'gemini-4-hydrogen-medium', displayName: 'Gemini 4 Hydrogen · Medium' }] },
  })
  const ui = form(call)
  await ui.refresh()
  expect(ui.trigger.textContent).toBe('Gemini 4 Hydrogen · Medium')
  expect(ui.options()[0]?.getAttribute('aria-checked')).toBe('true')
})

it('uses a keyboard dropdown with the CLI names, descriptions and a checked selection, and saves or clears the native value', async () => {
  const call = vi.fn().mockResolvedValueOnce({ provider: 'claude', model: null, cliLabel: 'Claude Code', catalog: { models: [
    { id: 'default', displayName: 'Default (Fixture)', description: 'CLI default description' },
    { id: 'native-1', displayName: 'Name from CLI', description: 'Description from CLI' },
  ] } }).mockResolvedValueOnce({ ok: true, provider: 'claude', model: 'native-1' })
    .mockResolvedValueOnce({ ok: true, provider: 'claude', model: null })
  const ui = form(call)
  await ui.refresh()
  expect(call).toHaveBeenCalledExactlyOnceWith('GET', '/v1/model?catalog=1')
  expect(ui.host.querySelector('select')).toBeNull()
  expect(ui.menu.hidden).toBe(true)
  ui.trigger.focus()
  ui.trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
  expect(ui.menu.hidden).toBe(false)
  expect(ui.trigger.getAttribute('aria-expanded')).toBe('true')
  expect(ui.options()[0]!.firstChild?.textContent).toBe('默认（跟随 Claude Code）')
  expect(ui.options()[0]!.getAttribute('aria-checked')).toBe('true')
  expect(document.activeElement).toBe(ui.options()[0])
  expect(ui.options()[1]!.firstChild?.textContent).toBe('Name from CLI')
  expect(ui.options()[1]!.querySelector('small')?.textContent).toBe('Description from CLI')
  expect(ui.description.textContent).toBe('CLI default description')
  ui.options()[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
  expect(document.activeElement).toBe(ui.options()[1])
  ui.options()[1]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  expect(ui.menu.hidden).toBe(true)
  expect(document.activeElement).toBe(ui.trigger)
  ui.choose('native-1')
  await expect.poll(() => ui.description.textContent).toBe('Description from CLI')
  expect(call).toHaveBeenLastCalledWith('POST', '/v1/model?settings=1', { provider: 'claude', model: 'native-1' })
  expect(ui.modelName('claude', 'native-1')).toBe('Name from CLI')
  expect(ui.options()[1]!.getAttribute('aria-checked')).toBe('true')
  ui.choose('')
  await expect.poll(() => ui.description.textContent).toBe('CLI default description')
  expect(call).toHaveBeenLastCalledWith('POST', '/v1/model?settings=1', { provider: 'claude', model: null })
})

it('keeps only default and current without a catalog and restores the prior selection on a failed save', async () => {
  const call = vi.fn().mockResolvedValueOnce({ provider: 'codex', model: 'current-2' }).mockRejectedValueOnce(new Error('offline'))
  const ui = form(call)
  await ui.refresh()
  expect(ui.options().map(option => option.dataset.model)).toEqual(['', 'current-2'])
  expect(ui.trigger.textContent).toBe('current-2')
  ui.choose('')
  await expect.poll(() => ui.status.textContent).toBe('没能保存模型')
  expect(ui.trigger.textContent).toBe('current-2')
  const retry = ui.host.querySelector<HTMLButtonElement>('[data-model-retry]')!
  expect(retry.hidden).toBe(false)
  call.mockResolvedValueOnce({ ok: true, provider: 'codex', model: null })
  retry.click()
  await expect.poll(() => ui.status.textContent).toBe('已保存')
  expect(retry.hidden).toBe(true)
})

it('labels the owner pin and reports a deferred continuation-clear failure, then allows retry', async () => {
  vi.useFakeTimers()
  const initial = { provider: 'codex', cliLabel: 'Codex', scope: 'conversation', chatId: 'owner', model: 'old-1', providerModel: 'global-2',
    catalog: { models: [{ id: 'new-3', displayName: 'New Codex' }] } }
  const call = vi.fn().mockResolvedValueOnce(initial)
    .mockResolvedValueOnce({ ok: true, provider: 'codex', model: 'new-3', pending: true })
    .mockResolvedValueOnce({ ...initial, catalog: undefined, change: { error: 'model_resume_clear_failed' } })
    .mockResolvedValueOnce({ ok: true, provider: 'codex', model: 'new-3' })
    .mockResolvedValueOnce({ ok: true, provider: 'codex', model: null })
  const ui = form(call, true)
  await ui.refresh('codex')
  expect(ui.description.textContent).toBe('这段对话固定用 old-1')
  expect(ui.options()[0]!.querySelector('small')?.textContent).toBe('当前默认是 global-2')
  ui.choose('new-3')
  await vi.advanceTimersByTimeAsync(0)
  expect(ui.status.textContent).toBe('这一轮说完后换成 New Codex')
  expect(ui.trigger.disabled).toBe(true)
  await vi.advanceTimersByTimeAsync(2000)
  expect(ui.status.textContent).toContain('没能清除旧会话的续接记录')
  expect(ui.trigger.textContent).toBe('old-1')
  ui.choose('new-3')
  await vi.advanceTimersByTimeAsync(0)
  expect(ui.status.textContent).toBe('已保存')
  expect(ui.description.textContent).toBe('这段对话固定用 New Codex')
  expect(call).toHaveBeenLastCalledWith('POST', '/v1/model?settings=1', { provider: 'codex', scope: 'conversation', chatId: 'owner', model: 'new-3' })
  ui.choose('')
  await vi.advanceTimersByTimeAsync(0)
  expect(ui.description.textContent).toBe('这段对话跟随 Codex 的默认模型')
  expect(call).toHaveBeenLastCalledWith('POST', '/v1/model?settings=1', { provider: 'codex', scope: 'conversation', chatId: 'owner', model: null })
})

it('describes the Codex environment override and its model on the default menu item', async () => {
  const ui = form(vi.fn().mockResolvedValue({ provider: 'codex', model: null, defaultSource: 'CODEX_MODEL', defaultModel: 'env-1' }))
  await ui.refresh()
  expect(ui.options()[0]!.firstChild?.textContent).toBe('默认（跟随 CODEX_MODEL）')
  expect(ui.options()[0]!.querySelector('small')?.textContent).toBe('环境变量指定 env-1')
})

it('clears a stale model and shows a short status when reading fails', async () => {
  const call = vi.fn().mockResolvedValueOnce({ provider: 'claude', model: 'last-1' })
    .mockRejectedValueOnce(new Error('offline'))
  const ui = form(call)
  await ui.refresh()
  expect(ui.trigger.textContent).toBe('last-1')
  await ui.refresh()
  expect(ui.trigger.disabled).toBe(true)
  expect(ui.trigger.textContent).toBe('—')
  expect(ui.status.textContent).toBe('暂时读不到模型')
})

it('shows the saved value before loading the choices for the clicked service', async () => {
  const preview = { provider: 'agy', model: 'gemini-4-carbon-medium', canClear: false }
  const call = vi.fn().mockResolvedValueOnce(preview)
    .mockResolvedValueOnce({ ...preview, catalog: { models: [{ id: 'gemini-4-hydrogen-medium', displayName: 'Gemini 4 Hydrogen (Medium)' }] } })
    .mockResolvedValueOnce({ ok: true, provider: 'agy', model: 'gemini-4-hydrogen-medium' })
  const ui = form(call, false, 'agy')
  await ui.refresh()
  expect(call).toHaveBeenCalledExactlyOnceWith('GET', '/v1/model?catalog=1&provider=agy&status=1')
  expect(ui.trigger.textContent).toBe('Gemini 4 Carbon · Medium')
  ui.trigger.focus()
  ui.trigger.click()
  await expect.poll(() => ui.menu.hidden).toBe(false)
  expect(call).toHaveBeenNthCalledWith(2, 'GET', '/v1/model?catalog=1&provider=agy')
  ui.choose('gemini-4-hydrogen-medium')
  await expect.poll(() => ui.trigger.textContent).toBe('Gemini 4 Hydrogen · Medium')
  expect(call).toHaveBeenLastCalledWith('POST', '/v1/model?settings=1', { provider: 'agy', scope: 'provider', model: 'gemini-4-hydrogen-medium' })
})

it('keeps the saved service model when its list request fails and reopens the choices on retry', async () => {
  const preview = { provider: 'agy', model: 'gemini-4-carbon-medium' }
  const call = vi.fn().mockResolvedValueOnce(preview)
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce({ ...preview, catalog: { models: [{ id: 'new', displayName: 'New' }] } })
  const ui = form(call, false, 'agy')
  const retry = ui.host.querySelector<HTMLButtonElement>('[data-model-retry]')!
  await ui.refresh()
  ui.trigger.focus()
  await ui.open()
  expect(ui.trigger.textContent).toBe('Gemini 4 Carbon · Medium')
  expect(ui.trigger.disabled).toBe(false)
  expect(ui.menu.hidden).toBe(true)
  expect(retry.hidden).toBe(false)

  retry.focus()
  retry.click()
  await expect.poll(() => ui.menu.hidden).toBe(false)
  expect(ui.options().find(option => option.getAttribute('aria-checked') === 'true')).toBe(document.activeElement)
  expect(call).toHaveBeenNthCalledWith(3, 'GET', '/v1/model?catalog=1&provider=agy')
})

it('reveals manual entry for a service without a model list', async () => {
  const call = vi.fn().mockResolvedValueOnce({ provider: 'openai', model: 'org/old', manual: true })
    .mockResolvedValueOnce({ ok: true, provider: 'openai', model: 'org/new' })
  const ui = form(call, false, 'openai')
  await ui.refresh()
  const manual = ui.host.querySelector('form')!
  expect(manual.hidden).toBe(true)
  ui.trigger.click()
  expect(manual.hidden).toBe(false)
  manual.querySelector('input')!.value = 'org/new'
  manual.dispatchEvent(new Event('submit', { cancelable: true }))
  await expect.poll(() => ui.status.textContent).toBe('已保存')
  expect(manual.hidden).toBe(true)
  expect(call).toHaveBeenLastCalledWith('POST', '/v1/model?settings=1', { provider: 'openai', scope: 'provider', model: 'org/new' })
})

it('does not offer a provider-wide edit from the conversation shortcut in a group mode', async () => {
  const call = vi.fn().mockResolvedValue({ provider: 'codex', model: 'codex-1', scope: 'owner-provider', chatId: 'owner' })
  const ui = form(call, true)
  await ui.refresh('codex')
  expect(ui.trigger.disabled).toBe(true)
  expect(ui.menu.hidden).toBe(true)
  expect(ui.status.textContent).toContain('各服务的默认模型')
})

it('does not move focus back to a service when its catalog arrives after the user leaves', async () => {
  const catalog = Promise.withResolvers<unknown>()
  const preview = { provider: 'agy', model: 'gemini-4-carbon-medium' }
  const call = vi.fn().mockResolvedValueOnce(preview).mockReturnValueOnce(catalog.promise)
  const ui = form(call, false, 'agy')
  const other = document.createElement('button')
  document.body.append(other)
  await ui.refresh()
  ui.trigger.focus()
  const opening = ui.open()
  other.focus()
  catalog.resolve({ ...preview, catalog: { models: [{ id: 'new', displayName: 'New' }] } })
  await opening
  expect(ui.menu.hidden).toBe(true)
  expect(document.activeElement).toBe(other)
})
