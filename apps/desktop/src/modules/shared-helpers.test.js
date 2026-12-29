// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest'
import { createSessionHelpers } from './shared-helpers.js'

const setup = answer => {
  const host = document.createElement('div'); host.hidden = true
  const shown = { update: vi.fn(), unmount: vi.fn() }, load = vi.fn(async () => ({ mountHelpers: vi.fn((_el, open) => { shown.open = open; return shown }) }))
  const call = vi.fn(async (_method, path) => answer(path))
  return { host, shown, load, call, helpers: createSessionHelpers({ host, call, id: 's1', load }) }
}

describe('会话里的小助手', () => {
  it('没派过:不出现,也不加载那份画面', async () => {
    const { host, load, helpers } = setup(() => ({ ok: true, helpers: [] }))
    await helpers.refresh()
    expect(host.hidden).toBe(true); expect(load).not.toHaveBeenCalled()
  })
  it('派过:出现;每次刷新给最新的;点开问的是那一个', async () => {
    const { host, shown, load, call, helpers } = setup(path => path.includes('helper=') ? { ok: true, helpers: [], items: [{ kind: 'said', text: '结论' }] } : { ok: true, helpers: [{ id: 'a1' }] })
    await helpers.refresh(); await helpers.refresh()
    expect(host.hidden).toBe(false); expect(load).toHaveBeenCalledTimes(1); expect(shown.update).toHaveBeenCalledTimes(2)
    expect(await shown.open('a1')).toEqual({ items: [{ kind: 'said', text: '结论' }], cut: false })
    expect(call.mock.calls.at(-1)[1]).toBe('/v1/cli/helpers?session_id=s1&helper=a1')
  })
  it('页收了:画面一起收;还在加载的回来也不再画', async () => {
    const a = setup(() => ({ ok: true, helpers: [{ id: 'a1' }] }))
    await a.helpers.refresh(); a.helpers.dispose()
    expect(a.shown.unmount).toHaveBeenCalledTimes(1)
    const b = setup(() => ({ ok: true, helpers: [{ id: 'a1' }] })), late = b.helpers.refresh()
    b.helpers.dispose(); await late
    expect(b.shown.update).not.toHaveBeenCalled()
  })
  it('老后台 / 断线:不出现;已经看着的不收走', async () => {
    let fail = true
    const { host, helpers } = setup(() => { if (fail) throw new Error('not_found'); return { ok: true, helpers: [{ id: 'a1' }] } })
    await helpers.refresh(); expect(host.hidden).toBe(true)
    fail = false; await helpers.refresh(); expect(host.hidden).toBe(false)
    fail = true; await helpers.refresh(); expect(host.hidden).toBe(false)
  })
})
