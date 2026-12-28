// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest'
import { mountPlacesStrip, placeLine, placeTime, renderPlacesHtml } from './places-strip.js'

const NOW = new Date('2026-11-18T16:10:00').getTime()
const MIN = 60_000
const place = (name: string, extra: any = {}) => ({
  key: `p:${name.padEnd(16, '0').slice(0, 16)}`, name, line: `${name} 的事`, status: 'done', waiting: null, moving: false, unseen: false,
  updatedAt: NOW - 30 * MIN, matterIds: [`${name}-m1`], messageIds: [`${name}-msg`], sessionIds: [], ...extra,
})
let strip: ReturnType<typeof mountPlacesStrip> | undefined
afterEach(() => { strip?.destroy(); strip = undefined })

it('时间:在干 = 现在;分钟;今天钟点;昨天;一周内星期;更早日子', () => {
  expect(placeTime(place('a', { moving: true }), NOW)).toBe('现在')
  expect(placeTime(place('a', { updatedAt: NOW - 20_000 }), NOW)).toBe('刚刚')
  expect(placeTime(place('a', { updatedAt: NOW - 4 * MIN }), NOW)).toBe('4 分钟前')
  expect(placeTime(place('a', { updatedAt: new Date('2026-11-18T09:05:00').getTime() }), NOW)).toBe('09:05')
  expect(placeTime(place('a', { updatedAt: new Date('2026-11-17T22:00:00').getTime() }), NOW)).toBe('昨天')
  expect(placeTime(place('a', { updatedAt: new Date('2026-11-14T10:00:00').getTime() }), NOW)).toBe('周六')
  expect(placeTime(place('a', { updatedAt: new Date('2026-10-28T10:00:00').getTime() }), NOW)).toBe('10 月 28 日')
  expect(placeTime(place('a', { updatedAt: null }), NOW)).toBe('')
})

it('现状不用状态词:在干补省略号,没做成 / 停了补一句', () => {
  expect(placeLine(place('a', { status: 'working', line: '画第二张图' }))).toBe('画第二张图…')
  expect(placeLine(place('a', { status: 'failed', line: '迁移' }))).toBe('迁移(没做成)')
  expect(placeLine(place('a', { status: 'stopped', line: '迁移' }))).toBe('迁移(停了)')
  expect(placeLine(place('a', { status: 'waiting', line: '删旧表?', waiting: { kind: 'permission', summary: '删旧表?', count: 1, itemKey: 'k' } }))).toBe('删旧表?')
  expect(placeLine(place('a', { line: null, status: null }))).toBe('')
})

it('坐回来:上次看过以后另有几件也动过 ⇒ 现状后面补一句', () => {
  expect(placeLine(place('a', { line: '收藏做好了', alsoChanged: 2 }))).toBe('收藏做好了,另有 2 件也动过')
  expect(placeLine(place('a', { status: 'working', line: '画图', alsoChanged: 1 }))).toBe('画图…,另有 1 件也动过')
  expect(placeLine(place('a', { line: '收藏做好了', alsoChanged: 0 }))).toBe('收藏做好了')
})


it('空 / 连不上:一句说明,不画空表格;名字转义', () => {
  expect(renderPlacesHtml([], { selected: null, stale: false, now: NOW })).toContain('按项目一行一行排在这里')
  expect(renderPlacesHtml([], { selected: null, stale: true, now: NOW })).toContain('暂时读不到任务列表，下面是上一次的样子')
  expect(renderPlacesHtml([place('<b>')], { selected: null, stale: false, now: NOW })).not.toContain('<b>')
})

function mount(response: any, extra: any = {}) {
  document.body.innerHTML = '<div id="p"></div>'
  const calls: any[] = []
  const call = vi.fn(async (...args: any[]) => { calls.push(args); return typeof response === 'function' ? response(args) : response })
  const onSelect = vi.fn(), onOpen = vi.fn()
  strip = mountPlacesStrip({ root: document.getElementById('p')!, call, onSelect, onOpen, now: () => NOW, intervalMs: 60_000, ...extra })
  return { call, calls, onSelect, onOpen }
}

it('只在最新的任务列表没有待定和在做的事时报告空闲', async () => {
  const onSituation = vi.fn()
  const replies = [
    { places: [place('整理', { waiting: { count: 1 } })], version: '1' },
    { places: [place('整理', { moving: true })], version: '2' },
    { places: [place('整理')], version: '3' },
  ]
  mount(() => replies.shift(), { onSituation })
  await strip!.refresh()
  expect(onSituation).toHaveBeenLastCalledWith('一件要你定。', false, false)
  await strip!.refresh()
  expect(onSituation).toHaveBeenLastCalledWith('一件在做。', false, false)
  await strip!.refresh()
  expect(onSituation).toHaveBeenLastCalledWith('都安静，没有要你管的。', false, true)
  await strip!.refresh()
  expect(onSituation).toHaveBeenLastCalledWith('', true, false)
})

it('点一行打开它并记成看过，再点仍选中同一地方', async () => {
  const data = { places: [place('rici', { unseen: true }), place('melu')], version: 'v1' }
  const { onSelect, calls } = mount(data)
  await strip!.refresh()
  const row = () => document.querySelector<HTMLButtonElement>('[data-place-key="p:rici000000000000"] .place-row')!
  row().click()
  expect(onSelect).toHaveBeenLastCalledWith(data.places[0])
  expect(row().getAttribute('aria-pressed')).toBe('true')
  expect(calls.some(c => c[1] === '/v1/matter/seen' && c[2]?.id === 'rici-m1')).toBe(true)
  row().click()
  expect(onSelect).toHaveBeenLastCalledWith(data.places[0])
  expect(row().getAttribute('aria-pressed')).toBe('true')
})

