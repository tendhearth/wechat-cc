// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest'
import { mountModelSetting } from './model-setting.js'

function form(call: Parameters<typeof mountModelSetting>[0]['call']) {
  const select = document.createElement('select')
  const description = document.createElement('p')
  const status = document.createElement('p')
  const ui = mountModelSetting({ select, description, status, call })
  function choose(value: string) { select.value = value; select.dispatchEvent(new Event('change')) }
  return { ...ui, select, description, status, choose }
}

it('uses the CLI labels and descriptions and sends the selected native value to model_set', async () => {
  const call = vi.fn().mockResolvedValueOnce({ provider: 'claude', model: null, cliLabel: 'Claude Code', catalog: { models: [
    { id: 'default', displayName: 'Default (Fixture)', description: 'CLI default description' },
    { id: 'native-1', displayName: 'Name from CLI', description: 'Description from CLI' },
  ] } }).mockResolvedValueOnce({ ok: true, provider: 'claude', model: 'native-1' })
    .mockResolvedValueOnce({ ok: true, provider: 'claude', model: null })
  const ui = form(call)
  await ui.refresh()
  expect(call).toHaveBeenCalledExactlyOnceWith('GET', '/v1/model?catalog=1')
  expect([...ui.select.options].map(o => o.textContent)).toEqual(['默认（跟随 Claude Code）', 'Name from CLI · Description from CLI'])
  expect(ui.description.textContent).toBe('CLI default description')
  ui.choose('native-1')
  await expect.poll(() => ui.description.textContent).toBe('Description from CLI')
  expect(call).toHaveBeenLastCalledWith('POST', '/v1/model?settings=1', { provider: 'claude', model: 'native-1' })
  expect(ui.modelName('claude', 'native-1')).toBe('Name from CLI')
  ui.choose('')
  await expect.poll(() => ui.description.textContent).toBe('CLI default description')
  expect(call).toHaveBeenLastCalledWith('POST', '/v1/model?settings=1', { provider: 'claude', model: null })
})

it('keeps only default and current without a catalog and restores the prior selection on a failed save', async () => {
  const call = vi.fn().mockResolvedValueOnce({ provider: 'codex', model: 'current-2' }).mockRejectedValueOnce(new Error('offline'))
  const ui = form(call)
  await ui.refresh()
  expect([...ui.select.options].map(option => option.value)).toEqual(['', 'current-2'])
  expect(ui.select.value).toBe('current-2')
  ui.choose('')
  await expect.poll(() => ui.status.textContent).toBe('没能保存模型')
  expect(ui.select.value).toBe('current-2')
})
