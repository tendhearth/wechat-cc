// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createSharedMemory, memorySource } from './shared-memory.js'

const flush = () => new Promise(resolve => setTimeout(resolve, 0))
function setup(over = {}) {
  document.body.innerHTML = '<article class="dash-pane" data-pane="memory"><div id="memory-shared" hidden></div><p><button id="memory-try-new"></button></p><section id="old"></section></article>'
  const pane = document.querySelector('article')
  const page = { refresh: vi.fn(), openTopic: vi.fn(), unmount: vi.fn() }
  const mountMemory = vi.fn((_el, source) => { page.source = source; return page })
  const load = vi.fn(async () => ({ mountMemory }))
  const loadOld = vi.fn()
  const deps = { pane, call: vi.fn(), loadOld, openMatter: vi.fn(), locateMessage: vi.fn(), openOldTopic: vi.fn(), load, ...over }
  return { deps, pane, page, mountMemory, load: deps.load, loadOld, host: pane.querySelector('#memory-shared'), tryNew: pane.querySelector('#memory-try-new'), memory: createSharedMemory(deps) }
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
  it('从别处点开话题 ⇒ 在主人用的那一页打开', async () => {
    const s = setup()
    s.memory.open(); await s.memory.openTopic('t1')
    expect(s.page.openTopic).toHaveBeenCalledWith('t1')
    expect(s.pane.dataset.memoryPage).toBe('new')
    expect(s.deps.openOldTopic).not.toHaveBeenCalled()
    localStorage.setItem('cc.memoryPage', 'old')
    const old = setup()
    old.memory.open(); await old.memory.openTopic('t1')
    expect(old.deps.openOldTopic).toHaveBeenCalledWith('t1')
    expect(old.load).not.toHaveBeenCalled()
  })
  it('新页打不开时从别处点开话题 ⇒ 退到原来那页打开,不丢', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const s = setup({ load: vi.fn(async () => { throw new Error('boom') }) })
    s.memory.open(); await s.memory.openTopic('t1')
    expect(s.deps.openOldTopic).toHaveBeenCalledWith('t1')
    error.mockRestore()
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
    const s = memorySource({ call, openOldPage: () => {}, openMatter: () => {}, locateMessage: () => {} })
    await s.memory(); await s.correct('aa01', 'wrong'); await s.restore('c:~1')
    expect(await s.correct('o:ab12', 'wrong', '新的')).toEqual({ undo: null }); await s.restore('c:~2', { undo: true })
    expect(await s.retractions()).toEqual([{ key: 'c:~1' }])
    await s.portrait(); await s.updatePortrait()
    await s.topics({ view: 'all' }); await s.topicDetail({ id: 't1' }); await s.topicOpen('t1', 'r1'); await s.topicEdit('merge', { id: 't1', into: 't2' })
    expect(call.mock.calls).toEqual([
      ['GET', '/v1/memory/curated'], ['POST', '/v1/memory/correct', { id: 'aa01', verdict: 'wrong' }],
      ['POST', '/v1/memory/retractions/restore', { key: 'c:~1' }],
      ['POST', '/v1/memory/correct', { id: 'o:ab12', verdict: 'wrong', text: '新的' }],
      ['POST', '/v1/memory/retractions/restore', { key: 'c:~2', undo: true }], ['GET', '/v1/memory/retractions'],
      ['GET', '/v1/memory/portrait/view'], ['POST', '/v1/memory/portrait/update'],
      ['GET', '/v1/memory/topics?view=all'], ['GET', '/v1/memory/topics/detail?id=t1'], ['POST', '/v1/memory/topics/open', { id: 't1', requestId: 'r1' }], ['POST', '/v1/memory/topics/merge', { id: 't1', into: 't2' }],
    ])
    expect(s.codeOf(new Error('home_disconnected'))).toBe('home_disconnected')
    expect(s.codeOf('memory_retraction_not_found')).toBe('not_found')
    expect(s.codeOf(new Error('invalid_request'))).toBe('invalid')
    expect(s.codeOf(new Error('later_merge'))).toBe('topic_later_merge')
  })
  it('话题有动静:几处一起听只问一趟,变了都叫到;没人听就不再问', async () => {
    let answer = () => {}
    const call = vi.fn(() => new Promise(resolve => { answer = revision => resolve({ revision, topics: [] }) }))
    const s = memorySource({ call, openOldPage: () => {}, openMatter: () => {}, locateMessage: () => {} })
    const a = vi.fn(), b = vi.fn(), offA = s.watchTopics(a), offB = s.watchTopics(b)
    expect(call).toHaveBeenCalledTimes(1)
    answer('r1'); await flush()
    expect([a.mock.calls.length, b.mock.calls.length]).toEqual([1, 1])
    offA(); await vi.waitFor(() => expect(call).toHaveBeenCalledTimes(2))
    expect(call.mock.calls[1][1]).toContain('since=r1')
    offB(); answer('r2'); await new Promise(r => setTimeout(r, 300))
    expect(call).toHaveBeenCalledTimes(2)
    expect(b).toHaveBeenCalledTimes(1)
  })
})