it('小结日期打开写下它的会话，项目行仍按原选择打开；刷新保留键盘焦点', async () => {
  const recap = { source: 'cc', text: 'build 40 等待审核', at: NOW - 2 * 86400000, awayFrom: NOW - 3 * 86400000, sessionId: 'build40' }
  const sessions = ['build37', 'build40'].map(sessionId => ({ sessionId, agent: 'codex', status: 'replied', updatedAt: NOW, endedAt: null }))
  const p = place('melu', { moving: true, sessions, recap })
  let version = '1'
  const { onSelect, onOpen } = mount(() => ({ places: [p], version }))
  await strip!.refresh()
  const link = () => document.querySelector<HTMLButtonElement>('button[data-place-recap]')!
  const row = () => document.querySelector<HTMLButtonElement>('.place-row')!
  expect(link()).not.toBeNull()
  expect(link().closest('.place-row')).toBeNull()
  expect(link().textContent).toBe('周一')
  expect(link().title).toBe('查看这条小结所在的会话')
  row().click()
  expect(onSelect).toHaveBeenLastCalledWith(p)
  expect(onOpen).not.toHaveBeenCalled()
  link().click()
  expect(onOpen).toHaveBeenCalledExactlyOnceWith({ kind: 'terminal', id: 'build40', recapPlaceKey: p.key })
  link().focus()
  version = '2'
  await strip!.refresh()
  expect(document.activeElement).toBe(link())

  p.sessions = [sessions[0]]
  version = '3'
  await strip!.refresh()
  expect(link()).toBeNull()
  expect(document.activeElement).toBe(row())
  expect(row().querySelector('.place-time')?.textContent).toBe('周一')
})

it('小结不变时，隔天再看仍显示正确的日期', async () => {
  const at = new Date('2026-11-16T15:00:00').getTime()
  let now = new Date('2026-11-17T20:00:00').getTime()
  const p = place('melu', {
    recap: { source:'cc', text:'在等审核', at, awayFrom:at, sessionId:'review' },
    sessions: [{ sessionId:'review', agent:'codex', status:'replied', updatedAt:at, endedAt:null }],
  })
  let changed = true
  mount(() => changed ? { places:[p], version:'v1' } : { notModified:true }, { now:() => now })
  await strip!.refresh()
  expect(document.querySelector('[data-place-recap]')?.textContent).toBe('昨天')
  changed = false
  now += 86400000
  await strip!.refresh()
  expect(document.querySelector('[data-place-recap]')?.textContent).toBe('周一')
})

it('小结没有可确认的出处或快照离线时只读；窄窗保留原来的项目时间', () => {
  const recap = { source: 'cc', text: '在等审核', at: NOW - 2 * 86400000, awayFrom: NOW }
  const s = { sessionId:'source', agent:'codex', status:'replied', updatedAt:NOW, endedAt:null }
  const render = (source: string | undefined, sessions: typeof s[], stale = false, recapDates = true) => {
    const p = place('melu', { moving:true, sessions, recap:{ ...recap, sessionId:source } })
    document.body.innerHTML = renderPlacesHtml([p], { selected:p.key, stale, now:NOW, recapDates })
  }
  for (const [id, list, stale] of [[undefined, [s], false], ['source', [], false], ['source', [s], true]] as const) {
    render(id, [...list], stale)
    expect(document.querySelector('[data-place-recap]')).toBeNull()
    expect(document.querySelector('.place-time')?.textContent).toBe('周一')
  }
  render('source', [s], false, false)
  expect(document.querySelector('[data-place-recap]')).toBeNull()
  expect(document.querySelector('.place-time')?.textContent).toBe('现在')
})

it('坐回来:点一行记成看过这个地方;选着时它又动了再记一次;没动不重复记', async () => {
  let data = { places: [place('rici'), place('melu')], version: 'v1' }
  const { calls } = mount(() => data)
  await strip!.refresh()
  const seen = () => calls.filter(c => c[1] === '/v1/places/seen').map(c => c[2]?.key)
  document.querySelector<HTMLButtonElement>('[data-place-key="p:rici000000000000"] .place-row')!.click()
  expect(seen()).toEqual(['p:rici000000000000'])
  await strip!.refresh()
  expect(seen()).toEqual(['p:rici000000000000'])
  data = { places: [place('rici', { updatedAt: NOW }), place('melu')], version: 'v2' }
  await strip!.refresh()
  expect(seen()).toEqual(['p:rici000000000000', 'p:rici000000000000'])
})

it('离开再点回没动过的那一行，也再记一次看过', async () => {
  const { calls } = mount({ places: [place('rici'), place('melu')], version: 'v1' })
  await strip!.refresh()
  const row = () => document.querySelector<HTMLButtonElement>('[data-place-key="p:rici000000000000"] .place-row')!
  row().click()
  strip!.clear()
  row().click()
  expect(calls.filter(c => c[1] === '/v1/places/seen')).toHaveLength(2)
})

it('临时显示的历史地方看过后，连续两次刷新不重发', async () => {
  const p = place('history', { sessionIds: ['old'], sessions: [
    { sessionId: 'old', agent: 'codex', status: 'done', updatedAt: NOW, endedAt: NOW },
  ] })
  let version = 0
  const { calls } = mount(([method]: [string]) => method === 'POST' ? { ok: true } : { places: [p], version: String(++version) })
  await strip!.refresh()
  document.querySelector<HTMLButtonElement>('.place-row')!.click()
  await strip!.refresh()
  await strip!.refresh()
  expect(calls.filter(c => c[1] === '/v1/places/seen')).toEqual([['POST', '/v1/places/seen', { key: p.key }]])
})

it('刷新拿到同一个选中地方、它带的 id 没变 ⇒ 不再通知说话', async () => {
  let version = 'v1'
  const { onSelect } = mount(() => ({ places: [place('rici', { line: version })], version }))
  await strip!.refresh()
  document.querySelector<HTMLButtonElement>('.place-row')!.click()
  const n = onSelect.mock.calls.length
  version = 'v2'; await strip!.refresh()
  expect(onSelect.mock.calls.length).toBe(n)
})

it('选中的地方没了 ⇒ 回到全部', async () => {
  let places = [place('rici')]
  const { onSelect } = mount(() => ({ places, version: String(places.length) }))
  await strip!.refresh()
  document.querySelector<HTMLButtonElement>('.place-row')!.click()
  places = []; await strip!.refresh()
  expect(onSelect).toHaveBeenLastCalledWith(null)
  expect(strip!.selected()).toBeNull()
})



