// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mountIslandSwitch } from './island-switch.js'

const NOTE = '还在试。'
function setup(invoke: (command: string, args: Record<string, unknown>) => Promise<any>) {
  document.body.innerHTML = `<button id="t" role="switch" aria-checked="false" hidden>屏幕顶上的小岛</button><p id="n" hidden>${NOTE}</p>`
  const toggle = document.getElementById('t') as HTMLElement, note = document.getElementById('n') as HTMLElement
  const spy = vi.fn(invoke)
  mountIslandSwitch({ toggle, note, invoke: spy })
  return { toggle, note, invoke: spy, settle: () => new Promise(resolve => setTimeout(resolve, 0)) }
}

describe('小岛的开关', () => {
  afterEach(() => { document.body.replaceChildren() })

  it('宿主说这台电脑有小岛才露面,并照它说的显示开没开', async () => {
    const t = setup(async () => ({ supported: true, enabled: true }))
    expect(t.toggle.hidden).toBe(true)
    await t.settle()
    expect(t.invoke).toHaveBeenCalledWith('island_status', {})
    expect(t.toggle.hidden).toBe(false)
    expect(t.note.hidden).toBe(false)
    expect(t.toggle.getAttribute('aria-checked')).toBe('true')
  })

  it('别的系统、问不到宿主:一直藏着', async () => {
    const other = setup(async () => ({ supported: false, enabled: false }))
    await other.settle()
    expect(other.toggle.hidden).toBe(true)
    expect(other.note.hidden).toBe(true)
    const broken = setup(async () => { throw new Error('unknown command') })
    await broken.settle()
    expect(broken.toggle.hidden).toBe(true)
    const empty = setup(async () => undefined)
    await empty.settle()
    expect(empty.toggle.hidden).toBe(true)
  })

  it('点一下:告诉宿主开或关,按它回来的结果显示', async () => {
    let enabled = false
    const t = setup(async (command, args) => {
      if (command === 'island_set_enabled') enabled = args.enabled === true
      return { supported: true, enabled }
    })
    await t.settle()
    expect(t.toggle.getAttribute('aria-checked')).toBe('false')
    t.toggle.click()
    await t.settle()
    expect(t.invoke).toHaveBeenLastCalledWith('island_set_enabled', { enabled: true })
    expect(t.toggle.getAttribute('aria-checked')).toBe('true')
    t.toggle.click()
    await t.settle()
    expect(t.invoke).toHaveBeenLastCalledWith('island_set_enabled', { enabled: false })
    expect(t.toggle.getAttribute('aria-checked')).toBe('false')
  })

  it('没开成:开关留在关,照实说;下一次点之前把说明换回来', async () => {
    let fail = true
    const t = setup(async command => {
      if (command === 'island_set_enabled' && fail) throw new Error('the island window could not become a non-activating panel')
      return { supported: true, enabled: command === 'island_set_enabled' }
    })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await t.settle()
    t.toggle.click()
    await t.settle()
    expect(t.toggle.getAttribute('aria-checked')).toBe('false')
    expect(t.note.textContent).toContain('小岛没打开')
    // 原始报错不给人看
    expect(t.note.textContent).not.toContain('panel')
    fail = false
    t.toggle.click()
    await t.settle()
    expect(t.toggle.getAttribute('aria-checked')).toBe('true')
    expect(t.note.textContent).toBe(NOTE)
    warn.mockRestore()
  })

  it('上一次还没回来时再点不重复发', async () => {
    let release!: (value: unknown) => void
    const t = setup(command => (command === 'island_set_enabled' ? new Promise(resolve => { release = resolve }) : Promise.resolve({ supported: true, enabled: false })))
    await t.settle()
    t.toggle.click(); t.toggle.click(); t.toggle.click()
    await t.settle()
    expect(t.invoke.mock.calls.filter(([command]) => command === 'island_set_enabled')).toHaveLength(1)
    release({ supported: true, enabled: true })
    await t.settle()
    expect(t.toggle.getAttribute('aria-checked')).toBe('true')
  })

  it('应用菜单那边开了或关了:宿主说一声,这里的开关跟上;听不到也不碍事', async () => {
    document.body.innerHTML = '<button id="t" role="switch" aria-checked="false" hidden>屏幕顶上的小岛</button><p id="n" hidden>还在试。</p>'
    const toggle = document.getElementById('t') as HTMLElement, note = document.getElementById('n') as HTMLElement
    const heard = new Map<string, (event: any) => void>()
    mountIslandSwitch({ toggle, note, invoke: async () => ({ supported: true, enabled: false }), listen: async (name, callback) => { heard.set(name, callback) } })
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(toggle.getAttribute('aria-checked')).toBe('false')
    heard.get('island://status')!({ payload: { supported: true, enabled: true } })
    expect(toggle.getAttribute('aria-checked')).toBe('true')
    heard.get('island://status')!({ payload: { supported: true, enabled: false } })
    expect(toggle.getAttribute('aria-checked')).toBe('false')
    // 宿主的事件接口坏了:开关照常能用
    const broken = setup(async () => ({ supported: true, enabled: true }))
    mountIslandSwitch({ toggle: broken.toggle, note: broken.note, invoke: broken.invoke, listen: () => { throw new Error('no events') } })
    await broken.settle()
    expect(broken.toggle.getAttribute('aria-checked')).toBe('true')
  })

  it('页面上没有这个开关(别的窗口复用同一份脚本)就什么都不做', () => {
    const invoke = vi.fn(async (_command: string, _args: Record<string, unknown>) => ({ supported: true, enabled: true }))
    mountIslandSwitch({ toggle: null, note: null, invoke })
    expect(invoke).not.toHaveBeenCalled()
  })
})
