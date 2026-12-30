// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest'
import { assignmentsSource, createSharedAssignments } from './shared-assignments.js'

const flush = () => new Promise(resolve => setTimeout(resolve, 0))
function setup(load) {
  document.body.innerHTML = '<details><summary>谁来做</summary><div data-assignments></div></details>'
  const fold = document.querySelector('details'), page = { refresh: vi.fn(), unmount: vi.fn() }
  const mountAssignments = vi.fn(() => page)
  load ??= vi.fn(async () => ({ mountAssignments }))
  return { fold, page, mountAssignments, load, host: fold.querySelector('div'), shared: createSharedAssignments({ fold, call: vi.fn(), load }) }
}

describe('设置里的「谁来做」', () => {
  it('展开才加载;再打开是重读不是重装', async () => {
    const s = setup()
    expect(s.load).not.toHaveBeenCalled()
    s.fold.open = true; s.fold.dispatchEvent(new Event('toggle')); await flush()
    expect(s.mountAssignments).toHaveBeenCalledTimes(1)
    await s.shared.open()
    expect(s.mountAssignments).toHaveBeenCalledTimes(1)
    expect(s.page.refresh).toHaveBeenCalled()
  })
  it('打不开 ⇒ 说出来,能再试', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const mountAssignments = vi.fn(() => ({ refresh: vi.fn(), unmount: vi.fn() }))
    const s = setup(vi.fn().mockRejectedValueOnce(new Error('boom')).mockResolvedValue({ mountAssignments }))
    await s.shared.open()
    expect(s.host.textContent).toContain('没打开')
    s.host.querySelector('button').click(); await flush()
    expect(mountAssignments).toHaveBeenCalledTimes(1)
    error.mockRestore()
  })
  it('取数:改完用回来的整份,并告诉聊天框里的模型菜单', async () => {
    const changed = vi.fn(), call = vi.fn(async (_method, path) => path.startsWith('/v1/workbench/models') ? { catalog: { models: [{ id: 'm' }] } } : { ok: true, rows: ['r'], base: 'b' })
    const source = assignmentsSource({ call, changed })
    expect(await source.load()).toEqual({ rows: ['r'], base: 'b' })
    expect(changed).not.toHaveBeenCalled()
    expect(await source.set('chat', 'openai', 'KIMI')).toEqual({ rows: ['r'], base: 'b' })
    expect(await source.set('tasks', null, null)).toEqual({ rows: ['r'], base: 'b' })
    expect(await source.models('openai')).toEqual([{ id: 'm' }])
    expect(call.mock.calls.map(c => c.slice(0, 3))).toEqual([
      ['GET', '/v1/assignments'],
      ['POST', '/v1/assignments', { job: 'chat', provider: 'openai', model: 'KIMI' }],
      ['POST', '/v1/assignments', { job: 'tasks', provider: null }],
      ['GET', '/v1/workbench/models?providerId=openai'],
    ])
    expect(changed).toHaveBeenCalledTimes(2)
  })
  it('看这台自己的:每一条都带 here=1', async () => {
    const call = vi.fn(async () => ({ ok: true, rows: [] })), source = assignmentsSource({ call, here: true })
    await source.load(); await source.set('default', 'codex', null); await source.models('codex')
    expect(call.mock.calls.map(c => c.slice(0, 3))).toEqual([
      ['GET', '/v1/assignments?here=1'], ['POST', '/v1/assignments?here=1', { job: 'default', provider: 'codex' }], ['GET', '/v1/workbench/models?providerId=codex&here=1'],
    ])
  })
  it('从别处带过来先展开那一行;藏着的那一格不去读', async () => {
    const s = setup()
    await s.shared.open('chat')
    expect(s.mountAssignments.mock.calls[0][2]).toMatchObject({ focus: 'chat' })
    await s.shared.open('default')
    expect(s.page.refresh).toHaveBeenLastCalledWith('default')
    // 还没加载完就又来一次(打开设置 + 指定那一行):指定的那行不能丢
    const racing = setup()
    await Promise.all([racing.shared.open(), racing.shared.open('chat')])
    expect(racing.mountAssignments).toHaveBeenCalledTimes(1)
    expect(racing.mountAssignments.mock.calls[0][2]).toMatchObject({ focus: 'chat' })
    const hidden = setup()
    hidden.host.hidden = true
    hidden.fold.open = true; hidden.fold.dispatchEvent(new Event('toggle')); await flush()
    expect(hidden.load).not.toHaveBeenCalled()
  })
})
