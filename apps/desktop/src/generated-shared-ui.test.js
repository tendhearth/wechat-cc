// @vitest-environment happy-dom
// 真的把打好的那个包(generated/shared-ui.js)开起来用一遍:包能打出来不等于能跑 ——
// 2026-12-25 打包器悄悄丢掉过整个 React,大小守卫照样绿。样子和真浏览器里的事归 playwright/shared-memory.spec.ts。
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mountMemory } from './generated/shared-ui.js'

const item = (id, text) => ({ id, text, display: text, due: null, due_label: null, person: null, changed: false, sources: [{ ts: '2026-12-01', excerpt: '从 备忘录 导入', kind: 'import' }] })
function source() {
  let items = [item('aa01', '回复喜欢直接'), item('aa02', '周末不安排会议')]
  let taken = []
  return {
    memory: vi.fn(async () => ({ updated_at: null, when_label: '今天凌晨 4 点', mood: 'steady', failures: 0, changes: [], sections: [{ name: '偏好', items }] })),
    correct: vi.fn(async id => { taken = [{ key: 'c:~1', section: '偏好', text: items.find(it => it.id === id).text, day: '2026-12-25', verdict: 'wrong', note: '' }]; items = items.filter(it => it.id !== id) }),
    retractions: vi.fn(async () => taken),
    restore: vi.fn(async () => ({ restored: [], note: '已经放回记忆里了。' })),
    portrait: vi.fn(async () => null),
    codeOf: e => String(e.message),
    openOldPage: vi.fn(),
  }
}
const settle = () => new Promise(resolve => setTimeout(resolve, 30))
let page
async function mount(src) {
  const el = document.createElement('div'); document.body.append(el)
  page = mountMemory(el, src)
  await settle()
  const byId = id => el.shadowRoot.querySelector(`[data-testid="${id}"]`)
  return { byId, click: async id => { byId(id).click(); await settle() } }
}
afterEach(() => { page?.unmount(); document.body.innerHTML = '' })

describe('打好的记忆页', () => {
  it('读出来、点开、说记错了、列到收回的话里', async () => {
    const src = source(), ui = await mount(src)
    expect(ui.byId('memory-facts').textContent).toContain('周末不安排会议')
    await ui.click('memory-item-aa01')
    expect(ui.byId('memory-fix').textContent).toContain('记错了')
    expect(ui.byId('memory-source').textContent).toBe('从 备忘录 导入')
    await ui.click('memory-fix-wrong')
    expect(src.correct).toHaveBeenCalledWith('aa01', 'wrong')
    expect(ui.byId('memory-item-aa01')).toBeNull()
    expect(ui.byId('memory-note').textContent).toContain('拿掉了')
    expect(ui.byId('memory-retractions-toggle').textContent).toContain('1')
  })
  it('读不到时说清楚是哪台没连上,能再读一次,也能回原来的页面', async () => {
    const src = source()
    src.memory.mockRejectedValueOnce(new Error('home_disconnected'))
    const ui = await mount(src)
    expect(ui.byId('memory-state').textContent).toBe('家里的电脑没连上，暂时读不到。')
    await ui.click('memory-retry')
    expect(ui.byId('memory-facts').textContent).toContain('回复喜欢直接')
    await ui.click('memory-old-page')
    expect(src.openOldPage).toHaveBeenCalledTimes(1)
  })
  it('不改桌面自己的样式:它往文档里塞的那份重置停用了', async () => {
    await mount(source())
    expect(document.getElementById('react-native-stylesheet').getAttribute('media')).toBe('not all')
  })
})