it('往下挪 / 收起:发给 daemon', async () => {
  const { calls } = mount({ places: [place('a'), place('b')], version: 'v1' })
  await strip!.refresh()
  document.querySelector<HTMLButtonElement>('[data-place-key="p:a000000000000000"] [data-place-move="down"]')!.click()
  await vi.waitFor(() => expect(calls.some(c => c[1] === '/v1/places/move')).toBe(true))
  expect(calls.find(c => c[1] === '/v1/places/move')![2]).toEqual({ key: 'p:a000000000000000', to: 1 })
  document.querySelector<HTMLButtonElement>('[data-place-key="p:b000000000000000"] [data-place-hide]')!.click()
  await vi.waitFor(() => expect(calls.some(c => c[1] === '/v1/places/hide')).toBe(true))
})

it('按地方键选中和清除都更新地方条的选中状态', async () => {
  const rici = place('rici')
  const { onSelect } = mount({ places: [rici], version: 'v1' })
  await strip!.refresh()
  const row = () => document.querySelector<HTMLButtonElement>('.place-row')!
  strip!.selectKey(rici.key)
  expect(onSelect).toHaveBeenLastCalledWith(rici)
  expect(row().getAttribute('aria-pressed')).toBe('true')
  strip!.selectKey(rici.key)
  strip!.selectKey('p:missing')
  expect(onSelect).toHaveBeenCalledTimes(1)
  strip!.clear()
  expect(onSelect).toHaveBeenLastCalledWith(null)
  expect(row().getAttribute('aria-pressed')).toBe('false')
})

it('行菜单打开时保留节点，关闭后补画最新数据', async () => {
  const root = document.createElement('div')
  document.body.replaceChildren(root)
  Object.defineProperty(root, 'showPopover', { value: undefined })
  let version = 1
  strip = mountPlacesStrip({
    root,
    call: async () => ({ places: [place('rici', { line: `进度 ${version}` })], version: String(version) }),
    onSelect: vi.fn(),
    onOpen: vi.fn(),
  })
  await strip.refresh()
  const trigger = root.querySelector<HTMLButtonElement>('.place-more')!
  trigger.click()
  const menu = root.querySelector<HTMLElement>('.place-actions')!
  expect(menu.hidden).toBe(false)

  for (version of [2, 3]) await strip.refresh()
  expect(root.querySelector('.place-actions')).toBe(menu)
  expect(menu.hidden).toBe(false)
  expect(root.textContent).toContain('进度 1')
  expect(root.textContent).not.toContain('进度 3')

  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
  expect(root.querySelector<HTMLElement>('.place-actions')!.hidden).toBe(true)
  expect(root.querySelector('.place-actions')).not.toBe(menu)
  expect(root.textContent).toContain('进度 3')
})

it('旧 WebView 的固定菜单支持展开、Esc 和点外关闭', async () => {
  document.body.innerHTML = '<div id="p"></div><button id="outside">外面</button>'
  const root = document.getElementById('p')!
  Object.defineProperty(root, 'showPopover', { value: undefined })
  strip = mountPlacesStrip({
    root,
    call: async () => ({ places: [place('rici')], version: 'v1' }),
    onSelect: vi.fn(),
    onOpen: vi.fn(),
  })
  await strip.refresh()
  const more = root.querySelector<HTMLButtonElement>('.place-more')!
  const menu = root.querySelector<HTMLElement>('.place-actions')!
  expect(menu.hidden).toBe(true)
  more.click()
  expect(more.getAttribute('aria-expanded')).toBe('true')
  expect(menu.hidden).toBe(false)
  menu.querySelector('button')!.focus()
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
  expect(menu.hidden).toBe(true)
  expect(document.activeElement).toBe(more)
  more.click()
  document.getElementById('outside')!.click()
  expect(menu.hidden).toBe(true)
})

it('宽窗置顶卡回答后越过已经在途的读取发起新刷新', async () => {
  const waiting = place('rici', { waiting: { itemKey: 'matter:aaaa0001', kind: 'permission', matterId: 'aaaa0001', requestId: 'req-1', summary: '要删旧表吗？', count: 1, cwd: '/work/rici' } })
  const waitingRoot = document.createElement('div')
  let reads = 0
  let releaseRead: (() => void) | undefined
  const { call } = mount(([, path]: string[]) => {
    if (path !== '/v1/places') return { ok: true }
    reads++
    if (reads === 1) return { places: [waiting], version: 'before' }
    if (reads === 2) return new Promise(resolve => { releaseRead = () => resolve({ notModified: true }) })
    return { places: [place('rici')], version: 'after' }
  }, { waitingRoot })
  document.body.append(waitingRoot)
  await strip!.refresh()
  expect(document.querySelector('#p .place-ask')).toBeNull()
  const reading = strip!.refresh()
  waitingRoot.querySelector<HTMLButtonElement>('[data-place-decision="allow"]')!.click()
  await vi.waitFor(() => expect(call.mock.calls.some(args => args[1] === '/v1/matter/permission')).toBe(true))
  releaseRead!()
  await reading
  await vi.waitFor(() => expect(waitingRoot.hidden).toBe(true))
  expect(reads).toBe(3)
  expect(document.querySelector('#p .place')?.getAttribute('data-waiting')).toBe('false')
})


it('CC 停止时每张等你定纸条都有唤醒入口，恢复后一起收起', async () => {
  const waitingRoot = document.createElement('div')
  const places = ['归档', '访谈'].map((name, index) => place(name, {
    waiting: { kind: 'question', summary: '保留备份吗？', count: 1, itemKey: `matter:${index}`, matterId: String(index) },
  }))
  const root = document.documentElement
  const setStopped = (stopped: boolean) => {
    root.toggleAttribute('data-desk-cc-stopped', stopped)
    document.dispatchEvent(new Event('desk-cc-availability'))
  }
  setStopped(true)
  try {
    mount({ places, version: 'v1' }, { waitingRoot })
    await strip!.refresh()
    const cards = waitingRoot.querySelectorAll('.desk-waiting-card')
    expect(cards).toHaveLength(2)
    for (const card of cards) {
      const notes = card.querySelectorAll<HTMLElement>('.desk-offline-note')
      expect(notes).toHaveLength(1)
      const note = notes[0]!
      expect(note.hidden).toBe(false)
      expect(note.textContent).toContain('CC 没在运行，叫它起来以后才能回答。')
      const wake = note.querySelector<HTMLButtonElement>('[data-wake-cc]')!
      expect(wake.textContent).toBe('叫它起来')
      expect(wake.disabled).toBe(false)
      const answer = card.querySelector<HTMLButtonElement>('[data-place-open]')!
      expect(answer.disabled).toBe(true)
      expect(answer.title).toBe('CC 没在运行')
    }
    setStopped(false)
    expect(waitingRoot.querySelectorAll('.desk-offline-note:not([hidden])')).toHaveLength(0)
    expect(waitingRoot.querySelectorAll('[data-place-open]:not([disabled])')).toHaveLength(2)
  } finally {
    setStopped(false)
  }
})

