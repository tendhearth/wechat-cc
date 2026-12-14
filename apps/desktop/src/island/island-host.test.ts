// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest'
import { DEFAULT_LAYOUT, createIslandHost, readLayout, readQuota } from './island-host.js'
import type { IslandHostHandlers } from './island-host.js'

type Seen = boolean | [number, number]
// 记下每一次:不在上面记 false,在上面记它在小岛里的位置。
const handlers = (): IslandHostHandlers & { pointer: Seen[], front: Array<string | null>, layouts: unknown[] } => {
  const pointer: Seen[] = [], front: Array<string | null> = [], layouts: unknown[] = []
  return { pointer, front, layouts, onPointer: (inside, at) => { pointer.push(inside ? (at ? [at.x, at.y] : true) : false) }, onFrontmost: id => { front.push(id) }, onLayout: layout => { layouts.push(layout) } }
}

describe('readLayout', () => {
  it('读不懂的数退回默认;离谱的数夹住', () => {
    expect(readLayout(null)).toEqual(DEFAULT_LAYOUT)
    expect(readLayout({ notch_width: 'wide', bar_height: -3 })).toEqual(DEFAULT_LAYOUT)
    expect(readLayout({ notch_width: 185.4, bar_height: 37.6 })).toEqual({ notchWidth: 185, barHeight: 38 })
    expect(readLayout({ notch_width: 9000, bar_height: 2 })).toEqual({ notchWidth: 600, barHeight: 20 })
    // 没有刘海:宽度是 0,不是默认值
    expect(readLayout({ notch_width: 0, bar_height: 24 })).toEqual({ notchWidth: 0, barHeight: 24 })
  })
})

describe('readQuota', () => {
  it('只认一串家的 id;读不懂、不像 id 的、重复的都不要', () => {
    expect(readQuota({ critical: ['claude', 'codex'] })).toEqual(['claude', 'codex'])
    expect(readQuota({ critical: ['claude', 'claude', 7, null, '', 'Claude', 'a b', '<img>', 'x'.repeat(33)] })).toEqual(['claude'])
    for (const junk of [null, undefined, 'claude', ['claude'], {}, { critical: 'claude' }, { critical: { 0: 'claude' } }]) expect(readQuota(junk)).toEqual([])
    // 再多也只留前 16 家
    expect(readQuota({ critical: Array.from({ length: 40 }, (_, i) => `p${i}`) })).toHaveLength(16)
  })
})

describe('浏览器预览里的宿主', () => {
  // happy-dom 不排版:那一块的位置按它自己写上去的宽高算,靠上、水平居中在 560 宽的页面里。
  function preview(search = '?notch=200&bar=32') {
    const root = document.createElement('main')
    document.body.replaceChildren(root)
    root.getBoundingClientRect = () => {
      const width = parseFloat(root.style.width) || 0, height = parseFloat(root.style.height) || 0
      const left = (560 - width) / 2
      return { left, top: 0, right: left + width, bottom: height, width, height, x: left, y: 0, toJSON: () => ({}) } as DOMRect
    }
    const win: any = { location: { search } }
    const host = createIslandHost(win, root)
    const move = (x: number, y: number) => document.dispatchEvent(new MouseEvent('mousemove', { clientX: x, clientY: y, bubbles: true }))
    return { host, root, win, move }
  }

  it('刘海大小从地址栏读;最前面的 app 由 __islandLab.front 给', async () => {
    const p = preview('?notch=180&bar=30')
    const h = handlers()
    await p.host.connect(h)
    expect(p.host.preview).toBe(true)
    expect(h.layouts).toEqual([{ notchWidth: 180, barHeight: 30 }])
    p.win.__islandLab.front('com.googlecode.iterm2')
    expect(h.front).toEqual(['com.googlecode.iterm2'])
  })

  it('哪几家额度快用完了从地址栏读(?quota=claude,codex);没写就是没有', async () => {
    expect(await preview('?notch=200&bar=32&quota=claude,codex').host.quota()).toEqual(['claude', 'codex'])
    expect(await preview('?quota=CLAUDE,,ok').host.quota()).toEqual(['ok'])
    expect(await preview().host.quota()).toEqual([])
  })

  it('鼠标落进那一块才算在上面,进出各说一次', async () => {
    const p = preview()
    const h = handlers()
    await p.host.connect(h)
    p.host.setSize({ width: 336, height: 32 })
    p.move(280, 100)
    expect(h.pointer).toEqual([])
    // 那一块在 560 宽的页面里居中:左边缘在 112
    p.move(280, 16)
    p.move(280, 16)
    p.move(300, 20)
    expect(h.pointer).toEqual([[168, 16], [188, 20]])
    p.move(280, 100)
    expect(h.pointer).toEqual([[168, 16], [188, 20], false])
    // 鼠标出了页面也算离开
    p.move(280, 16)
    document.documentElement.dispatchEvent(new MouseEvent('mouseleave'))
    expect(h.pointer).toEqual([[168, 16], [188, 20], false, [168, 16], false])
  })

  it('那一块缩回去、鼠标没动:照样算离开(点一行收起以后就是这样)', async () => {
    const p = preview()
    const h = handlers()
    await p.host.connect(h)
    p.host.setSize({ width: 420, height: 240 })
    p.move(200, 70)
    expect(h.pointer).toEqual([[130, 70]])
    p.host.setSize({ width: 336, height: 32 })
    expect(h.pointer).toEqual([[130, 70], false])
    expect(p.win.__islandLab.size).toEqual({ width: 336, height: 32 })
    // 反过来:那一块长到鼠标底下,算进来
    p.host.setSize({ width: 420, height: 240 })
    expect(h.pointer).toEqual([[130, 70], false, [130, 70]])
  })
})

