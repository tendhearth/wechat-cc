import { readFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Window } from 'happy-dom'

let window: Window
let document: Document
beforeEach(() => {
  window = new Window()
  window.document.write(readFileSync(new URL('../index.html', import.meta.url), 'utf8'))
  document = window.document as unknown as Document
})
afterEach(() => window.close())
const label = (el: Element | null) => el?.textContent?.replace(/\s+/g, ' ').trim()

describe('secondary entry hierarchy', () => {
  it('puts optional self-check behind disclosure and leaves recovery and phone pairing outside it', () => {
    const diagnostics = document.getElementById('brain-selfcheck')!.closest('details')!
    expect(diagnostics).not.toBeNull()
    expect(diagnostics.open).toBe(false)
    // 2026-12-21 设置重排:检查类按钮(含测试本机连接)都收进「连不上时」;重新连接、重新扫码、连接手机留在外面。
    expect(label(diagnostics.querySelector('summary'))).toBe('连不上时')
    expect(document.getElementById('dash-test-conn')!.closest('details')).toBe(diagnostics)
    for (const id of ['dash-restart', 'dash-rebind', 'open-phone-settings']) {
      const action = document.getElementById(id)!
      expect(action.closest('details')).toBeNull()
      expect(action.closest('#settings-drawer')).not.toBeNull()
    }
    expect(document.querySelector('#dash-connection-options #dash-stop')).not.toBeNull()
  })
})
