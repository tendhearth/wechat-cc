import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from 'vitest'
import {
  Window,
  type Element as TestElement,
  type HTMLFormElement as TestHTMLFormElement,
  type HTMLElement as TestHTMLElement,
  type HTMLInputElement as TestHTMLInputElement,
  type HTMLButtonElement as TestHTMLButtonElement,
  type HTMLDetailsElement as TestHTMLDetailsElement,
} from 'happy-dom'

type ApiMock = Mock<(method: string, path: string, body?: Record<string, unknown>) => Promise<unknown>>

vi.mock('../api.js', () => ({ invokeApi: vi.fn() }))

beforeEach(() => {
  // @ts-expect-error minimal getElementById stub before import
  globalThis.document = { getElementById: () => null }
  class NodeStub { static TEXT_NODE = 3 }
  // @ts-expect-error stub Node
  globalThis.Node = NodeStub
})

const { renderForageDesk, peerReach } = await import('./a2a-agents.js')
const { invokeApi } = await import('../api.js')

function fakeEl() {
  return {
    textContent: '', innerHTML: '', hidden: false, disabled: false, title: '', value: '',
    dataset: {} as Record<string, string>, childNodes: [] as any[],
    classList: {
      values: new Set<string>(),
      add(c: string) { this.values.add(c) },
      remove(c: string) { this.values.delete(c) },
      toggle(c: string, f?: boolean) { f ? this.values.add(c) : this.values.delete(c) },
      contains(c: string) { return this.values.has(c) },
    },
    setAttribute(k: string, v: string) { (this as any)[k] = v },
    appendChild(n: any) { this.childNodes.push(n); return n },
    querySelector(_selector: string): unknown { return null },
    addEventListener: vi.fn(),
    closest: (_selector: string): unknown => null,
    remove: vi.fn(),
  }
}

function installDom(extra: Record<string, any> = {}) {
  const ids = ['fd-hero-status','fd-peers','fd-peers-count','fd-inbound-toggle',
    'fd-inbound-note','fd-social-note',
    'a2a-agents-list','a2a-server-banner',
    'fd-pair-start','fd-pair-accept','fd-pair-code','fd-pair-panel','fd-pair-note','fd-pair-countdown']
  const byId: Record<string, any> = {}
  for (const id of ids) byId[id] = fakeEl()
  Object.assign(byId, extra)
  globalThis.document = {
    getElementById: (id: string) => byId[id] ?? null,
    createElement: () => fakeEl(),
  } as unknown as typeof document
  return byId
}

describe('renderForageDesk — hero + net', () => {
  it('hero status shows agent count', () => {
    const el = installDom()
    renderForageDesk({
      agents: [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }], inbound: { enabled: true },
    })
    expect(el['fd-hero-status'].innerHTML).toContain('2 位')          // agents.length
  })

  it('inbound toggle reflects enabled state', () => {
    const el = installDom()
    renderForageDesk({ agents: [], inbound: { enabled: true } })
    expect(el['fd-inbound-toggle'].classList.contains('fd-on')).toBe(true)
    expect(el['fd-inbound-toggle']['aria-checked']).toBe('true')
  })

  it('inbound off → toggle not lit', () => {
    const el = installDom()
    renderForageDesk({ agents: [], inbound: { enabled: false } })
    expect(el['fd-inbound-toggle'].classList.contains('fd-on')).toBe(false)
  })

  it('peers summary derives avatars from agent names', () => {
    const el = installDom()
    renderForageDesk({ agents: [{ id: 'a', name: '老王' }, { id: 'b', name: '小李' }], inbound: null })
    expect(el['fd-peers'].innerHTML).toContain('王')
    expect(el['fd-peers-count'].textContent).toContain('连着 2 位')
  })

  it('社交关着 → 说一句并给就地启用按钮，agent count still shows', () => {
    const el = installDom()
    renderForageDesk({ agents: [{ id: 'a', name: 'A' }], inbound: null, socialOff: true })
    expect(el['fd-social-note'].hidden).toBe(false)
    expect(el['fd-social-note'].innerHTML).toContain('data-action="social-enable"')
    expect(el['fd-social-note'].innerHTML).toContain('邻居家')
    expect(el['fd-hero-status'].innerHTML).toContain('1 位')
  })
})

describe('inbound toggle', () => {
  it('POSTs the flipped state and surfaces restart-required', async () => {
    ;(invokeApi as any).mockResolvedValueOnce({ enabled: true, restart_required: true })
    const toggle = fakeEl(); const note = fakeEl()
    installDom({ 'fd-inbound-toggle': toggle, 'fd-inbound-note': note })
    const { __onInboundToggleForTest } = await import('./a2a-agents.js')
    await __onInboundToggleForTest?.()
    expect((invokeApi as any)).toHaveBeenCalledWith('POST', '/v1/social/inbound', { enabled: true })
    expect(toggle.classList.contains('fd-on')).toBe(true)
    expect(note.textContent).toBe('已开启，重启 CC 生效。')
  })
})