describe('桌面宿主', () => {
  it('先听好三样事件,再要现成的那一份', async () => {
    const order: string[] = []
    const listeners = new Map<string, (e: unknown) => void>()
    const invoke = vi.fn(async (cmd: string, _args?: unknown) => {
      order.push(`invoke:${cmd}`)
      return cmd === 'island_layout' ? { notch_width: 190, bar_height: 37, inside: true, frontmost: 'com.apple.Terminal' } : null
    })
    const win: any = { __TAURI__: { core: { invoke }, event: { listen: async (name: string, cb: (e: unknown) => void) => { order.push(`listen:${name}`); listeners.set(name, cb) } } } }
    const host = createIslandHost(win, document.createElement('main'))
    const h = handlers()
    await host.connect(h)
    expect(host.preview).toBe(false)
    expect(order).toEqual(['listen:island://pointer', 'listen:island://frontmost', 'listen:island://layout', 'invoke:island_layout'])
    expect(h.layouts).toEqual([{ notchWidth: 190, barHeight: 37 }])
    expect(h.front).toEqual(['com.apple.Terminal'])
    expect(h.pointer).toEqual([true])

    listeners.get('island://pointer')!({ payload: { inside: true, x: 154, y: 70 } })
    listeners.get('island://pointer')!({ payload: { inside: true, x: 'left' } })
    expect(h.pointer).toEqual([true, [154, 70], true])
    h.pointer.length = 1
    listeners.get('island://pointer')!({ payload: { inside: false, x: 3, y: 4 } })
    listeners.get('island://frontmost')!({ payload: { bundle_id: 'com.googlecode.iterm2' } })
    listeners.get('island://frontmost')!({ payload: {} })
    listeners.get('island://layout')!({ payload: { notch_width: 0, bar_height: 24 } })
    expect(h.pointer).toEqual([true, false])
    expect(h.front).toEqual(['com.apple.Terminal', 'com.googlecode.iterm2', null])
    expect(h.layouts[1]).toEqual({ notchWidth: 0, barHeight: 24 })

    host.setSize({ width: 336, height: 32 })
    expect(invoke).toHaveBeenLastCalledWith('island_set_size', { width: 336, height: 32 })
  })

  it('哪几家额度快用完了问宿主(island_quota);问不到、回得不像样都当没有', async () => {
    const replies: unknown[] = [{ critical: ['codex', 'codex', 'gemini'] }, { critical: 'codex' }]
    const invoke = vi.fn(async (_cmd: string) => { if (!replies.length) throw new Error('no such command'); return replies.shift() })
    const host = createIslandHost({ __TAURI__: { core: { invoke }, event: { listen: async () => {} } } }, document.createElement('main'))
    expect(await host.quota()).toEqual(['codex', 'gemini'])
    expect(invoke).toHaveBeenLastCalledWith('island_quota')
    expect(await host.quota()).toEqual([])
    expect(await host.quota()).toEqual([])
    expect(invoke).toHaveBeenCalledTimes(3)
  })
})
