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

describe('每一行', () => {
  it('每个区只有短行名,开关说明藏起来但留作悬停和读屏', async () => {
    await load()
    const labels = (z: string) => [...document.querySelectorAll(`#settings-zone-${z} .settings-label`)].filter(e => !e.closest('.settings-group[hidden]')).map(e => e.textContent!.trim())
    expect(labels('cc')).toEqual(['AI', '谁能找 CC'])
    expect(labels('conn')).toEqual(['微信', '手机', '连不上时'])
    expect(labels('pref')).toEqual(['开机启动', '自动同意', '网络守护', '小结', '日历'])
    // 「账号」那一行由 account-setting.js 在账号功能开着时画(见 account-setting.test.ts)。
    expect(labels('acct')).toEqual(['会员', '关于'])
    for (const row of document.querySelectorAll('#settings-drawer .toggle-row')) {
      const sub = row.querySelector('.sub')!
      expect(sub.classList.contains('settings-hint'), row.outerHTML.slice(0, 80)).toBe(true)
      expect(row.querySelector('.settings-label')!.getAttribute('title')).toBe(sub.textContent!.replace(/\s+/g, ' ').trim())
    }
    for (const row of document.querySelectorAll('#settings-drawer .settings-row'))
      expect(row.querySelector('.settings-ic[data-hg-icon]'), row.outerHTML.slice(0, 80)).not.toBeNull()
  })

  it('一个能做的事都没少', () => {
    for (const id of ['dash-restart', 'dash-rebind', 'dash-test-conn', 'brain-selfcheck', 'dash-stop', 'settings-brain', 'settings-model', 'settings-owner-model', 'provider-model-settings', 'accounts-body', 'open-phone-settings', 'account-setting', 'license-key-input', 'license-activate-btn', 'license-upgrade-link', 'license-deactivate-btn', 'autostart-toggle', 'unattended-toggle', 'guard-toggle', 'recap-toggle', 'calendar-toggle', 'settings-version'])
      expect(document.querySelector(`#settings-drawer #${id}`), id).not.toBeNull()
    expect(document.getElementById('settings-drawer')!.textContent).not.toContain('插件给 CC 加能力')
  })

  it('重新连接和重新扫码不藏进折叠,检查类按钮在「连不上时」里', () => {
    for (const id of ['dash-restart', 'dash-rebind']) expect(document.getElementById(id)!.closest('details'), id).toBeNull()
    for (const id of ['dash-test-conn', 'brain-selfcheck', 'dash-connection-options'])
      expect(document.getElementById(id)!.closest('#settings-connection-checks'), id).not.toBeNull()
  })

  it('每个图标名都在图标表里', async () => {
    const { icon } = await import('./icons.js')
    for (const el of document.querySelectorAll('#settings-drawer [data-hg-icon]'))
      expect(icon(el.getAttribute('data-hg-icon')!), el.getAttribute('data-hg-icon')!).not.toBe('')
  })
})

describe('从别处带到设置', () => {
  it('换模型 / 找不到 AI 停在「和 CC」并展开 AI;文件访问到「连接」;网络守护到「偏好」', async () => {
    const m = await load()
    m.openSettingsDrawer('acct'); m.closeSettingsDrawer()
    m.openSettingsAt('model')
    expect(visibleZones()).toEqual(['settings-zone-cc'])
    expect((document.getElementById('settings-ai') as HTMLDetailsElement).open).toBe(true)
    ;(document.getElementById('settings-ai') as HTMLDetailsElement).open = false
    m.openSettingsAt('provider')
    expect(visibleZones()).toEqual(['settings-zone-cc'])
    expect((document.getElementById('settings-ai') as HTMLDetailsElement).open).toBe(true)
    m.openSettingsAt('access')
    expect(visibleZones()).toEqual(['settings-zone-conn'])
    m.openSettingsAt('guard')
    expect(visibleZones()).toEqual(['settings-zone-pref'])
    expect(drawer().classList.contains('is-open')).toBe(true)
  })
})
