// @vitest-environment happy-dom
import { readFileSync } from 'node:fs'
import { describe, it, expect, vi } from 'vitest'
import { connectionsView, mountNowConnections as mountConnections } from './now-connections.js'

// Existing fixtures belong to connections; checkup behavior has its own contract tests.
const mountNowConnections = (o: Parameters<typeof mountConnections>[0]) => mountConnections({ ...o, call: (method, path, body) => path === '/v1/checkup' ? Promise.resolve({ target: {}, profile: null, attempt: null, periodicProbe: false, suspectedChanged: false }) : body===undefined?o.call(method,path):o.call(method, path, body) })

const NOW = new Date(2026, 9, 1, 12).getTime()
type St = 'ready' | 'behind' | 'not_loaded' | 'unknown'
const src = (id: string, state: St, latestAt: number | null = null, kind = 'plugin') => ({ id, kind, name: id, state, latestAt, syncedAt: null })
const snap = (sources: any[], extra: any = {}) => ({ generatedAt: NOW, sources, computers: [{ id: 'home', label: 'Mac', online: true, since: new Date(2026, 8, 30, 9).getTime(), version: '1.7.1' }], recent: [], outputs: [], ...extra })

describe('connectionsView(与手机 /connections 同一套规则)', () => {
  it('颜色与文字;微信历史的日期是最新消息', () => {
    const v = connectionsView(snap([src('wechat_history', 'behind', new Date(2026, 8, 8, 12).getTime(), 'wechat_history'), src('wxsearch', 'ready'), src('wxmedia', 'not_loaded'), src('x', 'unknown'), src('kb', 'ready', new Date(2026, 8, 30, 9).getTime(), 'knowledge')]))
    expect(v.sources.map(s => [s.name, s.dot, s.label])).toEqual([
      ['微信聊天记录', 'warn', '有一阵没同步 · 最新消息 9月8日'], ['wxsearch', 'ok', '已连上'], ['wxmedia', 'bad', '没加载'], ['x', 'unknown', '不知道'], ['知识库', 'ok', '最新消息 9月30日'],
    ])
    expect(v.headline).toEqual({ dot: 'bad', text: '1 项没加载' })
  })
  it('插件有给人看的名字就用它,没有才用目录名', () => {
    const v = connectionsView(snap([{ ...src('plugin:wxsearch', 'ready'), name: 'wxsearch', label: '微信语义搜索' }, { ...src('plugin:plain', 'ready'), name: 'plain' }]))
    expect(v.sources.map(x => x.name)).toEqual(['微信语义搜索', 'plain'])
  })

  it('全绿才说都连着;有不知道 ⇒ 灰,绝不默认绿;没有来源也是灰', () => {
    expect(connectionsView(snap([src('a', 'ready')])).headline).toEqual({ dot: 'ok', text: '都连着' })
    expect(connectionsView(snap([src('a', 'ready'), src('b', 'unknown')])).headline).toEqual({ dot: 'unknown', text: '暂时不知道连接情况' })
    expect(connectionsView(snap([])).headline).toEqual({ dot: 'unknown', text: '暂时不知道连接情况' })
    expect(connectionsView(snap([src('a', 'behind'), src('b', 'behind'), src('c', 'unknown')])).headline).toEqual({ dot: 'warn', text: '2 项有点旧' })
  })
  it('「还在启动」只在 daemon 说 starting 时', () => {
    expect(connectionsView(snap([src('w', 'unknown')], { starting: true })).headline.text).toBe('电脑还在启动，暂时不知道')
    expect(connectionsView(snap([src('w', 'unknown')], { starting: false })).headline.text).toBe('暂时不知道连接情况')
  })
  it('电脑不在线并进最坏的严重度', () => {
    const off = { computers: [{ id: 'home', label: 'Mac', online: false, since: null, version: null }] }
    expect(connectionsView(snap([src('a', 'ready')], off)).headline).toEqual({ dot: 'bad', text: '1 台电脑不在线' })
    expect(connectionsView(snap([src('a', 'not_loaded')], off)).headline).toEqual({ dot: 'bad', text: '1 项没加载' })
    expect(connectionsView(snap([src('a', 'ready')], off)).computers[0]).toEqual({ id: 'home', label: 'Mac', dot: 'bad', detail: '不在线' })
  })
  it('电脑、最近、成果;stale ⇒ 所有点变灰、电脑不说「在线」', () => {
    const s = snap([src('a', 'ready')], {
      recent: [{ matterId: 'm1', title: '作品集', phase: 'working', at: new Date(2026, 8, 29, 9).getTime() }],
      outputs: [{ matterId: 'm1', name: 'a.png', mime: 'image/png', at: new Date(2026, 8, 28, 9).getTime() }],
    })
    const v = connectionsView(s)
    expect(v.computers[0]).toEqual({ id: 'home', label: 'Mac', dot: 'ok', detail: '在线 · 自 9月30日' })
    expect(v.recent).toEqual([{ matterId: 'm1', title: '作品集', when: '9月29日' }])
    expect(v.outputs).toEqual([{ matterId: 'm1', name: 'a.png', when: '9月28日' }])
    const st = connectionsView(s, { stale: true })
    expect(st.headline.text).toBe('连接情况暂时未更新')
    expect([st.headline.dot, ...st.sources.map(x => x.dot), ...st.computers.map(x => x.dot)]).toEqual(['unknown', 'unknown', 'unknown'])
    expect(st.computers[0]!.detail).toBe('上次连上时在线')
  })
})

