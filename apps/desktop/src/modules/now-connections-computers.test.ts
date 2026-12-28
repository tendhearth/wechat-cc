// @vitest-environment happy-dom
// /v1/connections 的 home 永远是本机，包括在手上。
import { describe, it, expect, vi } from 'vitest'
import { computerRows, connectionsView, mountNowConnections as mountConnections } from './now-connections.js'
import { deskSituation } from './desk-page.js'
import { nowStatusLine } from './now-home.js'

const NOW = new Date(2026, 11, 6, 12).getTime()
const mountNowConnections = (o: Parameters<typeof mountConnections>[0]) => mountConnections({ ...o, call: (method, path, body) => path === '/v1/checkup' ? Promise.resolve({ target: {}, profile: null, attempt: null, periodicProbe: false, suspectedChanged: false }) : body === undefined ? o.call(method, path) : o.call(method, path, body) })
const home = { id: 'home', label: 'Mac', online: true, since: null, version: '1.8.14' }
const snap = (computers: unknown[]) => ({ generatedAt: NOW, sources: [], computers, recent: [], outputs: [] })
const studio = { id: 'hand:1', label: '书房台式机', online: true, since: null, version: null }
const unnamed = { id: 'hand:2', label: '', online: false, since: null, version: null }

describe('computerRows', () => {
  it('只有一台 ⇒ 家里的电脑', () => {
    expect(computerRows(connectionsView(snap([home]) as never).computers)).toEqual([
      { id: 'home', kind: '家里的电脑', name: 'Mac', state: '在线', dot: null, remote: false },
    ])
    expect(computerRows([])).toEqual([])
  })
  it('只有一台但不在线 / stale ⇒ 状态照旧', () => {
    const off = connectionsView(snap([{ ...home, online: false }]) as never).computers
    expect(computerRows(off)).toEqual([{ id: 'home', kind: '家里的电脑', name: 'Mac', state: '不在线', dot: null, remote: false }])
    expect(computerRows(off, { stale: true })[0]!.state).toBe('上次所知')
  })
  it('家里的排第一，远程的标「手」，没名字写编号', () => {
    const v = connectionsView(snap([studio, home, unnamed]) as never)
    expect(computerRows(v.computers)).toEqual([
      { id: 'home', kind: '家里的电脑', name: 'Mac', state: '在线', dot: 'ok', remote: false },
      { id: 'hand:1', kind: '手', name: '书房台式机', state: '在线', dot: 'ok', remote: true },
      { id: 'hand:2', kind: '手', name: '2', state: '不在线', dot: 'bad', remote: true },
    ])
    expect(computerRows(v.computers.slice(0, 1))[0]?.kind).toBe('手')
  })
  it('多台 + stale ⇒ 点全灰,状态只说「上次所知」', () => {
    const v = connectionsView(snap([home, studio, unnamed]) as never, { stale: true })
    const rows = computerRows(v.computers, { stale: true })
    expect(v.computers.map(r => r.dot)).toEqual(['unknown', 'unknown', 'unknown'])
    expect(rows.map(r => r.dot)).toEqual(['unknown', 'unknown', 'unknown'])
    expect(rows.map(r => r.state)).toEqual(['上次所知', '上次所知', '上次所知'])
  })
})

