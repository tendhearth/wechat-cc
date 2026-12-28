// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest'
import { createSharedMemory, memorySource } from './shared-memory.js'

const flush = () => new Promise(resolve => setTimeout(resolve, 0))
function setup(over = {}) {
  document.body.innerHTML = '<article class="dash-pane" data-pane="memory"><div id="memory-shared"></div></article>'
  const pane = document.querySelector('article')
  const page = { refresh: vi.fn(), openTopic: vi.fn(), unmount: vi.fn() }
  const mountMemory = vi.fn(() => page)
  const load = over.load ?? vi.fn(async () => ({ mountMemory }))
  return { page, mountMemory, load, host: pane.querySelector('#memory-shared'), memory: createSharedMemory({ pane, call: vi.fn(), openMatter: vi.fn(), locateMessage: vi.fn(), load }) }
}

describe('打开记忆页', () => {
  it('第一次画出来;再开一次是重读不是重装', async () => {
    const s = setup()
    await Promise.all([s.memory.open(), s.memory.open()])
    expect(s.load).toHaveBeenCalledTimes(1)
    expect(s.mountMemory).toHaveBeenCalledTimes(1)
    await s.memory.open()
    expect(s.page.refresh).toHaveBeenCalledTimes(1)
  })
  it('从别处点开话题:页面还没画出来也不丢', async () => {
    const s = setup()
    void s.memory.open(); await s.memory.openTopic('t1')
    expect(s.page.openTopic).toHaveBeenCalledWith('t1')
    expect(s.mountMemory).toHaveBeenCalledTimes(1)
  })
  it('打不开 ⇒ 说出来,能再试一次', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const mountMemory = vi.fn(() => ({ refresh: vi.fn(), openTopic: vi.fn(), unmount: vi.fn() }))
    const s = setup({ load: vi.fn().mockRejectedValueOnce(new Error('boom')).mockResolvedValue({ mountMemory }) })
    await s.memory.open()
    expect(s.host.textContent).toContain('没打开')
    s.host.querySelector('button').click(); await flush()
    expect(mountMemory).toHaveBeenCalledTimes(1)
    expect(s.host.textContent).toBe('')
    error.mockRestore()
  })
})

describe('取数', () => {
  it('每一样都走路由表里的那一条', async () => {
    const call = vi.fn(async (_method, path) => path.endsWith('/retractions') ? { ok: true, items: [{ key: 'c:~1' }] } : { ok: true })
    const s = memorySource({ call, openMatter: () => {}, locateMessage: () => {} })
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
    const s = memorySource({ call, openMatter: () => {}, locateMessage: () => {} })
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
  it('话题的线断了:说一声,接上再说一声', async () => {
    vi.useFakeTimers()
    try {
      const call = vi.fn().mockResolvedValueOnce({ revision: 'r1' }).mockRejectedValueOnce(new Error('home_disconnected')).mockRejectedValueOnce(new Error('home_disconnected')).mockResolvedValueOnce({ revision: 'r1' }).mockReturnValue(new Promise(() => {}))
      const changed = vi.fn(), off = memorySource({ call, openMatter: () => {}, locateMessage: () => {} }).watchTopics(changed)
      await vi.advanceTimersByTimeAsync(21_000)
      expect(changed.mock.calls.map(c => c[0].revision)).toEqual(['r1', 'lost', 'r1'])
      off()
    } finally { vi.useRealTimers() }
  })
})