it('意见纸条标明 CC 只看了这条请求', async () => {
  const waitingRoot = document.createElement('div')
  const ccOpinion = '先别删。这条请求要删除备份。'
  const waiting = { itemKey: 'matter:x', kind: 'permission', summary: '删旧备份？', count: 1, ccOpinion }
  mount({ places: [place('归档', { waiting })], version: 'v1' }, { waitingRoot })
  await strip!.refresh()
  expect(waitingRoot.querySelector('.desk-waiting-question')?.textContent).toBe('删旧备份？')
  expect(waitingRoot.querySelector('.approval-operation')).toBeNull()
  expect(waitingRoot.querySelector('.desk-waiting-opinion')?.textContent).toBe('我只看了这条请求，意见是：' + ccOpinion)
})

it.each(['allow', 'deny', 'open', 'terminal'])('晚到的意见保持等待卡按键焦点（%s）', async action => {
  const permission = { itemKey: 'matter:a', kind: 'permission', matterId: 'a', requestId: 'req-1', summary: '要删旧表吗？', count: 1, cwd: '/work/a' }
  const question = { itemKey: 'matter:b', kind: 'question', matterId: 'b', requestId: 'req-2', summary: '要选哪个？', count: 1 }
  const waitingRoot = document.createElement('div')
  const terminal = { itemKey: 'terminal:s1', kind: 'terminal', sessionId: 's1', summary: '要继续吗？', count: 1 }
  let places = [place('a', { waiting: permission }), place('b', { waiting: action === 'terminal' ? terminal : question })]
  mount(() => ({ places, version: JSON.stringify(places) }), { waitingRoot })
  document.body.append(waitingRoot)
  await strip!.refresh()
  const selector = action === 'open' || action === 'terminal' ? '[data-place-open]' : `[data-place-decision="${action}"]`
  const button = () => waitingRoot.querySelector<HTMLButtonElement>(selector)!
  const focused = button()
  focused.focus()
  expect(document.activeElement).toBe(button())

  places = [place('a', { waiting: { ...permission, ccOpinion: '先别删。', questionReason: '删了回不来' } }), places[1]]
  await strip!.refresh()
  expect(waitingRoot.querySelector('.desk-waiting-opinion')?.textContent).toContain('先别删。')
  expect(button()).toBe(focused)
  expect(document.activeElement).toBe(button())

  places = places.map(p => ({
    ...p, waiting: p.waiting.kind === 'terminal'
      ? { ...p.waiting, itemKey: 'terminal:s2', sessionId: 's2' }
      : { ...p.waiting, requestId: p.waiting.requestId + '-new' },
  }))
  await strip!.refresh()
  expect(waitingRoot.contains(document.activeElement)).toBe(false)
})

it('名单能从空状态放回收起的地方', async () => {
  const p = place('rici')
  let restored = false
  const { calls } = mount(([method, path]: [string, string]) => {
    if (method === 'POST' && path === '/v1/places/hide') restored = true
    return restored
      ? { places: [p], hidden: [], version: 'after' }
      : { places: [], hidden: [{ key: p.key, name: p.name }], version: 'before' }
  })
  await strip!.refresh()
  expect(document.querySelector('.places-empty')?.textContent).toContain('按项目')
  const toggle = document.querySelector<HTMLButtonElement>('[data-hidden-toggle]')!
  expect(toggle.textContent).toBe('收起的 1 处')
  expect(toggle.getAttribute('aria-expanded')).toBe('false')
  toggle.click()
  expect(toggle.getAttribute('aria-expanded')).toBe('true')
  expect(document.querySelector('.places-hidden-list')?.hasAttribute('hidden')).toBe(false)
  expect(document.querySelector('.places-hidden-list')?.textContent).toContain(p.name)
  document.querySelector<HTMLButtonElement>('[data-place-restore]')!.click()
  await vi.waitFor(() => {
    expect(document.querySelector('[data-hidden-toggle]')).toBeNull()
    expect(document.querySelector('.place-name')?.textContent).toBe(p.name)
  })
  expect(calls.find(c => c[1] === '/v1/places/hide')?.[2]).toEqual({ key: p.key, hidden: false })
})

const compactPermission = { itemKey: 'matter:a', kind: 'permission', matterId: 'a', requestId: 'req-1', summary: '执行示例？', count: 1, cwd: '/work/a' } as const
const shortDisplay = { body: { kind: 'command', command: 'printf sample' } } as const

// 终端那一行摘要被截(200 字)不等于纸片上画的结构化展示不全:以展示自己的 truncated 为准(独立评审 P3)
it('终端摘要被截但结构化展示完整时，纸片不说「不是全部内容」', async () => {
  const waitingRoot = document.createElement('div')
  mount({ places: [place('a', { waiting: { ...compactPermission, kind: 'terminal', matterId: undefined, requestId: undefined,
    itemKey: 'terminal:t1', sessionId: 't1', display: shortDisplay, truncated: true } })], version: 'v1' }, { waitingRoot })
  await strip!.refresh()
  expect(waitingRoot.textContent?.includes('这里不是全部内容')).toBe(false)
  expect(waitingRoot.querySelector('.place-ask [data-place-open]')?.textContent).toBe('去回答')
  expect(waitingRoot.querySelector('.approval-command')?.textContent?.includes('printf sample')).toBe(true)
})

