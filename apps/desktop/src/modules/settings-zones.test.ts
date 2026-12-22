// @vitest-environment happy-dom
// 设置面板的四个区(2026-12-21 桌面设置重排):左栏切区、记住上次停的区、深链覆盖、上下键、点左栏不关面板。
import { readFileSync } from 'node:fs'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const html = readFileSync('apps/desktop/src/index.html', 'utf8')
const body = html.match(/<body[^>]*>([\s\S]*)<\/body>/)![1]!.replace(/<script[\s\S]*?<\/script>/g, '')

const visibleZones = () => [...document.querySelectorAll('.settings-zone')].filter(z => !z.hasAttribute('hidden')).map(z => z.id)
const tab = (z: string) => document.getElementById('settings-tab-' + z)!
const drawer = () => document.getElementById('settings-drawer')!

async function load() {
  const m = await import('./settings-drawer.js')
  m.wireSettingsDrawer({ onToggleChange: async () => true })
  return m
}

beforeEach(() => {
  vi.resetModules()
  document.body.innerHTML = body
})

describe('设置的四个区', () => {
  it('第一次打开停在「和 CC」,之后记住上次停的区', async () => {
    const m = await load()
    m.openSettingsDrawer()
    expect(visibleZones()).toEqual(['settings-zone-cc'])
    m.selectSettingsZone('pref'); m.closeSettingsDrawer(); m.openSettingsDrawer()
    expect(visibleZones()).toEqual(['settings-zone-pref'])
    expect(tab('pref').getAttribute('aria-selected')).toBe('true')
    expect(tab('pref').getAttribute('tabindex')).toBe('0')
    expect(tab('cc').getAttribute('aria-selected')).toBe('false')
    expect(tab('cc').getAttribute('tabindex')).toBe('-1')
  })

  it('深链指定的区覆盖记住的区', async () => {
    const m = await load()
    m.openSettingsDrawer(); m.selectSettingsZone('pref'); m.closeSettingsDrawer()
    m.openSettingsDrawer('conn')
    expect(visibleZones()).toEqual(['settings-zone-conn'])
  })

  it('左栏上下键换区并循环', async () => {
    const m = await load()
    m.openSettingsDrawer('acct')
    tab('acct').focus()
    tab('acct').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
    expect(visibleZones()).toEqual(['settings-zone-cc'])
    expect(document.activeElement?.id).toBe('settings-tab-cc')
    tab('cc').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }))
    expect(visibleZones()).toEqual(['settings-zone-acct'])
    expect(document.activeElement?.id).toBe('settings-tab-acct')
  })

  it('点左栏不会把面板关掉', async () => {
    const m = await load()
    m.openSettingsDrawer()
    tab('conn').click()
    expect(drawer().classList.contains('is-open')).toBe(true)
    expect(visibleZones()).toEqual(['settings-zone-conn'])
  })

  it('连接检查深链切到「连接」并展开「连不上时」', async () => {
    const m = await load()
    m.openSettingsDrawer('pref')
    m.openSettingsConnectionChecks(() => null)
    expect(visibleZones()).toEqual(['settings-zone-conn'])
    expect((document.getElementById('settings-connection-checks') as HTMLDetailsElement).open).toBe(true)
  })

  it('项目管理去掉了', () => {
    expect(document.getElementById('projects-admin-list')).toBeNull()
  })
})
