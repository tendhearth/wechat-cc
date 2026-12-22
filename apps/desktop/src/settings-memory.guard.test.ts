// @vitest-environment happy-dom
// @repo-guard — B3 hierarchy and the generated appearance contract are observable source inputs.
import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { decisionRow } from './modules/decisions.js'
import { makeHooksAction } from './modules/terminal-hooks.js'
const html = readFileSync('apps/desktop/src/index.html', 'utf8')
const css = readFileSync('apps/desktop/src/styles/settings-memory.css', 'utf8')
const tokens = readFileSync('apps/desktop/src/tokens.css', 'utf8')

describe('B3 setting and memory contract', () => {
  it('reads facts, withdrawals, inference, then raw management without losing protected controls', () => {
    const template = document.createElement('template')
    template.innerHTML = html
    const doc = template.content
    const root = doc.querySelector('#memory-profile-overview')!
    expect(doc.querySelector('#memory-retractions-toggle')!.closest('.memory-sources-panel')).toBeNull()
    for (const id of ['memory-facts-edit', 'memory-retractions-toggle', 'memory-profile-content', 'memory-sources-toggle', 'memory-save-btn', 'memory-cancel-btn']) expect(root.querySelector(`#${id}`)).not.toBeNull()
    expect([...root.children].map(node => node.id || node.className)).toEqual(['memory-facts', 'memory-fold', 'memory-profile-disclosure', 'memory-sources-toggle', 'memory-sources-panel'])
    expect(root.textContent).toContain('最近的决定')
    expect(root.textContent).not.toContain('Claude 的最近决策')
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
  it('uses one summary structure for every disclosure in the three B3 surfaces', () => {
    const template = document.createElement('template')
    template.innerHTML = html
    const scopes = ['#settings-drawer', '[data-pane="memory"]', '.now-connections']
    const controls = scopes.flatMap(scope => [...template.content.querySelectorAll(`${scope} summary, ${scope} button[aria-expanded]:not([aria-haspopup="menu"], #settings-brain)`)])
    // Dynamic memory summaries are part of the same contract, including nested raw files and source evidence.
    for (const file of ['memory.js', 'memory-evidence.js', 'dashboard.js']) {
      const source = readFileSync(`apps/desktop/src/modules/${file}`, 'utf8')
      for (const match of source.matchAll(/<summary[^>]*>[\s\S]*?<\/summary>|<button[^>]*id="memory-summary-toggle"[^>]*>[\s\S]*?<\/button>/g)) {
        const fragment = document.createElement('template')
        fragment.innerHTML = match[0]
        controls.push(fragment.content.firstElementChild!)
      }
    }
    const decision = document.createElement('template')
    decision.innerHTML = decisionRow({ kind: 'milestone', ts: new Date().toISOString(), reasoning: '理由' })
    controls.push(decision.content.firstElementChild!)
    const action = makeHooksAction({ call: vi.fn(), rerender: () => {}, onDone: () => {} })
    action.node('接上').querySelector('button')!.click()
    controls.push(action.node('接上').querySelector('summary')!)
    expect(controls.length).toBeGreaterThanOrEqual(17)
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
    expect(template.content.querySelector('.memory-facts-head p')).toBeNull()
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
    for (const family of ['matter-row-min-height', 'button-radius', 'text-field-search-radius', 'text-field-chat-radius']) expect(css).toContain(`var(--th-${family})`)
  })
})