describe('配对面板', () => {
  it('start 成功 → 面板显示 6 位码 + 倒计时文本', async () => {
    const el = installDom()
    ;(invokeApi as any).mockResolvedValueOnce({ agents: [{ id: 'old', name: '旧友' }] })  // 快照
    ;(invokeApi as any).mockResolvedValueOnce({ ok: true, code: '277499', expiresAt: Date.now() + 600_000 })
    const { __onPairStartForTest, __stopPairTimersForTest } = await import('./a2a-agents.js')
    await __onPairStartForTest?.()
    __stopPairTimersForTest?.()
    expect((invokeApi as any)).toHaveBeenCalledWith('POST', '/v1/pair/start')
    expect(el['fd-pair-panel'].hidden).toBe(false)
    expect(el['fd-pair-panel'].innerHTML).toContain('277499')
    expect(el['fd-pair-panel'].innerHTML).toContain('对方在觅食页输入就能连接')
    expect(el['fd-pair-panel'].innerHTML).not.toContain('wechat-cc pair')
    expect(el['fd-pair-countdown'].textContent).toContain('有效期还剩')
  })

  it('start relay_drop_failed → 中继文案', async () => {
    const el = installDom()
    ;(invokeApi as any).mockResolvedValueOnce({ agents: [] })
    ;(invokeApi as any).mockResolvedValueOnce({ ok: false, reason: 'relay_drop_failed' })
    const { __onPairStartForTest } = await import('./a2a-agents.js')
    await __onPairStartForTest?.()
    expect(el['fd-pair-note'].textContent).toContain('中继')
  })

  it('start 503 pairing_not_wired → social enable 引导', async () => {
    const el = installDom()
    ;(invokeApi as any).mockResolvedValueOnce({ agents: [] })
    ;(invokeApi as any).mockRejectedValueOnce(new Error('pairing_not_wired'))
    const { __onPairStartForTest } = await import('./a2a-agents.js')
    await __onPairStartForTest?.()
    expect(el['fd-pair-note'].textContent).toContain('先在本页启用社交')
  })

  it('accept 本地校验:非 6 位数字不发请求', async () => {
    const el = installDom()
    el['fd-pair-code'].value = '12ab3'
    ;(invokeApi as any).mockClear()
    const { __onPairAcceptForTest } = await import('./a2a-agents.js')
    await __onPairAcceptForTest?.()
    expect((invokeApi as any)).not.toHaveBeenCalled()
    expect(el['fd-pair-note'].textContent).toContain('6 位数字')
  })

  it('accept 成功 → 显示对方名字并清空输入', async () => {
    const el = installDom()
    el['fd-pair-code'].value = '277499'
    ;(invokeApi as any).mockResolvedValueOnce({ ok: true, peer: { self_id: 'cc-b', name: '老王的CC' } })
    ;(invokeApi as any).mockResolvedValue({})   // refresh 级联
    const { __onPairAcceptForTest } = await import('./a2a-agents.js')
    await __onPairAcceptForTest?.()
    expect((invokeApi as any)).toHaveBeenCalledWith('POST', '/v1/pair/accept', { code: '277499' })
    expect(el['fd-pair-note'].textContent).toContain('老王的CC')
    expect(el['fd-pair-note'].textContent).toMatch(/^配对成功：/)
    expect(el['fd-pair-note'].classList.contains('status-success')).toBe(true)
    expect(el['fd-pair-code'].value).toBe('')
  })

  it.each([
    ['expired_or_wrong', '码不对或已过期'],
    ['self_pair', '不能和自己'],
    ['id_conflict', '冲突'],
    ['relay_drop_failed', '中继'],
  ])('accept 失败 %s → 人话文案', async (reason, copy) => {
    const el = installDom()
    el['fd-pair-code'].value = '111111'
    ;(invokeApi as any).mockResolvedValueOnce({ ok: false, reason })
    const { __onPairAcceptForTest } = await import('./a2a-agents.js')
    await __onPairAcceptForTest?.()
    expect(el['fd-pair-note'].textContent).toContain(copy)
    expect(el['fd-pair-note'].classList.contains('status-error')).toBe(true)
  })

  it('checkPairLanded 发现新 agent → 配对成功文案 + 收起面板', async () => {
    const el = installDom()
    el['fd-pair-panel'].hidden = false
    ;(invokeApi as any).mockResolvedValueOnce({ agents: [{ id: 'old' }, { id: 'fresh', name: '小李的CC' }] })
    ;(invokeApi as any).mockResolvedValue({})   // refresh 级联
    const { __checkPairLandedForTest } = await import('./a2a-agents.js')
    await __checkPairLandedForTest?.(new Set(['old']))
    expect(el['fd-pair-note'].textContent).toContain('小李的CC')
    expect(el['fd-pair-note'].textContent).toMatch(/^配对成功：/)
    expect(el['fd-pair-note'].classList.contains('status-success')).toBe(true)
    expect(el['fd-pair-panel'].hidden).toBe(true)
  })

  it('accept 成功时清理 start 的 stale 面板/定时器（收起 fd-pair-panel）', async () => {
    const el = installDom()
    el['fd-pair-panel'].hidden = false   // 模拟：自己此前发起过配对，面板还开着、倒计时/轮询还在跑
    el['fd-pair-code'].value = '277499'
    ;(invokeApi as any).mockResolvedValueOnce({ ok: true, peer: { self_id: 'cc-b', name: '老王的CC' } })
    ;(invokeApi as any).mockResolvedValue({})   // refresh 级联
    const { __onPairAcceptForTest, __stopPairTimersForTest } = await import('./a2a-agents.js')
    await __onPairAcceptForTest?.()
    expect(el['fd-pair-panel'].hidden).toBe(true)
    __stopPairTimersForTest?.()
  })

  it('start 快照 GET 失败 → fail-closed，不发起 POST /v1/pair/start', async () => {
    const el = installDom()
    ;(invokeApi as any).mockRejectedValueOnce(new Error('network down'))  // 快照失败
    const { __onPairStartForTest } = await import('./a2a-agents.js')
    await __onPairStartForTest?.()
    const calls = (invokeApi as any).mock.calls
    expect(calls.some((c: any[]) => c[0] === 'POST' && c[1] === '/v1/pair/start')).toBe(false)
    expect(el['fd-pair-note'].textContent).toContain('稍后再试')
  })
})

