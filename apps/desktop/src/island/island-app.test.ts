// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { COLLAPSE_DELAY_MS, mountIsland } from './island-app.js'
import { ACK_FRONT_MS, CUE_ASKED_MS, CUE_HEIGHT, PANEL_WIDTH, QUIET_MS, WING_CALM, WING_COUNT } from './island-model.js'
import type { IslandHostHandlers } from './island-host.js'

type Row = Record<string, unknown>
const NOW = Date.parse('2026-12-14T10:00:00Z')
const MIN = 60_000
const ITERM = 'com.googlecode.iterm2'
const SECRET = 'rm -rf ./very-private-folder'

const row = (over: Row = {}): Row => ({
  session_id: 's1', source: 'claude', displayName: 'Claude Code', status: 'running', stale: false, project: 'wechat-cc', cwd: '/w/wechat-cc',
  machine: 'laptop', origin_agent: null, last_summary: null, last_event_at: NOW - MIN, last_prompt_at: NOW - 2 * MIN, pending: null, ...over,
})
const asking = (id: string, over: Row = {}): Row => row({
  session_id: id, status: 'waiting', last_event_at: NOW, pending: { tool: 'Bash', summary: SECRET, since: NOW },
  can_focus: true, terminal_app: ITERM, ...over,
})

function setup(opts: { storage?: Map<string, string>, lateLayout?: boolean, quota?: () => Promise<string[]> } = {}) {
  const root = document.createElement('main')
  document.body.replaceChildren(root)
  const subs = new Set<(rows: any) => void>()
  const feed = { subscribe: (cb: (rows: any) => void) => { subs.add(cb); return () => { subs.delete(cb) } }, start: vi.fn(), stop: vi.fn() }
  let handlers!: IslandHostHandlers
  const host = { preview: false, connect: vi.fn(async (h: IslandHostHandlers) => { handlers = h; if (!opts.lateLayout) h.onLayout({ notchWidth: 200, barHeight: 32 }) }), setSize: vi.fn(), quota: vi.fn(opts.quota ?? (async () => [])) }
  const focus = vi.fn(async (_id: string): Promise<any> => ({ ok: true, method: 'select' }))
  const store = opts.storage ?? new Map<string, string>()
  const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v) }, removeItem: (k: string) => { store.delete(k) } }
  const island = mountIsland({ root, feed, host, focus, storage })
  const $ = (sel: string) => root.querySelector(sel) as HTMLElement
  return {
    root, feed, host, focus, store, island, $,
    emit: (rows: Row[] | null) => { for (const cb of [...subs]) cb(rows) },
    pointer: (inside: boolean, at?: { x: number, y: number }) => handlers.onPointer(inside, at),
    front: (bundleId: string | null) => handlers.onFrontmost(bundleId),
    layout: (notchWidth: number, barHeight: number) => handlers.onLayout({ notchWidth, barHeight }),
    count: () => root.querySelector('.island-count')?.textContent ?? '',
    lastSize: () => host.setSize.mock.calls.at(-1)?.[0],
    click: (sel: string) => { ($(sel) as HTMLElement).dispatchEvent(new MouseEvent('click', { bubbles: true })) },
    rowsText: () => [...root.querySelectorAll('.island-row')].map(li => li.textContent),
  }
}

