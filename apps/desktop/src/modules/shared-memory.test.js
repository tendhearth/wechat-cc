// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createSharedMemory, memorySource } from './shared-memory.js'

const flush = () => new Promise(resolve => setTimeout(resolve, 0))
function setup(over = {}) {
  document.body.innerHTML = '<article class="dash-pane" data-pane="memory"><div id="memory-shared" hidden></div><p><button id="memory-try-new"></button></p><section id="old"></section></article>'
  const pane = document.querySelector('article')
  const page = { refresh: vi.fn(), unmount: vi.fn() }
  const mountMemory = vi.fn((_el, source) => { page.source = source; return page })
  const load = vi.fn(async () => ({ mountMemory }))
  const loadOld = vi.fn()
  const deps = { pane, call: vi.fn(), callApi: vi.fn(), loadOld, load, ...over }
  return { pane, page, mountMemory, load: deps.load, loadOld, host: pane.querySelector('#memory-shared'), tryNew: pane.querySelector('#memory-try-new'), memory: createSharedMemory(deps) }
}

beforeEach(() => localStorage.clear())

describe('记忆页换新旧', () => {
  it('缺省是新的;选了原来的页面 ⇒ 记住,那个包一个字节都不加载', async () => {
    const s = setup()
    expect(s.memory.open()).toBe(true); await flush()
    expect(s.host.hidden).toBe(false)
    expect(s.mountMemory).toHaveBeenCalledTimes(1)
    s.page.source.openOldPage()
    const next = setup()
    expect(next.memory.open()).toBe(false)
    expect(next.host.hidden).toBe(true)
    expect(next.load).not.toHaveBeenCalled()
  })
  it('回到新的 ⇒ 记住;再开一次是重读不是重装', async () => {
    localStorage.setItem('cc.memoryPage', 'old')
    const s = setup()
    s.memory.open(); s.tryNew.click(); await flush()
    expect(s.pane.dataset.memoryPage).toBe('new')
    expect(s.mountMemory).toHaveBeenCalledTimes(1)
    expect(s.memory.open()).toBe(true); await flush()
    expect(s.mountMemory).toHaveBeenCalledTimes(1)
    expect(s.page.refresh).toHaveBeenCalledTimes(1)
    expect(setup().memory.open()).toBe(true)
  })
  it('回原来的页面 ⇒ 读原来那页、记住', async () => {
    const s = setup()
    s.memory.open(); s.tryNew.click(); await flush()
    s.page.source.openOldPage()
    expect(s.loadOld).toHaveBeenCalledTimes(1)
    expect(s.host.hidden).toBe(true)
    expect(setup().memory.open()).toBe(false)
  })
  it('从别处点开话题 ⇒ 这次回原来的页面,主人选的不改', async () => {
    const s = setup()
    s.memory.open(); s.tryNew.click(); await flush()
    s.memory.showOldForTopic()
    expect(s.pane.dataset.memoryPage).toBe('old')
    expect(s.loadOld).toHaveBeenCalledTimes(1)
    expect(s.memory.open()).toBe(true)
  })
  it('新页打不开 ⇒ 回原来的页面,不留空白', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const s = setup({ load: vi.fn(async () => { throw new Error('boom') }) })
    s.memory.open(); s.tryNew.click(); await flush()
    expect(s.pane.dataset.memoryPage).toBe('old')
    expect(s.loadOld).toHaveBeenCalledTimes(1)
    error.mockRestore()
  })
})

describe('取数', () => {
  it('每一样都走路由表里的那一条', async () => {
    const call = vi.fn(async (_method, path) => path.endsWith('/retractions') ? { ok: true, items: [{ key: 'c:~1' }] } : { ok: true })
    const callApi = vi.fn(async () => ({ ok: true, svg: '<svg/>' }))
    const s = memorySource({ call, callApi, openOldPage: () => {} })
    await s.memory(); await s.correct('aa01', 'wrong'); await s.restore('c:~1')
    expect(await s.correct('o:ab12', 'wrong', '新的')).toEqual({ undo: null }); await s.restore('c:~2', { undo: true })
    expect(await s.retractions()).toEqual([{ key: 'c:~1' }])
    expect(await s.portrait()).toBe('<svg/>')
    expect(call.mock.calls).toEqual([
      ['GET', '/v1/memory/curated'], ['POST', '/v1/memory/correct', { id: 'aa01', verdict: 'wrong' }],
      ['POST', '/v1/memory/retractions/restore', { key: 'c:~1' }],
      ['POST', '/v1/memory/correct', { id: 'o:ab12', verdict: 'wrong', text: '新的' }],
      ['POST', '/v1/memory/retractions/restore', { key: 'c:~2', undo: true }], ['GET', '/v1/memory/retractions'],
    ])
    expect(callApi.mock.calls).toEqual([['GET', '/v1/memory/portrait']])
    expect(s.codeOf(new Error('home_disconnected'))).toBe('home_disconnected')
    expect(s.codeOf('memory_retraction_not_found')).toBe('not_found')
    expect(s.codeOf(new Error('invalid_request'))).toBe('invalid')
  })
})