describe('mountNowConnections', () => {
  const host = () => { document.body.innerHTML = '<div id="h"></div>'; return document.getElementById('h') as HTMLElement }
  it('还没拿到数据 ⇒ 灰点 + 不知道', async () => {
    const h = host(); const c = mountNowConnections({ host: h, call: vi.fn().mockRejectedValue(new Error('x')), now: () => NOW })
    await c.refresh()
    expect(h.querySelector('.nc-headline .dot')!.className).toContain('unknown')
    expect(h.querySelector('.nc-headline')!.textContent).toContain('暂时不知道连接情况')
    expect(h.querySelector('.dot.ok')).toBeNull()
  })
  it('拿到数据 ⇒ 每个来源一行;读失败后保留上次所知但不再有绿点', async () => {
    const h = host()
    const call = vi.fn().mockResolvedValueOnce(snap([src('wechat_history', 'ready', new Date(2026, 8, 30, 9).getTime(), 'wechat_history'), src('<b>x</b>', 'ready')])).mockRejectedValueOnce(new Error('down'))
    const c = mountNowConnections({ host: h, call, now: () => NOW })
    await c.refresh()
    expect(call).toHaveBeenCalledWith('GET', '/v1/connections')
    expect(h.querySelectorAll('.nc-source')).toHaveLength(2)
    expect(h.textContent).toContain('微信聊天记录')
    expect(h.textContent).toContain('最新消息 9月30日')
    expect(h.querySelector('b')).toBeNull()
    expect(h.querySelectorAll('.dot.ok').length).toBeGreaterThan(0)
    await c.refresh()
    expect(h.querySelectorAll('.dot.ok')).toHaveLength(0)
    expect(h.querySelector('.nc-stale')!.textContent).toContain('12:00')
    expect(h.querySelector('.nc-headline-text')!.textContent).toBe('连接情况暂时未更新')
    expect(h.textContent).toContain('微信聊天记录')
  })
  it('重新打开时上次拉取超过 30 秒 ⇒ 先压灰(不显示旧的绿),拉到新的再按真数据(终审 M2)', async () => {
    const h = host()
    let t = NOW
    let release: (v: unknown) => void = () => {}
    const call = vi.fn()
      .mockResolvedValueOnce(snap([src('a', 'ready')]))
      .mockImplementationOnce(() => new Promise(r => { release = r }))
      .mockResolvedValueOnce(snap([src('a', 'ready')]))
    const c = mountNowConnections({ host: h, call, now: () => t })
    await c.open()
    expect(h.querySelectorAll('.dot.ok').length).toBeGreaterThan(0)
    t = NOW + 31_000
    const pending = c.open()
    expect(h.querySelectorAll('.dot.ok')).toHaveLength(0)
    expect(h.querySelector('.nc-stale')!.textContent).toContain('正在更新')
    release(snap([src('a', 'ready')]))
    await pending
    expect(h.querySelectorAll('.dot.ok').length).toBeGreaterThan(0)
    expect(h.querySelector('.nc-stale')).toBeNull()
    // 30 秒内再打开:直接按刚拿到的显示
    t = NOW + 40_000
    const again = c.open()
    expect(h.querySelectorAll('.dot.ok').length).toBeGreaterThan(0)
    await again
  })
})

