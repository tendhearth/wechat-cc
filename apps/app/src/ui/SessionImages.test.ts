// @vitest-environment happy-dom
import { createHash } from 'node:crypto'
import { act, createElement } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { SessionImages } from './SessionImages'
import { withProviders } from '../state/providers.test-support'
import { makeDemoBackend } from '../backend/demo'
import { BackendError, type Backend } from '../backend/types'
import { cleanup, focus, mount } from './native-motion.test-support'
vi.mock('react-native', async () => {
  const boundary = (await import('./native-motion.test-support')).nativeBoundary()
  const Image = Object.assign((props: any) => createElement('img', { src: props.source.uri, 'data-testid': props.testID }), { getSize: (_: string, ok: (w: number, h: number) => void) => ok(120, 80) })
  return { ...boundary, Image, ActivityIndicator: () => null }
})
vi.mock('react-native-safe-area-context', async () => { const { View } = await import('./native-motion.test-support'); return { SafeAreaView: View, SafeAreaProvider: View } })
vi.mock('expo-router', async () => (await import('./native-motion.test-support')).routerBoundary())
vi.mock('expo-localization', () => ({ getLocales: () => [] }))
vi.mock('expo-crypto', () => ({ CryptoDigestAlgorithm: { SHA256: 'SHA-256' }, digest: async (_: string, bytes: Uint8Array) => { const hash = createHash('sha256').update(bytes).digest(); return hash.buffer.slice(hash.byteOffset, hash.byteOffset + hash.byteLength) } }))
vi.mock('expo-file-system', () => ({ File: class {}, Paths: {} }))
afterEach(cleanup)

const settle = async () => { for (let i = 0; i < 5; i++) await act(async () => { await new Promise(r => setTimeout(r, 0)) }) }
const whole = (b: Buffer, more = {}) => ({ name: 'x.jpg', mime: 'image/jpeg', size: b.length, sha256: createHash('sha256').update(b).digest('hex'), offset: 0, nextOffset: b.length, contentBase64: b.toString('base64'), ...more })
const show = async (cliImageChunk: Backend['cliImageChunk'], count = 1) => {
  const ui = await mount(withProviders(createElement(SessionImages, { sessionId: 's1', stepId: 'h.a', count, lang: 'en' }), { backend: { ...makeDemoBackend({ lang: 'en' }), cliImageChunk }, lang: 'en' }))
  await settle()
  return ui
}

it('一张一张取,按电脑说的类型画出来;点一下全屏', async () => {
  let now = 0, most = 0
  const load = vi.fn(async (p: { index: number }) => { most = Math.max(most, ++now); await new Promise(r => setTimeout(r, 0)); now--; return whole(Buffer.from(`picture ${p.index}`)) })
  const ui = await show(load, 2)
  await settle()
  expect(load.mock.calls.map(c => c[0])).toEqual([{ sessionId: 's1', stepId: 'h.a', index: 0, offset: 0 }, { sessionId: 's1', stepId: 'h.a', index: 1, offset: 0 }])
  expect(most).toBe(1)
  expect(ui.byId('terminal-picture-content')!.getAttribute('src')).toBe(`data:image/jpeg;base64,${Buffer.from('picture 0').toString('base64')}`)
  await act(() => ui.byId('terminal-picture-1').click()); await settle()
  expect(ui.byId('artifact-image')).not.toBeNull()
})

it('那台没连上:照实说,点一下再试就有了', async () => {
  let online = false
  const ui = await show(async () => { if (!online) throw new BackendError('cli_offline'); return whole(Buffer.from('ok')) })
  expect(ui.byId('terminal-picture-failed')!.textContent).toContain("isn't connected")
  online = true
  await act(() => ui.byId('terminal-picture-0').click()); await settle()
  expect(ui.byId('terminal-picture-failed')).toBeNull()
  expect(ui.byId('terminal-picture-content')).not.toBeNull()
})

it('大图不自动取完;点了才取,直接全屏看', async () => {
  const big = Buffer.alloc(5 * 1024 * 1024, 1), load = vi.fn(async () => whole(big))
  const ui = await show(load)
  expect(ui.byId('terminal-picture-failed')!.textContent).toContain('large')
  expect(load).toHaveBeenCalledTimes(1)
  await act(() => ui.byId('terminal-picture-0').click())
  await vi.waitFor(async () => { await settle(); expect(ui.byId('artifact-image')).not.toBeNull() }, { timeout: 10_000 })
}, 15_000)

it('离开页面:正在取的那张不再往下取,不占着后面的', async () => {
  const b = Buffer.alloc(3, 1)
  let release = () => {}
  const gate = new Promise<void>(r => { release = r })
  const load = vi.fn(async (p: { offset: number }) => { await gate; return { ...whole(b), offset: p.offset, nextOffset: p.offset + 1, contentBase64: b.subarray(0, 1).toString('base64') } })
  const ui = await show(load)
  expect(load).toHaveBeenCalledTimes(1)
  cleanup(); release()
  await settle()
  expect(load).toHaveBeenCalledTimes(1)
  expect(ui).toBeDefined()
  const next = await show(async () => whole(Buffer.from('next')))
  expect(next.byId('terminal-picture-content')).not.toBeNull()
})

it('点进别的页面(这页还在底下):剩下的不取;回来接着取', async () => {
  const b = Buffer.from('ab'), sha256 = createHash('sha256').update(b).digest('hex')
  let release = () => {}
  let gate = new Promise<void>(r => { release = r })
  const load = vi.fn(async (p: { offset: number }) => { await gate; return whole(b, { sha256, offset: p.offset, nextOffset: p.offset + 1, contentBase64: b.subarray(p.offset, p.offset + 1).toString('base64') }) })
  const ui = await show(load)
  await focus(false); release(); await settle()
  expect(load).toHaveBeenCalledTimes(1)
  gate = Promise.resolve()
  await focus(true); await settle()
  expect(load.mock.calls.map(c => c[0].offset)).toEqual([0, 0, 1])
  expect(ui.byId('terminal-picture-content')).not.toBeNull()
  // 已经有了就不再取
  await focus(false); await focus(true); await settle()
  expect(load).toHaveBeenCalledTimes(3)
})