describe('小岛', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(NOW) })
  afterEach(() => { vi.useRealTimers(); document.body.replaceChildren() })

  it('没人在等是个暗点(有会话在跑也一样);有人在等亮起来,出来源图标和数字', async () => {
    const t = setup(); await vi.advanceTimersByTimeAsync(0)
    expect(t.feed.start).toHaveBeenCalledTimes(1)
    t.emit([row()])
    expect(t.root.dataset.tone).toBe('calm')
    expect(t.$('#island-bar').getAttribute('aria-label')).toBe('没有会话在等你')
    expect(t.$('#island-panel').getAttribute('aria-label')).toBe('会话')
    expect(t.count()).toBe('')
    expect(t.lastSize()).toEqual({ width: 200 + 2 * WING_CALM, height: 32 })
    t.emit([row(), asking('a'), asking('b', { source: 'codex', displayName: 'Codex' })])
    expect(t.root.dataset.tone).toBe('waiting')
    expect(t.count()).toBe('2')
    expect([...t.root.querySelectorAll('#island-count [data-agent]')].map(el => el.getAttribute('data-agent'))).toEqual(['claude', 'codex'])
    expect(t.$('#island-bar').getAttribute('aria-label')).toBe('2 条会话在等你')
  })

  it('收起时不出现任何命令或对话内容:只有图标、项目名和数字(提示那一行也一样)', async () => {
    const t = setup(); await vi.advanceTimersByTimeAsync(0)
    t.emit([row({ session_id: 'a', last_summary: '这是一句私下的话' })])
    t.emit([asking('a')])
    expect(t.$('#island-cue').hidden).toBe(false)
    expect(t.$('#island-cue').textContent).toBe('wechat-cc 在等你')
    expect(t.root.innerHTML).not.toContain(SECRET)
    expect(t.root.innerHTML).not.toContain('私下的话')
    // 展开以后才看得到它问的那一项
    t.pointer(true)
    expect(t.root.innerHTML).toContain(SECRET)
  })

  it('新来一问:提示 4 秒,窗口多出一行,然后收回成数字;刚打开时之前就在等的不补报', async () => {
    const t = setup(); await vi.advanceTimersByTimeAsync(0)
    t.emit([asking('old')])
    expect(t.$('#island-cue').hidden).toBe(true)
    expect(t.count()).toBe('1')
    t.emit([asking('old'), asking('new', { project: 'aimeter', pending: { tool: 'Bash', summary: 'ls', since: NOW + 1 }, last_event_at: NOW + 1 })])
    expect(t.$('#island-cue').textContent).toBe('aimeter 在等你')
    expect(t.root.dataset.cue).toBe('true')
    expect(t.lastSize()).toEqual({ width: 200 + 2 * WING_COUNT, height: 32 + CUE_HEIGHT })
    await vi.advanceTimersByTimeAsync(CUE_ASKED_MS)
    expect(t.$('#island-cue').hidden).toBe(true)
    expect(t.lastSize()).toEqual({ width: 200 + 2 * WING_COUNT, height: 32 })
    expect(t.count()).toBe('2')
  })

  it('鼠标移上去展开成三组;移开 0.6 秒后收起,中途又移回来就不收', async () => {
    const t = setup(); await vi.advanceTimersByTimeAsync(0)
    t.emit([
      asking('a'), row({ session_id: 'b', project: 'site' }),
      row({ session_id: 'c', project: 'notes', status: 'idle', last_event_at: NOW - 3 * MIN, last_prompt_at: NOW - 5 * MIN, last_summary: '改好了,测试全绿' }),
    ])
    expect(t.$('#island-panel').hidden).toBe(true)
    t.pointer(true)
    expect(t.root.dataset.expanded).toBe('true')
    expect([...t.root.querySelectorAll('.island-group')].map(h => h.textContent)).toEqual(['在等你', '在做', '刚做完'])
    const [waiting, running, done] = t.rowsText()
    expect(waiting).toContain('wechat-cc'); expect(waiting).toContain(SECRET); expect(waiting).toContain('刚刚')
    expect(running).toContain('site'); expect(running).toContain('在做'); expect(running).toContain('2 分钟')
    expect(done).toContain('notes'); expect(done).toContain('改好了,测试全绿'); expect(done).toContain('3 分钟前')
    expect(t.$('.island-footer-count').textContent).toBe('1 条在等你,1 条在做')
    expect(t.lastSize().width).toBe(PANEL_WIDTH)
    expect(t.lastSize().height).toBeGreaterThan(32 + 100)
    t.pointer(false)
    await vi.advanceTimersByTimeAsync(COLLAPSE_DELAY_MS - 100)
    t.pointer(true)
    await vi.advanceTimersByTimeAsync(COLLAPSE_DELAY_MS)
    expect(t.root.dataset.expanded).toBe('true')
    t.pointer(false)
    await vi.advanceTimersByTimeAsync(COLLAPSE_DELAY_MS)
    expect(t.root.dataset.expanded).toBe('false')
    // 收起以后列表不留在页面里(外面那一层壳还在,里面是空的)
    expect(t.$('#island-panel .island-panel-body').innerHTML).toBe('')
    expect(t.$('#island-panel').textContent).toBe('')
  })

  it('派出去的小助手还在做:写上几个;自己说完了、它们没完的不写做完了', async () => {
    const t = setup(); await vi.advanceTimersByTimeAsync(0)
    t.pointer(true)
    t.emit([row({ session_id: 'r', helpers: 3 }), row({ session_id: 'd', status: 'idle', last_summary: '好了', helpers: 2 })])
    expect([...t.root.querySelectorAll('.island-row-what')].map(e => e.textContent)).toEqual(['在做 · 3 个小助手', '还有 2 个小助手在做'])
  })

  it('点一行:跳回那条会话,这一问不再计数,小岛收起;鼠标离开过一次才会再展开', async () => {
    const t = setup(); await vi.advanceTimersByTimeAsync(0)
    t.emit([asking('a'), asking('b', { project: 'aimeter' })])
    t.pointer(true)
    t.click('[data-session="a"]')
    await vi.advanceTimersByTimeAsync(0)
    expect(t.focus).toHaveBeenCalledWith('a')
    expect(t.root.dataset.expanded).toBe('false')
    expect(t.count()).toBe('1')
    t.pointer(true)   // 宿主还在说「鼠标在上面」:不许又弹开
    expect(t.root.dataset.expanded).toBe('false')
    t.pointer(false); t.pointer(true)
    expect(t.root.dataset.expanded).toBe('true')
    expect(t.rowsText()[0]).toContain('你去看过了')
    expect(t.root.querySelector('.island-row')?.getAttribute('data-tone')).toBe('seen')
  })

  it('展开的三组都显示程序名，名称按纯文本处理，未查到时不留空位', () => {
    const t = setup()
    t.emit([
      asking('ask', { host: { kind: 'terminal', name: 'Warp' } }),
      row({ session_id: 'run', host: { kind: 'editor', name: 'VS Code' } }),
      row({ session_id: 'done', status: 'idle', host: { kind: 'app', name: '<Example>' } }),
      row({ session_id: 'unknown', host: { kind: 'app' } }),
    ])
    expect(t.root.textContent).not.toContain('Warp')
    t.pointer(true)
    expect([...t.root.querySelectorAll('.island-row-host')].map(el => el.textContent)).toEqual(['Warp', 'VS Code', '<Example>'])
    expect(t.root.querySelector('example')).toBeNull()
  })

  it.each([
    ['Example', 'app_unavailable', '暂时打不开 Example，请重试'],
    ['Example', 'no_location', '这条会话没报过它在哪，跳不过去'],
    ['Terminal', 'automation_denied', '请在系统设置的「自动化」里允许 CC 控制 Terminal'],
    [undefined, 'automation_denied', '请在系统设置的「自动化」里允许 CC 控制那个程序'],
  ])('跳回时按程序名说明进度和结果 (%s, %s)', async (name, reason, expected) => {
    const t = setup()
    t.emit([asking('ask', { host: { kind: 'app', name } })])
    t.pointer(true)
    t.focus.mockResolvedValueOnce({ ok: reason === 'automation_denied', reason })
    t.click('[data-session="ask"]')
    expect(t.$('.island-row-note').textContent).toBe(name ? `正在回到 ${name}…` : '正在找这条会话…')
    await vi.advanceTimersByTimeAsync(0)
    expect(t.$('.island-row-note').textContent).toBe(expected)
    expect(t.root.dataset.expanded).toBe('true')
  })

  it('跳不过去就照实说,不假装跳了:别的电脑上的、没报过位置的、找不到的', async () => {
    const t = setup(); await vi.advanceTimersByTimeAsync(0)
    t.emit([
      asking('remote', { origin_agent: 'remote', machine: '远端', can_focus: undefined }),
      asking('nowhere', { can_focus: undefined, terminal_app: undefined }),
      asking('gone'),
    ])
    t.pointer(true)
    expect(t.rowsText()[0]).toContain('那边')
    t.click('[data-session="remote"]'); await vi.advanceTimersByTimeAsync(0)
    t.click('[data-session="nowhere"]'); await vi.advanceTimersByTimeAsync(0)
    expect(t.focus).not.toHaveBeenCalled()
    t.focus.mockResolvedValueOnce({ ok: false, method: 'none', reason: 'not_found' })
    t.click('[data-session="gone"]'); await vi.advanceTimersByTimeAsync(0)
    const notes = [...t.root.querySelectorAll('.island-row-note')].map(p => p.textContent)
    expect(notes).toEqual(['这条会话在另一台电脑上(远端)', '这条会话没报过它在哪，跳不过去', '找不到那个窗口了'])
    expect(t.root.dataset.expanded).toBe('true')
    // 接口本身炸了也有话说
    t.focus.mockRejectedValueOnce(new Error('daemon_down'))
    t.click('[data-session="gone"]'); await vi.advanceTimersByTimeAsync(0)
    expect(t.root.querySelectorAll('.island-row-note')[2]?.textContent).toBe('暂时回不去，请重试')
  })

  it('会话所在的终端被切到最前面待满 5 秒:那一问算去看过,数字熄掉;别的 app 在前面不算', async () => {
    const t = setup(); await vi.advanceTimersByTimeAsync(0)
    t.emit([asking('a')])
    t.front('com.apple.Safari')
    await vi.advanceTimersByTimeAsync(ACK_FRONT_MS * 2)
    expect(t.count()).toBe('1')
    t.front(ITERM)
    await vi.advanceTimersByTimeAsync(ACK_FRONT_MS - 100)
    expect(t.count()).toBe('1')
    await vi.advanceTimersByTimeAsync(100)
    expect(t.count()).toBe('')
    expect(t.root.dataset.tone).toBe('calm')
    // 同一条会话再问一次是新的一问:终端还在最前面,提示完再过 5 秒又熄掉
    t.emit([asking('a', { pending: { tool: 'Bash', summary: 'ls', since: Date.now() }, last_event_at: Date.now() })])
    expect(t.count()).toBe('1')
    await vi.advanceTimersByTimeAsync(ACK_FRONT_MS)
    expect(t.count()).toBe('')
  })

  it('联系不上后台:空心的点,不留上一次的数和行;恢复以后之前就在等的不补报', async () => {
    const t = setup(); await vi.advanceTimersByTimeAsync(0)
    t.emit([asking('a')])
    t.emit(null)
    expect(t.root.dataset.tone).toBe('down')
    expect(t.count()).toBe('')
    expect(t.$('#island-bar').getAttribute('aria-label')).toBe('联系不上 CC')
    t.pointer(true)
    expect(t.$('#island-panel').textContent).toContain('联系不上 CC')
    expect(t.root.querySelectorAll('.island-row')).toHaveLength(0)
    t.pointer(false); await vi.advanceTimersByTimeAsync(COLLAPSE_DELAY_MS)
    t.emit([asking('a'), asking('b')])
    expect(t.count()).toBe('2')
    expect(t.$('#island-cue').hidden).toBe(true)
  })

  it('先安静一小时:不再提示,数字照常;重开也记得;再点一次恢复', async () => {
    const t = setup(); await vi.advanceTimersByTimeAsync(0)
    t.emit([row({ session_id: 'a' })])
    t.pointer(true)
    expect(t.$('.island-quiet').textContent).toBe('先安静一小时')
    t.click('.island-quiet')
    expect(t.$('.island-quiet').textContent).toBe('恢复提示')
    expect(Number([...t.store.values()][0])).toBe(NOW + QUIET_MS)
    t.pointer(false); await vi.advanceTimersByTimeAsync(COLLAPSE_DELAY_MS)
    t.emit([asking('a')])
    expect(t.$('#island-cue').hidden).toBe(true)
    expect(t.count()).toBe('1')
    t.island.destroy()
    // 重开:存着的时间还没到,照样安静
    const again = setup({ storage: t.store }); await vi.advanceTimersByTimeAsync(0)
    again.emit([row({ session_id: 'b' })]); again.emit([asking('b')])
    expect(again.$('#island-cue').hidden).toBe(true)
    again.pointer(true); again.click('.island-quiet')
    expect(again.store.size).toBe(0)
    again.pointer(false); await vi.advanceTimersByTimeAsync(COLLAPSE_DELAY_MS)
    again.emit([asking('b'), asking('c', { project: 'notes', pending: { tool: 'Bash', summary: 'ls', since: Date.now() }, last_event_at: Date.now() })])
    expect(again.$('#island-cue').textContent).toBe('notes 在等你')
  })

  it('没有刘海的屏:菜单栏正中的小胶囊;换了屏幕跟着变', async () => {
    const t = setup(); await vi.advanceTimersByTimeAsync(0)
    t.emit([row()])
    t.layout(0, 24)
    expect(t.lastSize()).toEqual({ width: 2 * WING_CALM, height: 24 })
    expect(t.root.style.getPropertyValue('--island-notch')).toBe('0px')
    t.layout(180, 38)
    expect(t.lastSize()).toEqual({ width: 180 + 2 * WING_CALM, height: 38 })
  })

  it('没有会话:展开告诉人怎么让它出现;项目名里的尖括号照原样显示成字', async () => {
    const t = setup(); await vi.advanceTimersByTimeAsync(0)
    t.emit([])
    t.pointer(true)
    expect(t.$('.island-empty').textContent).toBe('现在没有会话在跑。在终端或 app 里开一条 Claude Code 或 Codex，它会出现在这里。')
    t.emit([asking('x', { project: '<img src=x onerror=alert(1)>' })])
    expect(t.root.querySelector('.island-row img')).toBeNull()
    expect(t.$('.island-row-project').textContent).toBe('<img src=x onerror=alert(1)>')
  })

  it('鼠标底下那一行有底色:位置是宿主报的,列表重画以后还在;移开就没了', async () => {
    const t = setup(); await vi.advanceTimersByTimeAsync(0)
    t.emit([asking('a'), asking('b', { project: 'aimeter' })])
    // happy-dom 不排版:假装每一行高 34、从 56 往下排,按 y 找元素。
    const at = (_x: number, y: number) => {
      const mains = [...t.root.querySelectorAll('.island-row-main')]
      return y >= 300 ? t.root.querySelector('.island-quiet') : mains[Math.floor((y - 56) / 34)]?.querySelector('.island-row-project') ?? null
    }
    ;(document as any).elementFromPoint = at
    const hovered = () => [...t.root.querySelectorAll('[data-hover="true"]')].map(el => el.getAttribute('data-session') ?? el.className)
    t.pointer(true, { x: 200, y: 16 })
    expect(hovered()).toEqual([])
    t.pointer(true, { x: 200, y: 60 })
    expect(hovered()).toEqual(['a'])
    t.pointer(true, { x: 200, y: 95 })
    expect(hovered()).toEqual(['b'])
    // 后台推来新的一份,列表整个重画:底色跟着鼠标的位置重新标上
    t.emit([asking('a'), asking('b', { project: 'aimeter', last_event_at: NOW + 1 })])
    expect(hovered()).toEqual(['b'])
    t.pointer(true, { x: 380, y: 310 })
    expect(hovered()).toEqual(['island-quiet'])
    t.pointer(false)
    expect(hovered()).toEqual([])
    delete (document as any).elementFromPoint
  })

  it('额度快用完的那一家:展开时那几行多一个红点;别的电脑上的会话不画,收起时不画,窗口大小不变', async () => {
    let critical = ['codex']
    const t = setup({ quota: async () => critical }); await vi.advanceTimersByTimeAsync(0)
    t.emit([asking('a'), asking('b', { source: 'codex', displayName: 'Codex', project: 'api' }), row({ session_id: 'c', source: 'codex', project: 'web' }),
      row({ session_id: 'd', source: 'codex', project: 'far', origin_agent: 'desk', machine: 'desk' })])
    const dotted = () => [...t.root.querySelectorAll('.island-row')].filter(li => li.querySelector('.island-row-quota')).map(li => li.querySelector('.island-row-project')!.textContent)
    // 收起:没问过宿主,也没有红点
    expect(t.host.quota).not.toHaveBeenCalled()
    expect(t.root.querySelector('.island-row-quota')).toBeNull()
    t.pointer(true)
    const size = t.lastSize()
    expect(dotted()).toEqual([])
    await vi.advanceTimersByTimeAsync(0)
    expect(t.host.quota).toHaveBeenCalledTimes(1)
    expect(dotted()).toEqual(['api', 'web'])
    expect(t.$('.island-row-quota').getAttribute('aria-label')).toBe('这一家的额度快用完了')
    expect(t.lastSize()).toEqual(size)
    // 展开着的时候不反复去读;收起再展开才读下一次,这回没有提醒了
    await vi.advanceTimersByTimeAsync(60_000)
    expect(t.host.quota).toHaveBeenCalledTimes(1)
    t.pointer(false); await vi.advanceTimersByTimeAsync(COLLAPSE_DELAY_MS)
    expect(t.root.querySelector('.island-row-quota')).toBeNull()
    critical = []
    t.pointer(true); await vi.advanceTimersByTimeAsync(0)
    expect(t.host.quota).toHaveBeenCalledTimes(2)
    expect(dotted()).toEqual([])
  })

  it('读额度读不到(宿主报错):什么都不画,列表照常;慢回来的旧答案不盖掉新的', async () => {
    const t = setup({ quota: async () => { throw new Error('unreadable') } }); await vi.advanceTimersByTimeAsync(0)
    t.emit([asking('a')])
    t.pointer(true); await vi.advanceTimersByTimeAsync(0)
    expect(t.rowsText()).toHaveLength(1)
    expect(t.root.querySelector('.island-row-quota')).toBeNull()

    const answers: Array<(list: string[]) => void> = []
    const slow = setup({ quota: () => new Promise<string[]>(resolve => { answers.push(resolve) }) }); await vi.advanceTimersByTimeAsync(0)
    slow.emit([asking('a')])
    slow.pointer(true); await vi.advanceTimersByTimeAsync(0)
    slow.pointer(false); await vi.advanceTimersByTimeAsync(COLLAPSE_DELAY_MS)
    slow.pointer(true); await vi.advanceTimersByTimeAsync(0)
    expect(answers).toHaveLength(2)
    answers[1]!([]); await vi.advanceTimersByTimeAsync(0)
    answers[0]!(['claude']); await vi.advanceTimersByTimeAsync(0)
    expect(slow.root.querySelector('.island-row-quota')).toBeNull()
  })

  it('宿主还没说刘海多宽之前不报大小(真窗口头一次报大小才露面,不拿默认的数先露一下)', async () => {
    const t = setup({ lateLayout: true }); await vi.advanceTimersByTimeAsync(0)
    t.emit([asking('a')])
    expect(t.host.setSize).not.toHaveBeenCalled()
    t.layout(185, 32)
    expect(t.host.setSize).toHaveBeenCalledTimes(1)
    expect(t.lastSize()).toEqual({ width: 185 + 2 * WING_COUNT, height: 32 })
  })

  it('同一个大小不重复告诉宿主;destroy 之后不再动', async () => {
    const t = setup(); await vi.advanceTimersByTimeAsync(0)
    t.emit([row()])
    const calls = t.host.setSize.mock.calls.length
    t.emit([row({ last_event_at: NOW })])
    expect(t.host.setSize.mock.calls.length).toBe(calls)
    t.island.destroy()
    expect(t.feed.stop).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })
})