describe('capabilities (2026-10-06)', () => {
  it('needs_you leads the headline; actions only on problem rows; stale greys them', async () => {
    const { connectionsView } = await import('./now-connections.js')
    const s = { generatedAt: 1, sources: [{ id: 'k', kind: 'knowledge', name: 'k', state: 'ready', latestAt: null, syncedAt: null }], computers: [{ id: 'home', label: 'Mac', online: true, since: null, version: null }], recent: [], outputs: [],
      capabilities: [
        { id: 'disk', name: '完全磁盘访问', state: 'needs_you', code: 'disk.denied', reason: '没有完全磁盘访问', action: { label: '打开系统设置', where: 'settings', url: 'x-apple.systempreferences:x' } },
        { id: 'knowledge', name: '知识库', state: 'fallback', code: 'knowledge.fell_back', reason: '退回了 Python' },
        { id: 'brain', name: '大脑', state: 'ok', code: 'brain.ok', reason: '在用 Claude。', action: { label: 'x', where: 'settings' } },
      ] } as never
    const v = connectionsView(s)
    expect(v.headline).toEqual({ dot: 'bad', text: '1 个连接问题' })
    expect(v.capabilities.map((c: { dot: string }) => c.dot)).toEqual(['bad', 'warn', 'ok'])
    expect(v.capabilities[0]!.action).toMatchObject({ url: 'x-apple.systempreferences:x' })
    expect(v.capabilities[2]!.action).toBeNull()
    expect(connectionsView(s, { stale: true }).capabilities.every((c: { dot: string }) => c.dot === 'unknown')).toBe(true)
  })
  it('fallback only ⇒ yellow headline; old daemon without capabilities unchanged', async () => {
    const { connectionsView } = await import('./now-connections.js')
    const base = { generatedAt: 1, sources: [], computers: [{ id: 'home', label: 'Mac', online: true, since: null, version: null }], recent: [], outputs: [] }
    expect(connectionsView({ ...base, capabilities: [{ id: 'memory', name: '记忆整理', state: 'fallback', code: 'memory.failing', reason: 'x' }] } as never).headline).toEqual({ dot: 'warn', text: '1 项在凑合着用' })
    expect(connectionsView(base as never).capabilities).toEqual([])
  })
  it('去桌面 / 设置做的动作是按钮,点了交给宿主带过去;宿主认不出 ⇒ 变回提示;在微信里做的照旧只是提示', async () => {
    document.body.innerHTML = '<div id="h"></div>'; const h = document.getElementById('h') as HTMLElement
    const openPlace = vi.fn((id: string) => id !== 'guard')
    await mountNowConnections({ host: h, now: () => NOW, openPlace, call: vi.fn().mockResolvedValue(snap([], { capabilities: [
      { id: 'phone', name: '手机', state: 'off', code: 'phone.no_device', reason: '还没连接手机。', action: { label: '在电脑上连接手机', where: 'desktop' } },
      { id: 'brain', name: '大脑', state: 'needs_you', code: 'brain.unavailable', reason: '用不了', action: { label: '在设置里换一个大脑', where: 'settings' } },
      { id: 'guard', name: '网络守护', state: 'needs_you', code: 'guard.unsafe', reason: '没保护', action: { label: '连上 bx', where: 'desktop' } },
      { id: 'wechat', name: '微信', state: 'needs_you', code: 'wechat.window_closed', reason: 'x', action: { label: '在微信里随便回 CC 一句', where: 'wechat' } },
    ] })) }).refresh()
    expect(h.querySelectorAll('[data-checkup="prepare"]')).toHaveLength(1)
    const buttons = [...h.querySelectorAll('.nc-capability button.nc-action')] as HTMLButtonElement[]
    expect(buttons.map(b => b.textContent)).toEqual(['在设置里换一个大脑', '连上 bx', '在电脑上连接手机'])
    buttons[2]!.click(); buttons[0]!.click()
    expect(openPlace.mock.calls).toEqual([['phone', 'desktop'], ['brain', 'settings']])
    buttons[1]!.click()
    expect(h.querySelectorAll('.nc-capability button.nc-action').length).toBe(2)
    expect([...h.querySelectorAll('.nc-action-hint')].map(x => x.textContent)).toEqual(['连上 bx', '在微信里随便回 CC 一句'])
  })
  it('「CC 现在怎么样」只出现一次:能力行不再挂同名小标题', async () => {
    document.body.innerHTML = '<div id="h"></div>'; const h = document.getElementById('h') as HTMLElement
    await mountNowConnections({ host: h, call: vi.fn().mockResolvedValue(snap([], { capabilities: [{ id: 'brain', name: '大脑', state: 'ok', code: 'brain.ok', reason: '在用 Claude。' }] })), now: () => NOW }).refresh()
    expect(h.querySelectorAll('.nc-capability').length).toBe(1)
    expect([...h.querySelectorAll('h2, h3')].filter(x => x.textContent === 'CC 现在怎么样').length).toBe(1)
  })
})


