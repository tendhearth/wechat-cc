// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

vi.mock('../generated/shared-ui.js', () => ({ mountThread: () => ({ update() {}, rows: () => [], selecting: () => false, unmount() {} }) }))
const input = () => document.querySelector<HTMLTextAreaElement>('#converse-input')!
const type = (text: string) => { input().value = text; input().dispatchEvent(new Event('input', { bubbles: true })) }
/** 装新版 / 死机再开:页面和模块都是新的,只有本机存的还在。 */
async function open(invoke: (cmd: string) => Promise<unknown> = async () => ({ reply: '好' })) {
  vi.resetModules()
  document.body.innerHTML = '<div id="converse-root"></div>'
  const { initConversePage } = await import('./converse.js')
  initConversePage({ invoke } as never)
}
beforeEach(() => { localStorage.clear(); vi.stubGlobal('requestAnimationFrame', (fn: FrameRequestCallback) => { fn(0); return 1 }) })
afterEach(() => { vi.unstubAllGlobals(); document.body.innerHTML = '' })

it('正在写的话,重开以后还在输入框里;发出去或自己删掉就不再回来', async () => {
  await open()
  type('周末想去海边,先')
  await open()
  expect(input().value).toBe('周末想去海边,先')
  await open() // 没动过,再开一次照样在
  expect(input().value).toBe('周末想去海边,先')
  type('')
  await open()
  expect(input().value).toBe('')
  type('发出去的话')
  document.querySelector<HTMLButtonElement>('#converse-send')!.click()
  await open()
  expect(input().value).toBe('')
})

it('等着发的和正在写的都在,按说的先后', async () => {
  await open(() => new Promise(() => {})) // CC 一直没答完
  for (const text of ['第一句', '等着发的']) { type(text); document.querySelector<HTMLButtonElement>('#converse-send')!.click() }
  type('正在写的')
  await open()
  expect(input().value).toBe('等着发的\n\n正在写的')
})