describe('peerReach — 伙伴卡片的可达性一行', () => {
  it('信箱对端(没有 url)显示中继而不是 "undefined"', () => {
    const line = peerReach({
      transport: 'mailbox',
      mailbox_addr: 'MCowBQYDK2VwAyEAOmw1Jrcc',
      relays: ['https://cc.tendhearth.com/mailbox'],
    })
    expect(line).not.toContain('undefined')
    expect(line).toContain('信箱')
    expect(line).toContain('cc.tendhearth.com')
  })

  it('push 对端仍显示它的 url', () => {
    expect(peerReach({ transport: 'push', url: 'http://127.0.0.1:8790' }))
      .toContain('http://127.0.0.1:8790')
  })

  it('两样都没有时说人话,不吐 undefined', () => {
    const line = peerReach({ transport: 'mailbox' })
    expect(line).not.toContain('undefined')
    expect(line.length).toBeGreaterThan(0)
  })
})

describe('觅食读取的页面所有权', () => {
  let win: Window
  let mod: typeof import('./a2a-agents.js')
  let call: ApiMock
  const deferred = () => {
    let resolve!: (value: any) => void
    let reject!: (reason: any) => void
    const promise = new Promise<any>((yes, no) => { resolve = yes; reject = no })
    return { promise, resolve, reject }
  }
  const drain = async () => { for (let i = 0; i < 12; i++) await Promise.resolve() }
  const note = () => win.document.querySelector<TestHTMLElement>('#fd-social-note')!
  const success = (_method: string, path: string) => {
    if (path === '/v1/a2a/list') return { agents: [{ id: 'friend', name: '朋友' }] }
    if (path === '/v1/social/inbound') return { enabled: true }
    if (path === '/v1/health') return { subsystems: [{ name: 'social', state: 'ok' }] }
    if (path === '/v1/journal') return { items: [] }
    if (path === '/v1/social/relationships') return { relationships: [] }
    if (path === '/v1/a2a/info') return { enabled: true }
    return { ok: true }
  }
  beforeEach(async () => {
    vi.resetModules()
    win = new Window()
    Object.assign(globalThis, { document: win.document, Node: win.Node, HTMLElement: win.HTMLElement, HTMLButtonElement: win.HTMLButtonElement, HTMLDialogElement: win.HTMLDialogElement, KeyboardEvent: win.KeyboardEvent })
    win.document.body.innerHTML = `<section class="dash-pane" data-pane="a2a-agents">
      <div id="fd-hero-status"></div><div id="fd-social-note"></div><div id="fd-peers"></div><div id="fd-peers-count"></div>
      <button id="fd-connect-btn">连接朋友</button><section id="fd-net"><details><summary>你的觅食网</summary><button id="fd-pair-start">生成配对码</button></details></section>
      <button id="fd-inbound-toggle"></button><div id="fd-inbound-note"></div><div id="a2a-server-banner"></div><ul id="a2a-agents-list"></ul>
    </section>`
    const api = await import('../api.js')
    call = api.invokeApi as any
    call.mockReset().mockImplementation(async (method: string, path: string) => success(method, path))
    mod = await import('./a2a-agents.js')
    mod.renderForageDesk({ agents: [{ id: 'friend', name: '朋友' }], inbound: { enabled: true } })
  })
  afterEach(() => {
    mod.__stopPairTimersForTest()
    win.happyDOM.abort()
  })

  it('网络读取失败显示可重试错误，不伪装为社交关闭或零位朋友', async () => {
    call.mockImplementation(async (method: string, path: string) => {
      if (['/v1/a2a/list', '/v1/social/inbound', '/v1/health'].includes(path)) throw new Error('network down')
      return success(method, path)
    })
    await mod.initA2AAgentsTab()
    const hero = win.document.getElementById('fd-hero-status')!
    expect(hero.textContent).not.toContain('0 位')
    expect(hero.textContent).toContain('暂时')
    expect(note().hidden).toBe(true)
    expect(note().querySelector('[data-action="social-enable"]')).toBeNull()
    call.mockImplementation(async (method: string, path: string) => success(method, path))
    hero.querySelector<TestHTMLButtonElement>('[data-action="forage-retry"]')!.click()
    await drain()
    expect(hero.textContent).toContain('1 位')
  })

  it('响应缺少 agents / subsystems 数组时仍是读取错误，不当成社交关着', async () => {
    call.mockResolvedValue({})
    await mod.refresh()
    expect(win.document.getElementById('fd-hero-status')!.textContent).not.toContain('0 位')
    expect(win.document.getElementById('fd-hero-status')!.textContent).toContain('暂时')
    expect(note().hidden).toBe(true)
  })

  it('社交模块是 off 才显示启用按钮；degraded（开着但没起来）不劝去开', async () => {
    const withSocial = (state: string) => async (method: string, path: string) =>
      path === '/v1/health' ? { subsystems: [{ name: 'social', state }] } : success(method, path)
    call.mockImplementation(withSocial('degraded'))
    await mod.refresh()
    expect(note().hidden).toBe(true)
    call.mockImplementation(withSocial('off'))
    await mod.refresh()
    expect(note().hidden).toBe(false)
    call.mockImplementation(async (method: string, path: string) =>
      path === '/v1/social/enable' ? { enabled: true, restart_required: true } : withSocial('off')(method, path))
    const button = note().querySelector<TestHTMLButtonElement>('[data-action="social-enable"]')!
    await mod.__onSocialNoteClickForTest({ target: button } as any)
    expect(call).toHaveBeenCalledWith('POST', '/v1/social/enable', { enabled: true })
    expect(button.textContent).toBe('已启用')
  })

  it('离页使迟到刷新失效', async () => {
    const read = deferred()
    call.mockImplementation(async (method: string, path: string) => path === '/v1/a2a/list' ? read.promise : success(method, path))
    const refreshing = mod.refresh()
    mod.deactivateA2AAgentsTab()
    win.document.getElementById('fd-hero-status')!.textContent = '离页状态'
    read.resolve({ agents: [] })
    await refreshing
    expect(win.document.getElementById('fd-hero-status')!.textContent).toBe('离页状态')
  })

  it('主配对入口展开觅食网并把焦点给六位码生成按钮', async () => {
    await mod.initA2AAgentsTab()
    win.document.querySelector<TestHTMLButtonElement>('#fd-connect-btn')!.click()
    expect(win.document.querySelector<TestHTMLDetailsElement>('#fd-net>details')!.open).toBe(true)
    expect(win.document.activeElement?.id).toBe('fd-pair-start')
  })
})