it.each([
  { label: '预览收起', display: { body: { kind: 'command', command: 'x\n'.repeat(10) } } },
  { label: '展示截断', display: { ...shortDisplay, truncated: true } },
  { label: '终端的展示截断', kind: 'terminal', matterId: undefined, requestId: undefined, itemKey: 'terminal:t1',
    sessionId: 't1', display: { ...shortDisplay, truncated: true } },
  { label: '空白改动', display: { body: { kind: 'edit', path: 'sample', changes: [{ before: 'old ', after: 'old' }] } } },
  { label: '脚本快照', display: shortDisplay, showSnapshotNotice: true, hasScriptPreview: true },
  { label: '脚本快照没有结构化展示', display: undefined, hasScriptPreview: true },
  { label: '目录未知', display: shortDisplay, cwd: undefined },
  { label: '老请求没有目录或结构化展示', display: undefined, cwd: undefined },
  { label: '末尾换行说明被收起', display: { body: { kind: 'edit', path: 'sample', changes: [{ before: '', after: 'a\nb\nc\nd' }] } } },
])('紧凑纸片需要打开再定（$label）', async ({ label: _, ...fields }) => {
  const waitingRoot = document.createElement('div')
  const { onOpen, calls } = mount({ places: [place('a', { waiting: { ...compactPermission, ...fields } })], version: 'v1' }, { waitingRoot })
  await strip!.refresh()
  expect(waitingRoot.querySelector('[data-place-decision="allow"]')).toBeNull()
  const open = waitingRoot.querySelector<HTMLButtonElement>('.place-ask [data-place-open]')!
  expect(open.textContent).toBe('打开看全再定')
  open.click()
  expect(onOpen).toHaveBeenCalledWith(fields.kind === 'terminal' ? { kind: 'terminal', id: 't1' } : { kind: 'matter', id: 'a', requestId: 'req-1' })
  expect(calls.some(call => call[1] === '/v1/matter/permission')).toBe(false)
  if (fields.showSnapshotNotice)
    expect(waitingRoot.querySelector('.wb-permission-snapshot')?.textContent).toBe('预览是批准时的快照，运行以当时内容为准。允许仅限本请求、本轮和这一次调用；脚本及运行时依赖可能变化。')
  if (fields.kind !== 'terminal') {
    const deny = waitingRoot.querySelector<HTMLButtonElement>('[data-place-decision="deny"]')!
    expect(deny.textContent).toBe('先不做')
    expect(deny.nextElementSibling).toBe(open)
    expect(open.classList.contains('place-allow')).toBe(true)
    expect(deny.disabled).toBe(false)
    deny.click()
    expect(calls.find(call => call[1] === '/v1/matter/permission')?.[2]).toEqual({ id: 'a', requestId: 'req-1', decision: 'deny' })
  }
})

it('同一地方的同一条命令随当前请求显示各自的 worktree', async () => {
  const waitingRoot = document.createElement('div')
  const worktrees = ['/work/a/.claude/worktrees/first', '/work/a/.claude/worktrees/second']
  let index = 0
  mount(() => ({
    places: [place('a', { waiting: { ...compactPermission, display: shortDisplay, cwd: worktrees[index], requestId: `req-${index}` } })],
    version: String(index),
  }), { waitingRoot })
  for (index = 0; index < worktrees.length; index++) {
    await strip!.refresh()
    const card = waitingRoot.querySelector('.desk-waiting-card')!
    expect(card.querySelector('.approval-source')?.textContent === shortDisplay.body.command).toBe(true)
    expect(card.querySelector('.approval-operation > .approval-meta[data-approval-fit]')?.textContent === `在 ${worktrees[index]}`).toBe(true)
    expect(card.querySelector('[data-place-decision="allow"]')).not.toBeNull()
  }
})

it('完整的紧凑预览能直接批准，晚到的意见保留操作块和按钮', async () => {
  const waitingRoot = document.createElement('div')
  const waiting = { ...compactPermission, display: shortDisplay, showSnapshotNotice: true, hasScriptPreview: false }
  let data = { places: [place('a', { waiting })], version: 'v1' }
  const { calls } = mount(() => data, { waitingRoot })
  document.body.append(waitingRoot)
  await strip!.refresh()
  const operation = waitingRoot.querySelector('.approval-operation')
  const allow = waitingRoot.querySelector<HTMLButtonElement>('[data-place-decision="allow"]')!
  expect([...waitingRoot.querySelectorAll('.place-ask button:not([hidden])')].map(button => button.textContent)).toEqual(['先不做', '允许这一步'])
  expect(allow.classList.contains('place-allow')).toBe(true)
  expect(allow.disabled).toBe(false)
  expect(waitingRoot.querySelector('.wb-permission-snapshot')).not.toBeNull()
  allow.focus()
  data = { places: [place('a', { waiting: { ...waiting, ccOpinion: '可以。', questionReason: '需要一次允许' } })], version: 'v2' }
  await strip!.refresh()
  const opinion = waitingRoot.querySelector('.desk-waiting-opinion')
  expect(opinion?.previousElementSibling).toBe(operation)
  expect(opinion?.nextElementSibling?.className).toBe('desk-waiting-reason')
  expect(waitingRoot.querySelector('[data-place-decision="allow"]')).toBe(allow)
  expect(document.activeElement).toBe(allow)
  expect(operation?.textContent?.includes('项目目录')).toBe(false)
  allow.click()
  expect(calls.find(call => call[1] === '/v1/matter/permission')?.[2]).toEqual({ id: 'a', requestId: 'req-1', decision: 'allow' })
})