it('B3 names the connection overview and reads computer, capabilities, sources, recent work, outputs in order', async () => {
  document.body.innerHTML = '<div id="b3"></div>'
  const h = document.getElementById('b3')!
  const data = snap([src('wechat', 'ready')], { capabilities: [{ id: 'brain', name: '大脑', state: 'off', code: 'off', reason: '没有开启' }], recent: [{ matterId: 'r', title: '检查备份', phase: 'running', at: NOW }], outputs: [{ matterId: 'r', name: '备份记录', mime: 'text/plain', at: NOW }] })
  await mountNowConnections({ host: h, call: vi.fn().mockResolvedValue(data), now: () => NOW }).refresh()
  expect(h.querySelector('h2')!.textContent).toBe('CC 在家')
  expect(h.querySelector('.nc-header svg.cc-home[width="20"][aria-hidden=true]')).not.toBeNull()
  expect(h.querySelector('.nc-computer')?.textContent).toBe('家里的电脑Mac在线')
  expect([...h.querySelectorAll('details > summary')].map(node => node.textContent)).toEqual(['体检', '连接详情'])
  expect([...h.querySelectorAll('h3')].map(node => node.textContent)).toEqual(['CC 现在怎么样', '来源', '最近在做', '成果'])
  expect(h.querySelector('.nc-capability .dot')!.className).toContain('unknown')
  expect(h.querySelector('.nc-capability')!.textContent).toContain('没有开启')
})

it('打开时请求额度，连接状态刷新只读缓存，已有执行者额度按窗口显示', async () => {
  const h = document.createElement('div')
  const usage = [
    { providerId: 'claude', displayName: 'Claude Code', windows: [{ usedPercent: 40, durationMins: 300, resetsAt: NOW + 60_000 }] },
    { providerId: 'codex', displayName: 'Codex', windows: [{ usedPercent: 100, durationMins: 10080, resetsAt: NOW - 60_000 }] },
  ]
  const call = vi.fn().mockResolvedValue({ ...snap([]), subscriptionUsage: usage })
  const c = mountNowConnections({ host: h, call, now: () => NOW })
  await c.open()
  expect(call).toHaveBeenCalledWith('GET', '/v1/connections?usage=refresh')
  const rows = [...h.querySelectorAll('.nc-usage')]
  expect(rows.map(x => x.querySelector('.nc-name')?.textContent)).toEqual(['Claude Code', 'Codex'])
  expect(rows[0]?.textContent).toContain('5 小时 40% · 12:01 重置')
  expect(rows[0]?.querySelector('.nc-usage-fill.warn')).toBeNull()
  expect(rows[1]?.textContent).toContain('本周 已用完')
  expect(rows[1]?.querySelector('.nc-usage-fill.warn')).not.toBeNull()
  await c.refresh()
  expect(call).toHaveBeenLastCalledWith('GET', '/v1/connections')
})