describe('配对请求与页面生命周期', () => {
  let page: typeof import('./a2a-agents.js')
  let api: ApiMock
  let el: ReturnType<typeof installDom>
  let starts: number

  function deferred<T>() {
    let resolve!: (value: T) => void
    const promise = new Promise<T>(done => { resolve = done })
    return { promise, resolve }
  }
  async function settle() { for (let i = 0; i < 12; i++) await Promise.resolve() }
  const calls = (path: string) => api.mock.calls.filter(call => call[1] === path)

  beforeEach(async () => {
    vi.useFakeTimers()
    vi.resetModules()
    api = (await import('../api.js')).invokeApi as unknown as ApiMock
    api.mockReset()
    starts = 0
    api.mockImplementation(async (_method, path) => {
      if (path === '/v1/a2a/list') return { agents: [{ id: 'old', name: '旧友' }] }
      if (path === '/v1/pair/start') return {
        ok: true, code: ++starts === 1 ? '111111' : '222222', expiresAt: Date.now() + 600_000,
      }
      return {}
    })
    page = await import('./a2a-agents.js')
    el = installDom()
    el['fd-pair-panel'].hidden = true
    el['fd-pair-note'].hidden = true
    el['fd-pair-accept'].textContent = '配对'
  })

  afterEach(() => {
    page.__stopPairTimersForTest()
    vi.clearAllTimers()
    vi.useRealTimers()
  })

  it('快照响应缺少 agents 数组时拒绝生成，避免把旧友当新配对', async () => {
    api.mockResolvedValueOnce({})
    await page.__onPairStartForTest()
    expect(calls('/v1/pair/start')).toHaveLength(0)
    expect(el['fd-pair-note'].textContent).toContain('读不到')
  })

  it('生成等待快照时重复触发只创建一次配对码', async () => {
    const snapshot = deferred<{ agents: Array<{ id: string }> }>()
    api.mockImplementation((_method, path) => path === '/v1/a2a/list'
      ? snapshot.promise : Promise.resolve({ ok: true, code: '123456', expiresAt: Date.now() + 600_000 }))
    const first = page.__onPairStartForTest()
    const duplicate = page.__onPairStartForTest()
    expect(calls('/v1/a2a/list')).toHaveLength(1)
    snapshot.resolve({ agents: [] })
    await Promise.all([first, duplicate])
    expect(calls('/v1/pair/start')).toHaveLength(1)
    expect(el['fd-pair-start'].disabled).toBe(false)
  })

  it('接受等待响应时重复触发只提交一次六位码', async () => {
    const result = deferred<{ ok: boolean, reason: string }>()
    el['fd-pair-code'].value = '123456'
    api.mockReturnValue(result.promise)
    const first = page.__onPairAcceptForTest()
    const duplicate = page.__onPairAcceptForTest()
    expect(calls('/v1/pair/accept')).toEqual([['POST', '/v1/pair/accept', { code: '123456' }]])
    result.resolve({ ok: false, reason: 'expired_or_wrong' })
    await Promise.all([first, duplicate])
    expect(el['fd-pair-accept'].disabled).toBe(false)
  })

  it('接受成功不清空等待期间输入的新配对码', async () => {
    const result = deferred<{ ok: boolean, peer: { name: string } }>()
    el['fd-pair-code'].value = '123456'
    api.mockResolvedValueOnce(result.promise)
    const pending = page.__onPairAcceptForTest()
    el['fd-pair-code'].value = '654321'
    result.resolve({ ok: true, peer: { name: '旧码朋友' } })
    await pending
    expect(el['fd-pair-code'].value).toBe('654321')
    expect(el['fd-pair-note'].textContent).toContain('旧码朋友')
  })

  it('生成切到接受后，旧生成响应不得重开面板或启动轮询', async () => {
    const result = deferred<{ ok: boolean, code: string, expiresAt: number }>()
    const normal = api.getMockImplementation()!
    api.mockImplementation((method, path, body) => path === '/v1/pair/start'
      ? result.promise : path === '/v1/pair/accept'
        ? Promise.resolve({ ok: true, peer: { name: '已接受的朋友' } }) : normal(method, path, body))
    const pending = page.__onPairStartForTest()
    await settle()
    el['fd-pair-code'].value = '654321'
    await page.__onPairAcceptForTest()
    result.resolve({ ok: true, code: '123456', expiresAt: Date.now() + 600_000 })
    await pending
    expect(el['fd-pair-panel'].hidden).toBe(true)
    expect(el['fd-pair-note'].textContent).toContain('已接受的朋友')
    expect(vi.getTimerCount()).toBe(0)
  })

  it('接受切到生成后，旧接受成功不得关闭新面板或清空新码', async () => {
    const result = deferred<{ ok: boolean, peer: { name: string } }>()
    el['fd-pair-code'].value = '123456'
    api.mockResolvedValueOnce(result.promise)
    const pending = page.__onPairAcceptForTest()
    await page.__onPairStartForTest()
    el['fd-pair-code'].value = '654321'
    result.resolve({ ok: true, peer: { name: '迟到的朋友' } })
    await pending
    expect(el['fd-pair-panel'].hidden).toBe(false)
    expect(el['fd-pair-panel'].innerHTML).toContain('111111')
    expect(el['fd-pair-code'].value).toBe('654321')
    expect(el['fd-pair-note'].textContent).not.toContain('迟到的朋友')
  })

  it('轮询未返回时跨过多个15秒周期仍只有一个请求', async () => {
    await page.__onPairStartForTest()
    const poll = deferred<{ agents: Array<{ id: string }> }>()
    api.mockResolvedValueOnce(poll.promise)
    const before = calls('/v1/a2a/list').length
    await vi.advanceTimersByTimeAsync(45_000)
    expect(calls('/v1/a2a/list')).toHaveLength(before + 1)
    poll.resolve({ agents: [{ id: 'old' }] })
    await settle()
    await vi.advanceTimersByTimeAsync(15_000)
    expect(calls('/v1/a2a/list')).toHaveLength(before + 2)
  })

  it('重新生成后，迟到轮询不得关闭新码面板或写配对成功', async () => {
    await page.__onPairStartForTest()
    const poll = deferred<{ agents: Array<{ id: string, name?: string }> }>()
    api.mockResolvedValueOnce(poll.promise)
    const pending = page.__checkPairLandedForTest(new Set(['old']))
    await page.__onPairStartForTest()
    poll.resolve({ agents: [{ id: 'old' }, { id: 'late', name: '迟到邻居' }] })
    await pending
    expect(el['fd-pair-panel'].hidden).toBe(false)
    expect(el['fd-pair-panel'].innerHTML).toContain('222222')
    expect(el['fd-pair-note'].textContent).not.toContain('迟到邻居')
    expect(vi.getTimerCount()).toBe(2)
  })

  it('停止计时器也作废正在读取的配对轮询', async () => {
    await page.__onPairStartForTest()
    const poll = deferred<{ agents: Array<{ id: string, name: string }> }>()
    api.mockResolvedValueOnce(poll.promise)
    const pending = page.__checkPairLandedForTest(new Set(['old']))
    page.__stopPairTimersForTest()
    poll.resolve({ agents: [{ id: 'late', name: '停后返回' }] })
    await pending
    expect(el['fd-pair-panel'].hidden).toBe(false)
    expect(el['fd-pair-note'].textContent).not.toContain('停后返回')
    expect(vi.getTimerCount()).toBe(0)
  })

  it('离页后清理倒计时和轮询', async () => {
    await page.__onPairStartForTest()
    expect(vi.getTimerCount()).toBe(2)
    page.deactivateA2AAgentsTab()
    expect(vi.getTimerCount()).toBe(0)
    expect(el['fd-pair-panel'].hidden).toBe(true)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(calls('/v1/a2a/list')).toHaveLength(1)
  })

  it('离页后迟到的快照不得继续生成配对码', async () => {
    const snapshot = deferred<{ agents: Array<{ id: string }> }>()
    api.mockResolvedValueOnce(snapshot.promise)
    const pending = page.__onPairStartForTest()
    page.deactivateA2AAgentsTab()
    snapshot.resolve({ agents: [] })
    await pending
    expect(calls('/v1/pair/start')).toHaveLength(0)
    expect(el['fd-pair-panel'].hidden).toBe(true)
  })

  it('重进后旧finally不得解除新一轮接受的busy或覆盖新状态', async () => {
    const oldResult = deferred<{ ok: boolean, peer: { name: string } }>()
    const newResult = deferred<{ ok: boolean, reason: string }>()
    const normal = api.getMockImplementation()!
    api.mockImplementation((method, path, body) => path === '/v1/pair/accept'
      ? (body?.code === '123456' ? oldResult.promise : newResult.promise) : normal(method, path, body))
    el['fd-pair-code'].value = '123456'
    const oldPending = page.__onPairAcceptForTest()
    page.deactivateA2AAgentsTab()
    await page.refresh()
    el['fd-pair-code'].value = '654321'
    const newPending = page.__onPairAcceptForTest()
    oldResult.resolve({ ok: true, peer: { name: '上一页朋友' } })
    await oldPending
    expect(el['fd-pair-accept'].disabled).toBe(true)
    expect(el['fd-pair-accept'].textContent).toBe('配对中…')
    expect(el['fd-pair-code'].value).toBe('654321')
    expect(el['fd-pair-note'].textContent).not.toContain('上一页朋友')
    newResult.resolve({ ok: false, reason: 'expired_or_wrong' })
    await newPending
    expect(el['fd-pair-accept'].disabled).toBe(false)
  })

  it('倒计时过期后迟到轮询不得盖掉过期提示', async () => {
    await page.__onPairStartForTest()
    const poll = deferred<{ agents: Array<{ id: string, name: string }> }>()
    api.mockResolvedValueOnce(poll.promise)
    const pending = page.__checkPairLandedForTest(new Set(['old']))
    await vi.advanceTimersByTimeAsync(600_000)
    expect(el['fd-pair-note'].textContent).toContain('已过期')
    poll.resolve({ agents: [{ id: 'late', name: '过期后返回' }] })
    await pending
    expect(el['fd-pair-note'].textContent).toContain('已过期')
    expect(el['fd-pair-panel'].hidden).toBe(true)
  })
})