it('紧凑操作块的命令和路径都是文字，剩余行打开原事项', async () => {
  const waitingRoot = document.createElement('div')
  const hostile = '<script>sample</script><img src=x onerror="sample()">'
  const command = { ...compactPermission, display: { body: { kind: 'command', command: hostile + '\nx\nx\nx\nx' } } }
  const edit = { ...compactPermission, matterId: 'b', itemKey: 'matter:b', display: { body: { kind: 'write', path: '/work/' + hostile, content: 'sample' } } }
  const { onOpen } = mount({ places: [place('a', { waiting: command }), place('b', { waiting: edit })], version: 'v1' }, { waitingRoot })
  await strip!.refresh()
  expect(waitingRoot.querySelectorAll('.approval-operation script, .approval-operation img, .approval-operation [onerror]')).toHaveLength(0)
  expect(waitingRoot.querySelector('.approval-source')?.firstChild?.nodeType).toBe(Node.TEXT_NODE)
  expect(waitingRoot.querySelector('.approval-source')?.textContent?.startsWith(hostile)).toBe(true)
  expect(waitingRoot.querySelector('.approval-path')?.textContent === '/work/' + hostile).toBe(true)
  const more = waitingRoot.querySelector<HTMLButtonElement>('.approval-more')!
  expect(more.textContent).toBe('还有 1 行')
  more.click()
  expect(onOpen).toHaveBeenCalledExactlyOnceWith({ kind: 'matter', id: 'a', requestId: 'req-1' })
})

it.each([
  { part: '命令', display: shortDisplay, selector: '.approval-source' },
  { part: '没有结构化展示的目录', display: undefined, selector: '.approval-meta' },
  { part: '末尾换行说明', display: { body: { kind: 'edit', path: 'sample', changes: [{ before: '', after: 'sample\n' }] } },
    selector: '.approval-change .approval-meta' },
])('$part 横向放不全时隐藏允许，宽度恢复后保留同一个按钮', async ({ display, selector }) => {
  const waitingRoot = document.createElement('div')
  const waiting = { ...compactPermission, display }
  let data = { places: [place('a', { waiting })], version: 'v1' }
  const { calls } = mount(() => data, { waitingRoot })
  await strip!.refresh()
  const line = waitingRoot.querySelector(selector)!
  const allow = waitingRoot.querySelector<HTMLButtonElement>('[data-place-decision="allow"]')!
  const open = waitingRoot.querySelector<HTMLButtonElement>('[data-place-open-if-clipped]')!
  let width = 10
  Object.defineProperties(line, { scrollWidth: { value: 100 }, clientWidth: { get: () => width } })
  allow.click()
  expect(calls.some(call => call[1] === '/v1/matter/permission')).toBe(false)
  expect(allow.hidden).toBe(true)
  expect(open.hidden).toBe(false)
  expect([...waitingRoot.querySelectorAll('.place-ask button:not([hidden])')].map(button => button.textContent)).toEqual(['先不做', '打开看全再定'])
  width = 100
  data = { places: [place('a', { waiting: { ...waiting, ccOpinion: '可以。' } })], version: 'v2' }
  await strip!.refresh()
  expect(waitingRoot.querySelector('[data-place-decision="allow"]')).toBe(allow)
  expect(allow.hidden).toBe(false)
  expect(open.hidden).toBe(true)
})

it('等待卡只在跳回按钮上显示程序名，窗口找不到时就地提示', async () => {
  const { terminalWaitingRows } = await import('./terminal-waiting.js')
  const waitingRoot = document.createElement('div')
  const waiting = { kind: 'terminal', itemKey: 'terminal:t1', sessionId: 't1', summary: '确认一下', count: 1 }
  const { call } = mount(([method, path]: string[]) => method === 'POST' && path === '/v1/cli/focus'
    ? { ok: false, method: 'none' }
    : { places: [place('a', { waiting })], version: 'v1' }, { waitingRoot })
  document.body.append(waitingRoot)
  await strip!.refresh()
  const button = () => waitingRoot.querySelector<HTMLButtonElement>('[data-terminal-focus]')
  const session = { session_id: 't1', source: 'claude', project: 'a', status: 'waiting', pending: { tool: 'Read', summary: '', since: 1 } }
  for (const data of [{}, { terminal: { bundle_id: 'com.apple.Terminal' } }, { can_focus: true }]) {
    strip!.setTerminalWaitingRows(terminalWaitingRows([{ ...session, ...data, host: { kind: 'app', name: 'Example' } }]))
    expect(button()).toBeNull()
    expect(waitingRoot.textContent).not.toContain('Example')
  }
  const located = { ...session, terminal: { bundle_id: 'com.apple.Terminal' }, can_focus: true }
  strip!.setTerminalWaitingRows(terminalWaitingRows([located]))
  expect(button()?.textContent).toBe('回到会话')
  strip!.setTerminalWaitingRows(terminalWaitingRows([{ ...located, host: { kind: 'terminal' } }]))
  expect(button()?.textContent).toBe('到终端')
  strip!.setTerminalWaitingRows(terminalWaitingRows([{ ...located, host: { kind: 'terminal', name: 'Terminal' } }]))
  expect(button()?.textContent).toBe('回到 Terminal')
  expect(waitingRoot.querySelector('.desk-waiting-label')?.textContent).not.toContain('Terminal')
  button()!.click()
  const status = () => waitingRoot.querySelector('.terminal-focus [role=status]')?.textContent
  expect(status()).toBe('正在回到 Terminal…')
  await expect.poll(status).toBe('找不到那个窗口了')
  expect(call.mock.calls).toContainEqual(['POST', '/v1/cli/focus', { session_id: 't1' }])
  expect(button()?.disabled).toBe(false)
  const app = { ...session, terminal: { bundle_id: 'com.example.agentapp' }, can_focus: true }
  strip!.setTerminalWaitingRows(terminalWaitingRows([{ ...app, host: { kind: 'app' } }]))
  expect(button()?.textContent).toBe('回到会话')
  const action = button()!
  action.focus()
  action.click()
  strip!.setTerminalWaitingRows(terminalWaitingRows([{ ...app, host: { kind: 'app', name: '<Example>' } }]))
  expect(button()).toBe(action)
  expect(document.activeElement).toBe(action)
  expect(button()?.textContent).toBe('回到 <Example>')
  expect(waitingRoot.querySelector('example')).toBeNull()
  await expect.poll(status).toBe('找不到那个窗口了')
})


it('opens the waiting request from its sidebar row, rather than selecting the last session', async () => {
  const { onOpen } = mount({ places: [place('a', { matterIds: ['a'], waiting: compactPermission })], version: 'v1' })
  await strip!.refresh()
  document.querySelector<HTMLButtonElement>('.place-row')!.click()
  expect(onOpen).toHaveBeenCalledExactlyOnceWith({ kind: 'matter', id: 'a', requestId: 'req-1' })
})

