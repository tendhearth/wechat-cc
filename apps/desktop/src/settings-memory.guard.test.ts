// @vitest-environment happy-dom
// @repo-guard — B3 hierarchy and the generated appearance contract are observable source inputs.
import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { makeHooksAction } from './modules/terminal-hooks.js'
const html = readFileSync('apps/desktop/src/index.html', 'utf8')
const css = readFileSync('apps/desktop/src/styles/settings-memory.css', 'utf8')
const tokens = readFileSync('apps/desktop/src/tokens.css', 'utf8')

describe('B3 setting and memory contract', () => {
  it('记忆只有一页,画面从共用的那份来;设置四个区', () => {
    const template = document.createElement('template')
    template.innerHTML = html
    const doc = template.content
    expect([...doc.querySelector('.dash-pane[data-pane="memory"]')!.children].map(node => node.id)).toEqual(['memory-shared'])
    const drawer = doc.querySelector('#settings-drawer')!
    // 2026-12-21 设置重排:左边四个区,右边一区一屏(项目管理去掉)。
    expect([...drawer.querySelectorAll('.drawer-body > .settings-zone')].map(node => node.id))
      .toEqual(['settings-zone-cc', 'settings-zone-conn', 'settings-zone-pref', 'settings-zone-acct'])
    expect([...drawer.querySelectorAll('.settings-rail [role="tab"]')].map(node => node.textContent?.trim()))
      .toEqual(['和 CC', '连接', '偏好', '账号'])
    expect(drawer.querySelector('#account-setting')!.hasAttribute('hidden')).toBe(true)
    const confirm = drawer.querySelector('.settings-confirm')!
    expect(confirm.textContent).toContain('停止这台电脑上的 CC')
    expect([...confirm.querySelectorAll('button')].map(node => node.textContent)).toEqual(['取消', '断开连接'])
  })
  it('uses one summary structure for every disclosure in settings and connections', () => {
    const template = document.createElement('template')
    template.innerHTML = html
    const scopes = ['#settings-drawer', '.now-connections']
    const controls = scopes.flatMap(scope => [...template.content.querySelectorAll(`${scope} summary, ${scope} button[aria-expanded]:not([aria-haspopup="menu"], #settings-brain)`)])
    for (const file of ['dashboard.js']) {
      const source = readFileSync(`apps/desktop/src/modules/${file}`, 'utf8')
      for (const match of source.matchAll(/<summary[^>]*>[\s\S]*?<\/summary>/g)) {
        const fragment = document.createElement('template')
        fragment.innerHTML = match[0]
        controls.push(fragment.content.firstElementChild!)
      }
    }
    const action = makeHooksAction({ call: vi.fn(), rerender: () => {}, onDone: () => {} })
    action.node('接上').querySelector('button')!.click()
    controls.push(action.node('接上').querySelector('summary')!)
    expect(controls.length).toBeGreaterThanOrEqual(11)
    for (const control of controls) {
      expect(control.classList.contains('b3-disclosure'), control.outerHTML).toBe(true)
      expect([...control.children].map(child => child.className)).toEqual(['b3-disclosure-label', 'b3-disclosure-chevron'])
      expect(control.lastElementChild!.textContent).toBe('')
      expect(control.lastElementChild!.getAttribute('aria-hidden')).toBe('true')
      expect(control.childNodes.length === control.children.length || [...control.childNodes].filter(n => n.nodeType === 3).every(n => !n.textContent?.trim())).toBe(true)
    }
    expect(css).toContain('rotate(90deg)')
    expect(css).toContain('list-style: none')
  })
  it('uses the executor dropdown structure for both model menus', () => {
    const template = document.createElement('template')
    template.innerHTML = html
    const menus = [...template.content.querySelectorAll('#settings-drawer .model-setting button[aria-haspopup="menu"]')]
    expect(menus.map(button => button.id)).toEqual(['settings-model', 'settings-owner-model'])
    for (const trigger of menus) {
      expect(trigger.classList.contains('provider-switch')).toBe(true)
      expect(trigger.getAttribute('aria-expanded')).toBe('false')
      const menu = template.content.getElementById(trigger.getAttribute('aria-controls')!)
      expect(menu?.getAttribute('role')).toBe('menu')
      expect(menu?.classList.contains('executor-choice-menu')).toBe(true)
      expect(menu?.hasAttribute('hidden')).toBe(true)
    }
  })
  it('keeps headings simple and the controls with their settings groups', () => {
    const template = document.createElement('template')
    template.innerHTML = html
    const group = (id: string) => template.content.getElementById(id)!
    expect(group('settings-people').querySelector('#accounts-current + #accounts-subhead + #accounts-body')).not.toBeNull()
    expect(group('settings-ai').querySelectorAll('.drawer-row .provider-switch')).toHaveLength(3)
    expect(group('settings-zone-conn').querySelector('.drawer-row #open-phone-settings')).not.toBeNull()
    expect(group('settings-connection-checks').querySelector('#dash-connection-options')).not.toBeNull()
  })
  it('loads its scoped stylesheet and resolves every appearance variable from the generated B1 contract', () => {
    expect(html).toContain('./styles/settings-memory.css')
    const variables = [...css.matchAll(/var\((--th-[\w-]+)\)/g)].map(match => match[1]!)
    for (const variable of variables) expect(tokens, variable).toContain(`${variable}:`)
    expect(css).not.toMatch(/#[0-9a-f]{3,8}\b|rgba?\(/i)
    for (const family of ['matter-row-min-height', 'button-radius', 'text-field-chat-radius']) expect(css).toContain(`var(--th-${family})`)
  })
})
