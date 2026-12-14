// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest'
import { ASKING, mountOnboardPermissions, PENDING_TEXT, rowState } from './onboard-permissions.js'

const settle = () => new Promise(r => setTimeout(r, 0))
const host = () => { document.body.innerHTML = '<div id="h"></div>'; return document.getElementById('h') as HTMLElement }
const row = (h: HTMLElement, id: string) => h.querySelector(`[data-row="${id}"]`) as HTMLElement
const click = (root: HTMLElement, text: string) => {
  const b = [...root.querySelectorAll('button')].find(x => x.textContent === text)
  if (!b) throw new Error(`no button ${text}: ${root.innerHTML}`)
  b.click()
}

type S = 'granted' | 'denied' | 'pending' | 'unsupported'
const view = (s: Partial<Record<'screen' | 'documents' | 'desktop' | 'downloads', S>>, runtime = 'app') => ({
  ok: true, runtime,
  items: { screen: { state: s.screen ?? 'pending' }, documents: { state: s.documents ?? 'pending' }, desktop: { state: s.desktop ?? 'pending' }, downloads: { state: s.downloads ?? 'pending' } },
  settingsUrls: { screen: 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture', folders: 'x-apple.systempreferences:com.apple.preference.security?Privacy_FilesAndFolders' },
})

describe('rowState', () => {
  it('全允许(或用不上)⇒ granted;有被拒 ⇒ denied;否则 pending', () => {
    expect(rowState(view({ documents: 'granted', desktop: 'granted', downloads: 'unsupported' }) as never, ['documents', 'desktop', 'downloads'])).toBe('granted')
    expect(rowState(view({ documents: 'denied', desktop: 'granted' }) as never, ['documents', 'desktop'])).toBe('denied')
    expect(rowState(view({}) as never, ['screen'])).toBe('pending')
  })
})

describe('mountOnboardPermissions(引导页最后一步)', () => {
  it('不在这一步 / 后台没活 ⇒ 不问;macOS 的 Tendhearth CC ⇒ 出现两行,文案照设计稿', async () => {
    const h = host()
    const call = vi.fn().mockResolvedValue(view({}))
    const m = mountOnboardPermissions({ host: h, call })
    m.sync({ active: false, alive: true }); m.sync({ active: true, alive: false }); await settle()
    expect(call).not.toHaveBeenCalled()
    expect(h.hidden).toBe(true)
    m.sync({ active: true, alive: true }); await settle()
    expect(call).toHaveBeenCalledWith('GET', '/v1/permissions')
    expect(h.hidden).toBe(false)
    expect(row(h, 'screen').textContent).toContain('允许看屏幕（出问题时给你截图）')
    expect(row(h, 'screen').textContent).toContain('只在你让它截屏、或者它卡住需要给你看现场时才截。')
    expect(row(h, 'folders').textContent).toContain('允许读文件夹')
    expect(h.textContent).not.toMatch(/TCC|daemon|bun|Seat|Hand|Epoch/)
  })

  it('源码版 / 非 macOS ⇒ 不出现', async () => {
    for (const runtime of ['source', 'unsupported']) {
      const h = host()
      const m = mountOnboardPermissions({ host: h, call: vi.fn().mockResolvedValue(view({}, runtime)) })
      m.sync({ active: true, alive: true }); await settle()
      expect(h.hidden).toBe(true)
    }
  })

  it('点「允许看屏幕」⇒ 先说去点框,经宿主 POST 只要 screen;允许了 ⇒ 已允许', async () => {
    const h = host()
    let resolve: (v: unknown) => void = () => {}
    const call = vi.fn((method: string) => method === 'GET' ? Promise.resolve(view({})) : new Promise(r => { resolve = r }))
    const m = mountOnboardPermissions({ host: h, call })
    m.sync({ active: true, alive: true }); await settle()
    click(row(h, 'screen'), '允许')
    expect(row(h, 'screen').textContent).toContain(ASKING)
    expect(call).toHaveBeenLastCalledWith('POST', '/v1/permissions/request', { items: ['screen'] })
    resolve(view({ screen: 'granted' }))
    await settle()
    expect(row(h, 'screen').textContent).toContain('已允许')
    expect(row(h, 'screen').querySelector('button')).toBeNull()
    expect(row(h, 'folders').textContent).not.toContain('已允许')
  })

  it('没人点(待授权)⇒ 说怎么补,给「再试一次」和「打开系统设置」', async () => {
    const h = host()
    const openUrl = vi.fn()
    const call = vi.fn((method: string) => Promise.resolve(method === 'GET' ? view({}) : view({ screen: 'pending' })))
    const m = mountOnboardPermissions({ host: h, call, openUrl })
    m.sync({ active: true, alive: true }); await settle()
    click(row(h, 'screen'), '允许'); await settle()
    expect(row(h, 'screen').textContent).toContain(PENDING_TEXT)
    click(row(h, 'screen'), '打开系统设置')
    expect(openUrl).toHaveBeenCalledWith('x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture')
    click(row(h, 'screen'), '再试一次'); await settle()
    expect(call.mock.calls.filter(c => c[0] === 'POST')).toHaveLength(2)
  })

  it('文件夹一行一次要三个;请求失败 ⇒ 说没能请求,不抛', async () => {
    const h = host()
    const call = vi.fn((method: string) => method === 'GET' ? Promise.resolve(view({})) : Promise.reject(new Error('request timed out')))
    const m = mountOnboardPermissions({ host: h, call })
    m.sync({ active: true, alive: true }); await settle()
    click(row(h, 'folders'), '允许'); await settle()
    expect(call).toHaveBeenLastCalledWith('POST', '/v1/permissions/request', { items: ['documents', 'desktop', 'downloads'] })
    expect(row(h, 'folders').textContent).toContain('没能请求')
  })
})