it('shows the native session report, falls back to Claude default, and links to model settings', async () => {
  const host = document.createElement('div')
  const brain = { provider: 'claude', name: 'Claude', model: null as string | null }
  const openModel = vi.fn()
  host.innerHTML = '<button id="companion-desktop-start">浮到桌面</button>'
  const float = host.firstElementChild
  const ui = mountNowConnections({ host, openModel,
    call: vi.fn().mockImplementation(async () => snap([], { brain })),
  })
  ui.setStatus({ hand: false, text: '两件在做。' })
  await ui.refresh()
  expect(host.querySelector('.nc-title')?.textContent).toBe('CC 在家')
  expect(host.querySelector('.nc-status')?.textContent).toBe('两件在做。')
  expect(host.querySelector('.nc-facts + .nc-actions > .nc-checkup + .nc-diagnostics + button')).toBe(float)
  expect(host.querySelector('.nc-brain .nc-icon svg')).not.toBeNull()
  expect(host.querySelector('.nc-brain .nc-value')?.textContent).toBe('Claude 默认模型')
  expect(host.querySelector('.nc-checkup')?.hasAttribute('open')).toBe(false)
  brain.model = 'sdk-reported-model'
  await ui.refresh()
  expect(host.querySelector('.nc-brain .nc-value')?.textContent).toBe('Claude · sdk-reported-model')
  host.querySelector<HTMLButtonElement>('.nc-brain button')!.click()
  expect(openModel).toHaveBeenCalledWith('claude', 'owner')
})

it('puts only owner actions under the attention count and keeps healthy sources in connection details', async () => {
  const host = document.createElement('div')
  const data = snap([src('kb', 'ready', null, 'knowledge')], { capabilities: [
    { id: 'wechat', name: '微信', state: 'needs_you', reason: '请重新扫码' },
    { id: 'terminal', name: '终端', state: 'ok', reason: '已经接上' },
  ] })
  await mountNowConnections({ host, call: vi.fn().mockResolvedValue(data) }).refresh()
  const attention = host.querySelector('.nc-needs-you')!
  expect(attention.querySelector('summary')?.textContent).toBe('1 个连接问题')
  expect(attention.querySelectorAll('.nc-row')).toHaveLength(1)
  expect(attention.textContent).toContain('请重新扫码')
  expect(attention.textContent).not.toContain('知识库')
  expect(attention.textContent).not.toContain('终端')
  expect(host.querySelector('.nc-diagnostics .nc-source')?.textContent).toBe('知识库已连上')
  expect(host.querySelector('.nc-diagnostics .nc-capability')?.textContent).toContain('终端')
  expect(host.querySelector('.nc-checkup h3')).toBeNull()
  expect(host.querySelector('.nc-checkup [data-checkup="prepare"]')).not.toBeNull()
})

it('restores focus to the model, checkup checkbox and connection actions after refresh', async () => {
  const host = document.createElement('div')
  document.body.append(host)
  const data = snap([], { brain: { provider: 'codex', name: 'Codex', model: 'native-1' }, capabilities: [
    { id: 'sync', name: '同步', state: 'off', reason: '稍后连接', action: { label: '打开设置', where: 'settings' } },
  ] })
  const ui = mountNowConnections({ host, call: vi.fn().mockResolvedValue(data), openModel: vi.fn(), openPlace: () => true })
  try {
    await ui.refresh()
    host.querySelector('.nc-checkup')!.setAttribute('open', '')
    host.querySelector('.nc-diagnostics')!.setAttribute('open', '')
    for (const selector of ['.nc-brain button', '.nc-checkup > summary', '[data-checkup="periodic"]', '.nc-diagnostics > summary', '.nc-diagnostics .nc-action']) {
      host.querySelector<HTMLElement>(selector)!.focus()
      await ui.refresh()
      expect(document.activeElement).toBe(host.querySelector(selector))
    }
  } finally { ui.destroy(); host.remove() }
})

it('gives the wide desktop panel 320 pixels and lets only overlong computer names ellipsize', async () => {
  const host = document.createElement('div')
  const label = '家里的 Mac mini'
  const data = snap([], { computers: [{ id: 'home', label, online: true, since: null, version: null }] })
  await mountNowConnections({ host, call: vi.fn().mockResolvedValue(data) }).refresh()
  const computer = host.querySelector('.nc-computer .nc-value')!
  expect(computer.textContent).toBe(label)
  expect(computer.getAttribute('title')).toBe(label)
  const panelCss = readFileSync('apps/desktop/src/styles/desk-two-pane.css', 'utf8')
  const rowsCss = readFileSync('apps/desktop/src/cc-now.css', 'utf8')
  expect(panelCss).toMatch(/\.cc-home-details \.now-panel \{[^}]*width: 320px/)
  expect(rowsCss).toMatch(/\.nc-overview-label \{ flex: 0 0 5em; font-size: var\(--th-size-caption\)/)
  expect(rowsCss).toMatch(/\.nc-value \{[^}]*min-width: 0;[^}]*text-overflow: ellipsis/)
})