describe('觅食管理动作的页面、实体与弹层所有权', () => {
  let win: Window
  let page: typeof import('./a2a-agents.js')
  let call: ReturnType<typeof vi.mocked<typeof invokeApi>>
  const wait = async () => { for (let i=0;i<30;i++) await Promise.resolve() }
  const pending = () => { let resolve!: (value: unknown) => void; const promise = new Promise<unknown>(r=>{resolve=r}); return {promise,resolve} }
  const q = <T extends TestElement = TestHTMLElement>(selector: string) => win.document.querySelector<T>(selector)!
  const press = (action: string, id='alpha') => q<TestHTMLButtonElement>(`#a2a-agents-list [data-action="${action}"][data-id="${id}"]`).click()
  const basic = async (_method: string, path: string): Promise<unknown> => {
    if(path==='/v1/a2a/list')return {agents:[{id:'alpha',name:'Alpha',url:'https://a.test'},{id:'beta',name:'Beta',url:'https://b.test'}]}
    if(path==='/v1/social/inbound')return {enabled:false}
    if(path==='/v1/a2a/info')return {enabled:true,base_url:'https://home.test'}
    if(path==='/v1/health')return {subsystems:[]}
    if(path==='/v1/journal')return {items:[]}
    if(path==='/v1/social/relationships')return {relationships:[]}
    return {ok:true}
  }
  beforeEach(async()=>{
    vi.resetModules()
    win=new Window({url:'http://localhost/'})
    for(const name of ['window','document','HTMLElement','HTMLButtonElement','HTMLInputElement','HTMLFormElement','HTMLDialogElement','Node','Event'] as const)vi.stubGlobal(name,name==='window'?win:win[name])
    vi.stubGlobal('confirm',()=>true)
    ;(win.HTMLDialogElement.prototype as any).showModal=function(){this.open=true}
    ;(win.HTMLDialogElement.prototype as any).close=function(){this.open=false}
    win.document.body.innerHTML=`<article class="dash-pane" data-pane="a2a-agents"><span id="fd-hero-status"></span><span id="fd-peers-count"></span><span id="fd-peers"></span><div id="fd-social-note"></div><button id="fd-inbound-toggle"></button><div id="fd-inbound-note"></div><div id="a2a-server-banner"></div><ul id="a2a-agents-list"></ul><button id="a2a-add-btn"></button><div id="fd-catch"></div><span id="fd-catch-count"></span><div id="fd-people"></div><span id="fd-people-count"></span></article>
      <aside id="a2a-activity-drawer" hidden><h3 id="a2a-activity-title"></h3><ul id="a2a-activity-list"></ul><button id="a2a-activity-close"></button></aside>
      <dialog id="a2a-test-modal"><h3 id="a2a-test-title"></h3><input id="a2a-test-text"><div id="a2a-test-result"></div><button id="a2a-test-inbound"></button><button id="a2a-test-outbound"></button><button id="a2a-test-close"></button><button id="a2a-test-modal-close"></button></dialog>
      <dialog id="a2a-add-modal"><form id="a2a-add-form"><input name="url"><button type="submit">预览</button></form><section id="a2a-add-preview" hidden><h4 id="a2a-preview-name"></h4><p id="a2a-preview-description"></p><ul id="a2a-preview-capabilities"></ul><input name="id"><input name="outbound_key"><button id="a2a-install-confirm"></button><button id="a2a-install-cancel"></button></section><section id="a2a-add-success" hidden><pre id="a2a-add-curl"></pre><button id="a2a-add-close"></button></section><button id="a2a-add-modal-close"></button></dialog>`
    page=await import('./a2a-agents.js')
    call=vi.mocked((await import('../api.js')).invokeApi)
    call.mockReset().mockImplementation((method,path)=>basic(method,path))
    await page.initA2AAgentsTab()
  })
  afterEach(async()=>{page.deactivateA2AAgentsTab();await win.happyDOM.abort();vi.unstubAllGlobals()})

  it.each(['pause','remove'])('离页后迟到 %s 不重新激活觅食或刷新隐藏页面',async action=>{
    const post=pending();const path=`/v1/a2a/${action}`
    call.mockImplementation((method,route)=>route===path?post.promise:basic(method,route))
    press(action);await wait();page.deactivateA2AAgentsTab();q<TestHTMLElement>('.dash-pane').hidden=true
    q('#fd-hero-status').textContent='离页后的当前状态';call.mockClear()
    post.resolve({ok:true});await wait()
    expect(call.mock.calls.some(c=>c[0]==='GET')).toBe(false)
    expect(q('#fd-hero-status').textContent).toBe('离页后的当前状态')
  })
  it('同一朋友的暂停请求未结束时只能提交一次',async()=>{
    const post=pending();call.mockImplementation((method,path)=>path==='/v1/a2a/pause'?post.promise:basic(method,path))
    press('pause');press('pause');await wait();const count=call.mock.calls.filter(c=>c[1]==='/v1/a2a/pause').length
    post.resolve({ok:true});await wait();expect(count).toBe(1)
  })
  it('入站开关的请求未结束时只能提交一次',async()=>{
    const post=pending();call.mockImplementation((method,path)=>method==='POST'&&path==='/v1/social/inbound'?post.promise:basic(method,path))
    const first=page.__onInboundToggleForTest();const second=page.__onInboundToggleForTest();await wait();const count=call.mock.calls.filter(c=>c[0]==='POST'&&c[1]==='/v1/social/inbound').length
    post.resolve({enabled:true});await Promise.all([first,second]);expect(count).toBe(1)
  })
  it('跨页的旧入站响应不能覆盖重入后读出的开关状态',async()=>{
    const post=pending();call.mockImplementation((method,path)=>method==='POST'&&path==='/v1/social/inbound'?post.promise:basic(method,path))
    const old=page.__onInboundToggleForTest();page.deactivateA2AAgentsTab();await page.refresh()
    expect(q('#fd-inbound-toggle').getAttribute('aria-checked')).toBe('false')
    post.resolve({enabled:true});await old
    expect(q('#fd-inbound-toggle').getAttribute('aria-checked')).toBe('false')
  })
  it('往来先打开甲后打开乙，甲的迟到内容不能写到乙的标题下',async()=>{
    const old=pending();call.mockImplementation((method,path)=>path.includes('/activity?agent_id=alpha')?old.promise:path.includes('/activity?agent_id=beta')?Promise.resolve({events:[{ts:'2026-10-03',direction:'in',status:'ok',text:'乙的往来'}]}):basic(method,path))
    press('activity','alpha');await wait();press('activity','beta');await wait();old.resolve({events:[{ts:'2026-10-03',direction:'in',status:'ok',text:'甲的迟到往来'}]});await wait()
    expect(q('#a2a-activity-title').textContent).toContain('beta')
    expect(q('#a2a-activity-list').textContent).toContain('乙的往来')
    expect(q('#a2a-activity-list').textContent).not.toContain('甲的迟到往来')
  })
  it('旧测试关闭重开后完成不能刷新页面或污染新朋友测试结果',async()=>{
    const old=pending();call.mockImplementation((method,path)=>path==='/v1/a2a/test'?old.promise:basic(method,path))
    press('test','alpha');q<TestHTMLButtonElement>('#a2a-test-outbound').click();await wait();q<TestHTMLButtonElement>('#a2a-test-close').click();press('test','beta');call.mockClear()
    old.resolve({ok:true,direction:'out',http_status:200});await wait()
    expect(q('#a2a-test-title').textContent).toContain('beta')
    expect(q('#a2a-test-result').textContent).toBe('')
    expect(call.mock.calls.some(c=>c[0]==='GET')).toBe(false)
  })
  it('测试请求未结束时重复点击不会再次发测试消息',async()=>{
    const old=pending();call.mockImplementation((method,path)=>path==='/v1/a2a/test'?old.promise:basic(method,path))
    press('test');q<TestHTMLButtonElement>('#a2a-test-outbound').click();q<TestHTMLButtonElement>('#a2a-test-outbound').click();await wait();const count=call.mock.calls.filter(c=>c[1]==='/v1/a2a/test').length
    old.resolve({ok:true,direction:'out'});await wait();expect(count).toBe(1)
  })
  it('关闭重开手动连接后，旧预览不能把当前朋友换成旧朋友',async()=>{
    const old=pending();call.mockImplementation((method,path,body)=>path==='/v1/a2a/preview'?(body?.url==='https://alpha.test'?old.promise:Promise.resolve({name:'Beta',description:'当前朋友',capabilities:[]})):basic(method,path))
    const preview=(url:string)=>{q<TestHTMLInputElement>('#a2a-add-form input').value=url;q<TestHTMLFormElement>('#a2a-add-form').dispatchEvent(new win.Event('submit',{bubbles:true,cancelable:true}))}
    q<TestHTMLButtonElement>('#a2a-add-btn').click();preview('https://alpha.test');await wait();q<TestHTMLButtonElement>('#a2a-add-modal-close').click();q<TestHTMLButtonElement>('#a2a-add-btn').click();preview('https://beta.test');await wait()
    old.resolve({name:'Alpha',description:'迟到旧朋友',capabilities:[]});await wait()
    expect(q('#a2a-preview-name').textContent).toBe('Beta')
    expect(q<TestHTMLInputElement>('#a2a-add-preview input[name="id"]').value).toBe('beta')
  })
  it('旧安装关闭重开后成功，不能隐藏当前朋友预览或展示旧钥匙',async()=>{
    const old=pending();call.mockImplementation((method,path,body)=>path==='/v1/a2a/preview'?Promise.resolve({name:body?.url==='https://alpha.test'?'Alpha':'Beta',description:'朋友',capabilities:[]}):path==='/v1/a2a/install'?old.promise:basic(method,path))
    const preview=async(url:string)=>{q<TestHTMLButtonElement>('#a2a-add-btn').click();q<TestHTMLInputElement>('#a2a-add-form input').value=url;q<TestHTMLFormElement>('#a2a-add-form').dispatchEvent(new win.Event('submit',{bubbles:true,cancelable:true}));await wait()}
    await preview('https://alpha.test');q<TestHTMLButtonElement>('#a2a-install-confirm').click();await wait();q<TestHTMLButtonElement>('#a2a-add-modal-close').click();await preview('https://beta.test');old.resolve({ok:true,inbound_api_key:'old-demo-key'});await wait()
    expect(q('#a2a-preview-name').textContent).toBe('Beta')
    expect(q<TestHTMLElement>('#a2a-add-preview').hidden).toBe(false)
    expect(q<TestHTMLElement>('#a2a-add-success').hidden).toBe(true)
    expect(q('#a2a-add-curl').textContent).not.toContain('old-demo-key')
  })
})