it('keeps the sidebar row usable when the waiting item is missing from the project membership', async () => {
  const project = place('a', { waiting: compactPermission })
  const { onOpen, onSelect } = mount({ places: [project], version: 'v1' })
  await strip!.refresh()
  document.querySelector<HTMLButtonElement>('.place-row')!.click()
  expect(onSelect).toHaveBeenLastCalledWith(project)
  expect(onOpen).not.toHaveBeenCalled()
})

it('opens the waiting terminal session without a relay hash, and ignores the target when the list is stale', async () => {
  const waiting = { kind: 'terminal', itemKey: 'terminal:waiting', sessionId: 'waiting', summary: '在原窗口等你', count: 1 }
  const project = place('a', { waiting, sessionIds: ['previous', 'waiting'] })
  let online = true
  const { onOpen, onSelect } = mount(([method]: [string]) => {
    if (method === 'GET' && !online) throw Error('offline')
    return { places: [project], version: 'v1' }
  })
  await strip!.refresh()
  const row = () => document.querySelector<HTMLButtonElement>('.place-row')!
  row().click()
  expect(onOpen).toHaveBeenCalledExactlyOnceWith({ kind: 'terminal', id: 'waiting' })
  online = false
  await strip!.refresh()
  row().click()
  expect(onOpen).toHaveBeenCalledTimes(1)
  expect(onSelect).toHaveBeenLastCalledWith(project)
})

it.each([true, false])('reports whether the inline permission decision was confirmed (ok=%s)', async ok => {
  const waitingRoot = document.createElement('div')
  mount(([, path]: unknown[]) => {
    if (path === '/v1/matter/permission') {
      if (!ok) throw new Error('offline')
      return { ok: true }
    }
    return { places: [place('a', { waiting: { ...compactPermission, display: shortDisplay } })], version: 'v1' }
  }, { waitingRoot })
  await strip!.refresh()
  waitingRoot.querySelector<HTMLButtonElement>('[data-place-decision="allow"]')!.click()
  await expect.poll(() => document.getElementById('app-toast')?.textContent).toBe(ok ? '已允许这一步' : '暂时确认不了这一步的处理结果')
})

it('does not display a late decision receipt on a different page', async () => {
  const waitingRoot = document.createElement('div')
  let confirm!: () => void
  const receipt = new Promise(resolve => { confirm = () => resolve({ ok: true }) })
  mount(([, path]: unknown[]) => path === '/v1/matter/permission' ? receipt
    : { places: [place('a', { waiting: { ...compactPermission, display: shortDisplay } })], version: 'v1' }, { waitingRoot })
  await strip!.refresh()
  const original = document.body.dataset.pane
  document.body.dataset.pane = 'overview'
  try {
    const allow = waitingRoot.querySelector<HTMLButtonElement>('[data-place-decision="allow"]')!
    allow.click()
    document.body.dataset.pane = 'thing'
    confirm()
    await vi.waitFor(() => expect(allow.disabled).toBe(false))
    expect(document.getElementById('app-toast')).toBeNull()
  } finally {
    if (original === undefined) delete document.body.dataset.pane
    else document.body.dataset.pane = original
  }
})

// 话题当骨架 3c:拿不准的归属在那一行上问一下;改过名的话题行下面「原来叫」。
const question = { id: 7, text: '这是 1in8b 吗?', choices: [
  { answer: 'yes_rename', label: '是,以后叫 lifelot' }, { answer: 'yes', label: '是,还叫 1in8b' },
  { answer: 'no', label: '不是' }, { answer: 'later', label: '先不管' }] }

it('有问题的那一行画出问题和每个选项;原来叫的灰字', () => {
  const html = renderPlacesHtml([place('lifelot', { question }), place('melu', { formerly: '旧名' })], { selected: null, stale: false, now: NOW })
  document.body.innerHTML = html
  const q = document.querySelector('[data-place-key="p:lifelot000000000"] .place-question')!
  expect(q.getAttribute('aria-label')).toBe('这是 1in8b 吗?')
  expect(q.querySelector('.place-question-text')?.textContent).toBe('这是 1in8b 吗?')
  expect([...q.querySelectorAll('button')].map(b => [b.textContent, b.getAttribute('data-place-answer')])).toEqual([
    ['是,以后叫 lifelot', 'yes_rename'], ['是,还叫 1in8b', 'yes'], ['不是', 'no'], ['先不管', 'later']])
  expect(document.querySelector('[data-place-key="p:melu000000000000"] .place-formerly')?.textContent).toBe('原来叫 旧名')
  expect(document.querySelectorAll('.place-question')).toHaveLength(1)
})

it('点一个选项 ⇒ 送 answer {id, answer},送的时候按钮都不能再点,之后刷新', async () => {
  const p = place('lifelot', { question })
  let answered = false
  const { calls } = mount(([method, path]: [string, string]) => {
    if (method === 'POST' && path === '/v1/places/answer') { answered = true; return { ok: true } }
    return { places: [answered ? place('lifelot') : p], hidden: [], version: answered ? 'after' : 'before' }
  })
  await strip!.refresh()
  const yes = document.querySelector<HTMLButtonElement>('[data-place-answer="yes_rename"]')!
  yes.click()
  expect([...document.querySelectorAll<HTMLButtonElement>('[data-place-answer]')].every(b => b.disabled)).toBe(true)
  await vi.waitFor(() => expect(document.querySelector('.place-question')).toBeNull())
  expect(calls.find(c => c[1] === '/v1/places/answer')?.[2]).toEqual({ id: 7, answer: 'yes_rename' })
})

it('有问题的那一行不算安静(很久没动也不淡下去)', () => {
  document.body.innerHTML = renderPlacesHtml([place('lifelot', { question, updatedAt: NOW - 30 * 86_400_000 })], { selected: null, stale: false, now: NOW })
  expect(document.querySelector('.place')?.getAttribute('data-quiet')).toBe('false')
})