describe('mountNowConnections:电脑那几行', () => {
  it('单台用身体亮的图标，没有点、没有 data-computer-id', async () => {
    const h = document.createElement('div')
    await mountNowConnections({ host: h, call: vi.fn().mockResolvedValue(snap([home])), now: () => NOW }).refresh()
    const rows = h.querySelectorAll('.nc-computer')
    expect(rows).toHaveLength(1)
    expect(rows[0]!.textContent).toBe('家里的电脑Mac在线')
    expect(rows[0]!.querySelector('svg.cc-home[aria-hidden=true]')).not.toBeNull()
    expect(rows[0]!.querySelector('.dot')).toBeNull()
    expect(rows[0]!.hasAttribute('data-computer-id')).toBe(false)
    expect(h.querySelector('.nc-computer-remote')).toBeNull()
  })

  it('家里每只手一行，图标在名字前，名字只当文字', async () => {
    const h = document.createElement('div')
    const evil = { id: 'hand:x', label: '<img src=x onerror=alert(1)>', online: true, since: null, version: null }
    await mountNowConnections({ host: h, call: vi.fn().mockResolvedValue(snap([studio, home, unnamed, evil])), now: () => NOW }).refresh()
    const rows = [...h.querySelectorAll('.nc-computer')] as HTMLElement[]
    expect(rows.map(r => r.textContent)).toEqual([
      '家里的电脑Mac在线', '手书房台式机在线', '手2不在线', '手<img src=x onerror=alert(1)>在线',
    ])
    expect(rows.map(r => r.dataset.computerId)).toEqual(['home', 'hand:1', 'hand:2', 'hand:x'])
    expect(rows.map(r => r.querySelector('svg')?.getAttribute('class'))).toEqual(['hg-icon cc-home', 'hg-icon cc-hand', 'hg-icon cc-hand', 'hg-icon cc-hand'])
    expect(h.querySelectorAll('.nc-computer-remote')).toHaveLength(3)
    expect(h.querySelector('.nc-computer img')).toBeNull()
    expect(rows[1]!.querySelector('.nc-value')!.getAttribute('title')).toBe('书房台式机')
    expect([...rows[2]!.children].map(c => c.className)).toEqual(['nc-overview-label', 'nc-icon', 'nc-value', 'dot bad', 'nc-detail'])
    expect(h.querySelectorAll('.nc-computer .dot.ok + .nc-detail')).toHaveLength(3)
  })

  it('多台、读失败后 ⇒ 只说「上次所知」,不再有绿点', async () => {
    const h = document.createElement('div')
    const call = vi.fn().mockResolvedValueOnce(snap([home, studio])).mockRejectedValueOnce(new Error('down'))
    const c = mountNowConnections({ host: h, call, now: () => NOW })
    await c.refresh()
    expect([...h.querySelectorAll('.nc-computer .nc-detail')].map(n => n.textContent)).toEqual(['在线', '在线'])
    await c.refresh()
    const rows = [...h.querySelectorAll('.nc-computer')]
    expect(rows.map(r => r.querySelector('.nc-detail')!.textContent)).toEqual(['上次所知', '上次所知'])
    expect(h.querySelectorAll('.nc-computer .dot.ok')).toHaveLength(0)
    expect(h.querySelectorAll('.nc-computer .dot.unknown + .nc-detail')).toHaveLength(2)
    expect(h.querySelectorAll('.nc-computer .nc-icon')).toHaveLength(2)
  })

  it('手上只把本机名写在「这台」，显示本机默认模型，任务变化不等下次连接刷新', async () => {
    const h = document.createElement('div')
    const openModel = vi.fn()
    const call = vi.fn().mockResolvedValue({ ...snap([home, studio]), brain: { provider: 'codex', name: 'Codex', model: 'chat' } })
    const ui = mountNowConnections({ host: h, call, openModel })
    const provider = { provider: 'codex', model: 'local', ok: true }
    ui.setStatus({ hand: true, text: deskSituation(0, 0), provider })
    await ui.open()
    expect(h.querySelector('.nc-title')?.textContent).toBe('这台是 CC 的手')
    expect(h.querySelector('.nc-header svg.cc-hand[width="20"][aria-hidden=true]')).not.toBeNull()
    expect([...h.querySelectorAll('.nc-overview-row')].map(row => row.textContent)).toEqual(['这台Mac', '家里的电脑', '这台接活时用Codex · local换'])
    expect(h.querySelector('.nc-computer .cc-hand')).not.toBeNull()
    expect(h.querySelector('.nc-computer-remote .cc-home')).not.toBeNull()
    expect(h.querySelector('.nc-computer .dot')).toBeNull()
    expect(h.querySelector('.nc-computer .nc-detail')).toBeNull()
    expect(h.querySelector('.nc-needs-you')).toBeNull()
    const change = h.querySelector<HTMLButtonElement>('.nc-brain button')!
    ui.setStatus({ hand: true, text: deskSituation(0, 1), provider: { ...provider } })
    expect(h.querySelector('.nc-status')?.textContent).toBe('一件在做。')
    expect(h.querySelector('.nc-brain button')).toBe(change)
    expect(call).toHaveBeenCalledTimes(1)
    change.click()
    expect(openModel).toHaveBeenCalledWith('codex', 'default')
  })

  it('手上默认模型更新时保留焦点，读不到模型时移到体检', async () => {
    const h = document.createElement('div')
    document.body.append(h)
    const data = { ...snap([home]), brain: { provider: 'claude', name: 'Claude', model: null } }
    const ui = mountNowConnections({ host: h, call: vi.fn().mockResolvedValue(data), openModel: vi.fn() })
    const state = { hand: true, text: deskSituation(0, 1) }
    const provider = { provider: 'claude', ok: true }
    try {
      ui.setStatus({ ...state, provider })
      await ui.open()
      expect(h.querySelector('.nc-brain .nc-value')?.textContent).toBe('Claude 默认模型')
      h.querySelector<HTMLButtonElement>('.nc-brain button')!.focus()
      ui.setStatus({ ...state, provider: { ...provider, model: 'new' } })
      expect(h.querySelector('.nc-brain .nc-value')?.textContent).toBe('Claude · new')
      expect(document.activeElement).toBe(h.querySelector('.nc-brain button'))
      ui.setStatus({ ...state, provider: { ...provider, ok: false } })
      expect(h.querySelector('.nc-brain')).toBeNull()
      expect(document.activeElement).toBe(h.querySelector('.nc-checkup summary'))
    } finally { ui.destroy(); h.remove() }
  })

  it('手上空闲但有连接问题，问题紧跟头部，不能让人以为没有事要管', async () => {
    const h = document.createElement('div')
    const data = { ...snap([home]), capabilities: [{ id: 'terminal', name: '终端', state: 'needs_you', reason: '需要确认' }] }
    const call = vi.fn().mockResolvedValueOnce(data).mockRejectedValueOnce(new Error('down'))
    const situation = { text: deskSituation(0, 0), stale: false, idle: true }
    const ui = mountNowConnections({ host: h, call, onSummary: needsYou => {
      const line = nowStatusLine({ alive: true }, { presence: 'ok' }, situation, needsYou)
      ui.setStatus({ hand: true, text: line.panelText ?? line.text })
    } })
    ui.setStatus({ hand: true, text: situation.text })
    await ui.refresh()
    expect(h.querySelector('.nc-status')?.textContent).toBe('')
    expect(h.textContent).not.toContain('没有要你管的')
    expect(h.querySelector('.nc-header + .nc-facts > .nc-needs-you:first-child > summary')?.textContent).toBe('1 个连接问题')
    expect(h.querySelector('.nc-needs-you + .nc-computer')?.textContent).toBe('这台Mac')
    expect(h.querySelector('.nc-actions .nc-diagnostics')?.textContent).not.toContain('需要确认')
    await ui.refresh()
    expect(h.querySelector('.nc-status')?.textContent).toBe('都安静，没有要你管的。')
    expect(h.querySelector('.nc-needs-you')).toBeNull()
  })

  it('家里的电脑只用手上报的状态，过期、读失败和旧后台都不画点', async () => {
    const host = document.createElement('div')
    const onSummary = vi.fn()
    const data = { ...snap([home]), homeConnection: 'connected', capabilities: [
      { state: 'needs_you' }, { state: 'fallback' }, { state: 'needs_you' },
    ] }
    let t = NOW
    const call = vi.fn().mockResolvedValueOnce(data)
      .mockResolvedValueOnce({ ...data, homeConnection: 'disconnected' })
      .mockRejectedValueOnce(new Error('down'))
      .mockResolvedValueOnce({ ...snap([home]), homeConnection: 'unknown' })
      .mockResolvedValueOnce(snap([home]))
    const ui = mountNowConnections({ host, call, onSummary, now: () => t })
    ui.setStatus({ hand: true, text: '一件在做。' })
    const remote = () => host.querySelector('.nc-computer-remote')!
    await ui.refresh()
    expect(onSummary).toHaveBeenLastCalledWith(2, 'connected')
    expect(host.querySelector('.nc-status')?.textContent).toBe('一件在做。')
    expect(host.querySelector('.nc-needs-you summary')?.textContent).toBe('2 个连接问题')
    expect(host.querySelector('.nc-computer:first-of-type .dot')).toBeNull()
    expect(remote().querySelector('.dot.ok + .nc-detail')?.textContent).toBe('连着')
    t += 31_000
    const opening = ui.open()
    expect(onSummary).toHaveBeenLastCalledWith(0, 'unknown')
    expect(remote().textContent).toBe('家里的电脑')
    expect(remote().querySelector('.dot')).toBeNull()
    await opening
    expect(onSummary).toHaveBeenLastCalledWith(2, 'disconnected')
    expect(remote().querySelector('.dot.bad + .nc-detail')?.textContent).toBe('连不上')
    for (const expected of ['unknown', 'unknown', undefined]) {
      await ui.refresh()
      expect(onSummary).toHaveBeenLastCalledWith(0, expected)
      expect(remote().querySelector('svg.cc-home')).not.toBeNull()
      expect(remote().querySelector('.dot, .nc-detail')).toBeNull()
      expect(remote().textContent).toBe('家里的电脑')
    }
  })

  it('收起时只轮询一份连接数据，任务和角色更新不额外读取', async () => {
    vi.useFakeTimers()
    const host = document.createElement('div')
    const call = vi.fn().mockResolvedValueOnce({ ...snap([home]), capabilities: [{ state: 'needs_you' }] })
      .mockResolvedValueOnce(snap([home]))
    const onSummary = vi.fn()
    const ui = mountConnections({ host, call, onSummary })
    try {
      ui.start()
      ui.start()
      await vi.advanceTimersByTimeAsync(0)
      expect(onSummary).toHaveBeenLastCalledWith(1, undefined)
      ui.setStatus({ hand: true, text: '一件在做。' })
      await vi.advanceTimersByTimeAsync(15_000)
      expect(onSummary).toHaveBeenLastCalledWith(0, undefined)
      ui.stop()
      await vi.advanceTimersByTimeAsync(30_000)
      expect(call.mock.calls).toEqual([['GET', '/v1/connections'], ['GET', '/v1/connections']])
    } finally { ui.destroy(); vi.useRealTimers() }
  })

  it('面板打开后，慢请求不会被轮询覆盖，等到快照过期就撤下旧计数和绿点', async () => {
    vi.useFakeTimers()
    const host = document.createElement('div')
    const onSummary = vi.fn()
    let finish!: (data: unknown) => void
    const call = vi.fn()
      .mockResolvedValueOnce({ ...snap([home]), homeConnection: 'connected', capabilities: [{ state: 'needs_you' }] })
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    const ui = mountNowConnections({ host, call, onSummary })
    try {
      ui.setStatus({ hand: true, text: '一件在做。' })
      ui.start()
      await vi.advanceTimersByTimeAsync(14_000)
      expect(onSummary).toHaveBeenLastCalledWith(1, 'connected')
      const opening = ui.open()
      await vi.advanceTimersByTimeAsync(16_000)
      expect(call).toHaveBeenCalledTimes(2)
      expect(onSummary).toHaveBeenLastCalledWith(0, 'unknown')
      expect(host.querySelector('.nc-needs-you, .nc-computer .dot')).toBeNull()
      finish({ ...snap([home]), homeConnection: 'disconnected' })
      await opening
      expect(onSummary).toHaveBeenLastCalledWith(0, 'disconnected')
    } finally { ui.destroy(); vi.useRealTimers() }
  })

  it('手上拿不到名字和连接数据时不写推测值，不回退到主人对话模型', async () => {
    const h = document.createElement('div')
    const call = vi.fn().mockRejectedValueOnce(new Error('unavailable')).mockResolvedValueOnce({
      ...snap([{ ...home, label: '' }]), brain: { provider: 'claude', name: 'Claude', model: null },
    })
    const ui = mountNowConnections({ host: h, call })
    ui.setStatus({ hand: true, text: '正在连接…' })
    await ui.open()
    expect(h.querySelector('.nc-headline')?.textContent).toBe('暂时不知道连接情况')
    expect(h.querySelector('.nc-overview-row')?.textContent).toBe('家里的电脑')
    await ui.refresh()
    expect(h.querySelector('.nc-title')?.textContent).toBe('这台是 CC 的手')
    expect([...h.querySelectorAll('.nc-overview-row')].map(row => row.textContent)).toEqual(['家里的电脑'])
    expect(h.querySelector('.nc-computer .cc-home')).not.toBeNull()
    expect(h.querySelector('.nc-computer .dot')).toBeNull()
    expect(h.textContent).not.toMatch(/在线|连不上|连着|默认模型/)
  })

  it('手里展示 homeEntry 三态，家里可按每台手切换「这是我用的电脑」并提示离线清缓存', async () => {
    const h = document.createElement('div')
    const call = vi.fn(async (method: string, path: string, body?: unknown) => {
      if (path === '/v1/hands/own' && method === 'POST') return { ok: true, id: (body as { id: string }).id, active: (body as { active: boolean }).active, online: false }
      return {
        ...snap([
          { id: 'home', label: '家里的 Mac', online: true, since: null, version: '1.8.18' },
          { id: 'hand:h1', label: '笔记本', online: false, since: null, version: '1.8.18', own: true },
        ]),
      }
    })
    const ui = mountNowConnections({ host: h, call })
    await ui.open()
    const btn = h.querySelector('[data-connection-focus="own:h1"]') as HTMLButtonElement
    expect(btn).not.toBeNull()
    expect(btn.textContent).toBe('这是我用的电脑：开')
    btn.click()
    await Promise.resolve()
    await Promise.resolve()
    expect(call).toHaveBeenCalledWith('POST', '/v1/hands/own', { id: 'h1', active: false })
    expect(h.textContent).toContain('下次连上时清掉')

    const onSummary = vi.fn()
    const handUi = mountNowConnections({
      host: document.createElement('div'),
      call: async () => ({
        ...snap([{ id: 'home', label: '家里的 Mac', online: true, since: null, version: '1.8.18' }]),
        homeConnection: 'connected',
        homeEntry: 'not_own',
      }),
      onSummary,
    })
    handUi.setStatus({ hand: true, text: '等待连接' })
    await handUi.refresh()
    expect(onSummary).toHaveBeenLastCalledWith(0, 'connected', 'not_own')
  })
})
