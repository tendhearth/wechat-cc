import { describe, expect, it } from 'vitest'
import { checkScreenCaptureSilent, defaultLoadScreenCaptureApi, requestScreenCapture, type ScreenCaptureApi } from './screen-access'

function fakeApi(o: { preflight: boolean; request?: boolean }) {
  const calls: string[] = []
  const api: ScreenCaptureApi = {
    preflight: () => { calls.push('preflight'); return o.preflight },
    request: () => { calls.push('request'); return o.request ?? false },
    close: () => { calls.push('close') },
  }
  return { calls, load: async () => api }
}

describe('checkScreenCaptureSilent —— 只查不问', () => {
  it('非 macOS ⇒ unsupported,不去加载系统框架', async () => {
    let loaded = false
    expect(await checkScreenCaptureSilent({ platform: 'linux', load: async () => { loaded = true; throw new Error('x') } })).toBe('unsupported')
    expect(await checkScreenCaptureSilent({ platform: 'win32', load: async () => { loaded = true; throw new Error('x') } })).toBe('unsupported')
    expect(loaded).toBe(false)
  })

  it('macOS:只调 preflight,从不调 request;用完关掉', async () => {
    const yes = fakeApi({ preflight: true })
    expect(await checkScreenCaptureSilent({ platform: 'darwin', load: yes.load })).toBe('granted')
    expect(yes.calls).toEqual(['preflight', 'close'])
    const no = fakeApi({ preflight: false, request: true })
    expect(await checkScreenCaptureSilent({ platform: 'darwin', load: no.load })).toBe('not_granted')
    expect(no.calls).toEqual(['preflight', 'close'])
  })

  it('加载失败 / 调用抛错 ⇒ unknown,不抛', async () => {
    expect(await checkScreenCaptureSilent({ platform: 'darwin', load: async () => { throw new Error('no ffi') } })).toBe('unknown')
    expect(await checkScreenCaptureSilent({ platform: 'darwin', load: async () => ({ preflight: () => { throw new Error('boom') }, request: () => false }) })).toBe('unknown')
  })
})

describe('requestScreenCapture —— 设置时才用,会弹框', () => {
  it('已经允许过 ⇒ 不再 request(不弹框)', async () => {
    const f = fakeApi({ preflight: true })
    expect(await requestScreenCapture({ platform: 'darwin', load: f.load })).toBe('granted')
    expect(f.calls).toEqual(['preflight', 'close'])
  })
  it('没允许 ⇒ request 一次;答案照实给(框刚弹,多半还是 not_granted)', async () => {
    const f = fakeApi({ preflight: false, request: false })
    expect(await requestScreenCapture({ platform: 'darwin', load: f.load })).toBe('not_granted')
    expect(f.calls).toEqual(['preflight', 'request', 'close'])
  })
  it('非 macOS ⇒ unsupported;加载失败 ⇒ unknown', async () => {
    expect(await requestScreenCapture({ platform: 'linux' })).toBe('unsupported')
    expect(await requestScreenCapture({ platform: 'darwin', load: async () => { throw new Error('no ffi') } })).toBe('unknown')
  })
})

// 真的默认加载器(defaultLoadScreenCaptureApi):只调 preflight —— 系统保证它不弹框。
describe('defaultLoadScreenCaptureApi(真加载 CoreGraphics)', () => {
  it('macOS + Bun:preflight 给出 granted / not_granted;别的环境 ⇒ unsupported / unknown', async () => {
    const r = await checkScreenCaptureSilent({ load: defaultLoadScreenCaptureApi })
    const isBun = typeof (globalThis as { Bun?: unknown }).Bun !== 'undefined'
    if (process.platform !== 'darwin') expect(r).toBe('unsupported')
    else if (isBun) expect(['granted', 'not_granted']).toContain(r)
    else expect(r).toBe('unknown')
  })
})