it('回答没送到 ⇒ 按钮重新能点(不会一直锁着)', async () => {
  mount(([method, path]: [string, string]) => {
    if (method === 'POST' && path === '/v1/places/answer') throw Error('offline')
    return { places: [place('lifelot', { question })], hidden: [], version: 'same' }
  })
  await strip!.refresh()
  document.querySelector<HTMLButtonElement>('[data-place-answer="no"]')!.click()
  await vi.waitFor(() => expect([...document.querySelectorAll<HTMLButtonElement>('[data-place-answer]')].every(b => !b.disabled)).toBe(true))
})

it('读不到最新(stale)时不画问题;送的是屏幕上那个问题的 id', async () => {
  document.body.innerHTML = renderPlacesHtml([place('lifelot', { question })], { selected: null, stale: true, now: NOW })
  expect(document.querySelector('.place-question')).toBeNull()
  const { calls } = mount(([method, path]: [string, string]) => method === 'POST' && path === '/v1/places/answer'
    ? { ok: true } : { places: [place('lifelot', { question })], hidden: [], version: 'v' })
  await strip!.refresh()
  document.querySelector('.place-question')!.setAttribute('data-question-id', '9')
  document.querySelector<HTMLButtonElement>('[data-place-answer="later"]')!.click()
  await vi.waitFor(() => expect(calls.find(c => c[1] === '/v1/places/answer')?.[2]).toEqual({ id: 9, answer: 'later' }))
})

it('没有文件夹的话题那一行:点了打开话题详情,不进那件事', async () => {
  const onOpenTopic = vi.fn()
  const data = { places: [place('公司', { opensTopic: 'T1' }), place('melu')], version: 'v1' }
  const { onSelect } = mount(data, { onOpenTopic })
  await strip!.refresh()
  document.querySelector<HTMLButtonElement>('[data-place-key="p:公司00000000000000"] .place-row, [data-place-key^="p:公司"] .place-row')!.click()
  expect(onOpenTopic).toHaveBeenCalledWith('T1')
  expect(onSelect).not.toHaveBeenCalled()
  document.querySelector<HTMLButtonElement>('[data-place-key^="p:melu"] .place-row')!.click()
  expect(onSelect).toHaveBeenLastCalledWith(data.places[1])
})

it('选着一行时点没有文件夹的话题那一行 ⇒ 原来那一行不再亮着', async () => {
  const onOpenTopic = vi.fn()
  const data = { places: [place('公司', { opensTopic: 'T1' }), place('melu')], version: 'v1' }
  const { onSelect } = mount(data, { onOpenTopic })
  await strip!.refresh()
  const melu = () => document.querySelector<HTMLButtonElement>('[data-place-key^="p:melu"] .place-row')!
  melu().click()
  document.querySelector<HTMLButtonElement>('[data-place-key^="p:公司"] .place-row')!.click()
  expect(onOpenTopic).toHaveBeenCalledWith('T1')
  expect(melu().getAttribute('aria-pressed')).toBe('false')
  expect(onSelect).toHaveBeenLastCalledWith(null)
})

it('故障不被小结冲掉，概况不报空闲，点开直达出问题的那一件', async () => {
  const progress = { state: 'failed', blocked: 1, at: NOW - 10 * MIN, target: { kind: 'matter', id: 'check' }, summary: '没做成', next: '先排查原因' }
  const p = place('登录', { matterIds: ['copy', 'check'], status: 'failed', line: '手机登录验证', updatedAt: NOW, progress,
    recap: { text: '旧小结', at: NOW - MIN, source: 'cc' } })
  const onSituation = vi.fn()
  const { onOpen } = mount({ places: [p], version: '1' }, { onSituation })
  await strip!.refresh()
  const row = document.querySelector<HTMLButtonElement>('.place-row')!
  const both = placeLine({ ...p, alsoChanged: 1, progress: { ...p.progress!, other: { line: '修改登录页文案', state: 'reported', summary: '已有回报' } } })
  expect(both).toContain('修改登录页文案')
  expect(both).toContain('已有回报')
  expect(both).not.toContain('也动过')
  expect(row.textContent).toContain('手机登录验证')
  expect(row.textContent).toContain('先排查原因')
  const line = '逐一检查所有手机机型在几种网络环境下登录的结果'.repeat(3)
  expect(placeLine({ ...p, line })).toBe('没做成，先排查原因 · ' + line)
  expect(row.textContent).toContain('10 分钟前')
  expect(onSituation).toHaveBeenLastCalledWith('一件需要查看。', false, false)
  row.click()
  expect(onOpen).toHaveBeenCalledExactlyOnceWith({ kind: 'matter', id: 'check' })
})

it('进展指向的会话已不在话题里，不打开别的任务', async () => {
  const p = place('登录', { progress: { state: 'quiet', at: NOW, blocked: 1, summary: '可能卡住', next: '先看最后的动静', target: { kind: 'terminal', id: 'gone' } } })
  const { onOpen, onSelect } = mount({ places: [p], version: '1' })
  await strip!.refresh()
  document.querySelector<HTMLButtonElement>('.place-row')!.click()
  expect(onOpen).not.toHaveBeenCalled()
  expect(onSelect).not.toHaveBeenCalledWith(p)
})

it('能用的小结保留下一步，旧轮次或另一条会话的小结不能盖住本轮', () => {
  const p = place('登录', { line: '手机登录验证', status: 'replied', sessionIds: ['s1'],
    progress: { state: 'reported', blocked: 0, at: NOW, target: { kind: 'terminal', id: 's1' }, summary: '已有回报', next: '核对结果' } })
  const draw = (sessionId: string, at: number) => renderPlacesHtml([{ ...p, recap: { source: 'cc', text: '填完了表单', sessionId, at, awayFrom: NOW - MIN } }],
    { selected: null, stale: false, now: NOW })
  expect(draw('s1', NOW)).toContain('填完了表单')
  expect(draw('s1', NOW)).toContain('核对结果')
  expect(draw('s1', NOW)).toContain('核对结果 · 填完了表单')
  expect(draw('s1', NOW - MIN)).not.toContain('填完了表单')
  expect(draw('s2', NOW)).not.toContain('填完了表单')
})
