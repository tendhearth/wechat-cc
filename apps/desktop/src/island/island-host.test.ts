// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest'
import { DEFAULT_LAYOUT, createIslandHost, readLayout } from './island-host.js'
import type { IslandHostHandlers } from './island-host.js'

const handlers = (): IslandHostHandlers & { pointer: boolean[], front: Array<string | null>, layouts: unknown[] } => {
  const pointer: boolean[] = [], front: Array<string | null> = [], layouts: unknown[] = []
  return { pointer, front, layouts, onPointer: inside => { pointer.push(inside) }, onFrontmost: id => { front.push(id) }, onLayout: layout => { layouts.push(layout) } }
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

  it('鼠标落进那一块才算在上面,进出各说一次', async () => {
    const p = preview()
    const h = handlers()
    await p.host.connect(h)
    p.host.setSize({ width: 336, height: 32 })
    p.move(280, 100)
    expect(h.pointer).toEqual([])
    p.move(280, 16)
    p.move(300, 20)
    expect(h.pointer).toEqual([true])
    p.move(280, 100)
    expect(h.pointer).toEqual([true, false])
    // 鼠标出了页面也算离开
    p.move(280, 16)
    document.documentElement.dispatchEvent(new MouseEvent('mouseleave'))
    expect(h.pointer).toEqual([true, false, true, false])
  })

  it('那一块缩回去、鼠标没动:照样算离开(点一行收起以后就是这样)', async () => {
    const p = preview()
    const h = handlers()
    await p.host.connect(h)
    p.host.setSize({ width: 420, height: 240 })
    p.move(200, 70)
    expect(h.pointer).toEqual([true])
    p.host.setSize({ width: 336, height: 32 })
    expect(h.pointer).toEqual([true, false])
    expect(p.win.__islandLab.size).toEqual({ width: 336, height: 32 })
    // 反过来:那一块长到鼠标底下,算进来
    p.host.setSize({ width: 420, height: 240 })
    expect(h.pointer).toEqual([true, false, true])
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

    listeners.get('island://pointer')!({ payload: { inside: false } })
    listeners.get('island://frontmost')!({ payload: { bundle_id: 'com.googlecode.iterm2' } })
    listeners.get('island://frontmost')!({ payload: {} })
    listeners.get('island://layout')!({ payload: { notch_width: 0, bar_height: 24 } })
    expect(h.pointer).toEqual([true, false])
    expect(h.front).toEqual(['com.apple.Terminal', 'com.googlecode.iterm2', null])
    expect(h.layouts[1]).toEqual({ notchWidth: 0, barHeight: 24 })

    host.setSize({ width: 336, height: 32 })
    expect(invoke).toHaveBeenLastCalledWith('island_set_size', { width: 336, height: 32 })
  })
})
