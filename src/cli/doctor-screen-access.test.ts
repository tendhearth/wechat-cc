import { describe, expect, it } from 'vitest'
import { probeFsAccessWarning, screenAccessLines } from './doctor'

const URL = 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture'

describe('doctor × 屏幕录制(问 daemon 的视角)', () => {
  it('待授权 / 被拒 ⇒ 白话 + 系统设置的链接 + 怎么补', () => {
    const [line] = screenAccessLines({ state: 'pending', runtime: 'app', settings_url: URL, hint: '还没允许 Tendhearth CC 看屏幕' })
    expect(line).toContain('⚠️ 还没允许 Tendhearth CC 看屏幕')
    expect(line).toContain(URL)
    expect(line).toContain('wechat-cc permissions request')
    expect(screenAccessLines({ state: 'denied', runtime: 'app', settings_url: URL, hint: 'x' })).toHaveLength(1)
  })

  it('已允许 / 非 macOS / 老 daemon 没这个字段 ⇒ 不开口', () => {
    expect(screenAccessLines({ state: 'granted', runtime: 'app', settings_url: URL, hint: '已允许' })).toEqual([])
    expect(screenAccessLines({ state: 'unsupported', runtime: 'unsupported', settings_url: URL, hint: '这台电脑没有屏幕可截' })).toEqual([])
    expect(screenAccessLines(undefined)).toEqual([])
  })

  it('源码版 ⇒ 提示权限会记在运行时上', () => {
    expect(screenAccessLines({ state: 'pending', runtime: 'source', settings_url: URL, hint: '这是源码版:…' })).toEqual(['ℹ️ 这是源码版:…'])
  })

  it('和文件夹的告警一起从同一次 /v1/health 里读出来', async () => {
    const daemon = { alive: true, pid: 1, internal_api: { port: 1, token_file_path: '/t' } } as never
    const fetchFn = (async () => ({ ok: true, json: async () => ({
      fs_access: { any_denied: true, hint: '系统没给…' },
      screen_access: { state: 'pending', runtime: 'app', settings_url: URL, hint: '还没允许看屏幕' },
    }) })) as unknown as typeof fetch
    const w = await probeFsAccessWarning(daemon, fetchFn, () => 'tok')
    expect(w).toContain('⚠️ 系统没给…')
    expect(w).toContain('⚠️ 还没允许看屏幕')
    expect(w).toContain(URL)
  })
})
