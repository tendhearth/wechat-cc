/**
 * 设置时的系统权限路由:只有本机 operator 凭据能叫 daemon 弹授权框;/v1/health 带上屏幕录制的状态(只读缓存,从不弹框)。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createInternalApi, type InternalApi } from '../internal-api'
import { createFsAccessMonitor } from '../../lib/fs-access'
import { createSetupPermissions } from '../setup-permissions/service'
import type { ScreenChildKind } from '../setup-permissions/screen-child'

let stateDir = ''
let api: InternalApi | null = null
afterEach(async () => { if (api) await api.stop(); api = null; if (stateDir) rmSync(stateDir, { recursive: true, force: true }) })

async function boot(runtime: 'app' | 'source' | 'unsupported' = 'app', screen: ScreenChildKind[] = []) {
  stateDir = mkdtempSync(join(tmpdir(), 'routes-setup-perms-'))
  const fsAccess = createFsAccessMonitor({ home: '/Users/x', platform: 'darwin', readdir: async () => [] })
  let granted = false
  const setupPermissions = createSetupPermissions({
    stateDir, fsAccess, runtime, pollMs: 1, budgetMs: 50,
    screenChild: async (k) => { screen.push(k); if (k === 'request') granted = true; return granted ? 'granted' : 'not_granted' },
  })
  api = createInternalApi({ stateDir, daemonPid: 1, fsAccess, setupPermissions })
  const s = await api.start()
  const base = `http://127.0.0.1:${s.port}`
  const fileToken = readFileSync(s.tokenFilePath, 'utf8').trim()
  const operator = readFileSync(s.operatorTokenFilePath, 'utf8').trim()
  const call = async (method: 'GET' | 'POST', path: string, token: string, body?: unknown) => {
    const res = await fetch(base + path, { method, headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) })
    return { status: res.status, json: await res.json() as Record<string, unknown> }
  }
  return { call, fileToken, operator, adminSession: api.mintSessionToken('admin', 'claude/x/owner'), guest: api.mintSessionToken('guest', 'claude/x/guest') }
}

describe('POST /v1/permissions/request —— 只认本机 operator 凭据', () => {
  it('operator ⇒ daemon 起子进程要权限,结果记进 permissions.json', async () => {
    const screen: ScreenChildKind[] = []
    const { call, operator } = await boot('app', screen)
    const r = await call('POST', '/v1/permissions/request', operator, { items: ['screen'] })
    expect(r.status).toBe(200)
    expect((r.json.items as { screen: { state: string } }).screen.state).toBe('granted')
    expect(screen).toEqual(['probe', 'request'])
    const stored = JSON.parse(readFileSync(join(stateDir, 'permissions.json'), 'utf8')) as { items: { screen: { state: string } } }
    expect(stored.items.screen.state).toBe('granted')
  })

  it('文件令牌 / 主人自己的 admin 会话 / guest ⇒ 拒,且什么都不弹', async () => {
    const screen: ScreenChildKind[] = []
    const { call, fileToken, adminSession, guest } = await boot('app', screen)
    for (const token of [fileToken, adminSession, guest]) {
      const r = await call('POST', '/v1/permissions/request', token, {})
      expect(r.status).toBe(403)
      const g = await call('GET', '/v1/permissions', token)
      expect(g.status).toBe(403)
    }
    expect(screen).toEqual([])
  })

  it('不认识的项 ⇒ 400,不弹框', async () => {
    const screen: ScreenChildKind[] = []
    const { call, operator } = await boot('app', screen)
    const r = await call('POST', '/v1/permissions/request', operator, { items: ['camera'] })
    expect(r.status).toBe(400)
    expect(screen).toEqual([])
  })

  it('源码版 ⇒ 200 + skipped: source_mode,带提示,不起子进程', async () => {
    const screen: ScreenChildKind[] = []
    const { call, operator } = await boot('source', screen)
    const r = await call('POST', '/v1/permissions/request', operator, {})
    expect(r.status).toBe(200)
    expect(r.json).toMatchObject({ ok: false, skipped: 'source_mode', runtime: 'source' })
    expect(String(r.json.hint)).toContain('Tendhearth CC')
    expect(screen).toEqual([])
  })
})

describe('GET /v1/permissions —— 只查不问', () => {
  it('operator ⇒ 存下的 + 静默检查(只起「查」的子进程,从不「要」)', async () => {
    const screen: ScreenChildKind[] = []
    const { call, operator } = await boot('app', screen)
    const r = await call('GET', '/v1/permissions', operator)
    expect(r.status).toBe(200)
    expect(r.json).toMatchObject({ ok: true, runtime: 'app', items: { screen: { state: 'pending' } } })
    expect((r.json.settingsUrls as { screen: string }).screen).toBe('x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture')
    expect(screen).toEqual(['probe'])
  })
})

describe('/v1/health × 屏幕录制', () => {
  it('带 screen_access(状态、白话、系统设置的链接);不等、不弹框', async () => {
    const screen: ScreenChildKind[] = []
    const { call, fileToken } = await boot('app', screen)
    const r = await call('GET', '/v1/health', fileToken)
    expect(r.status).toBe(200)
    const sa = r.json.screen_access as { state: string; runtime: string; settings_url: string; hint: string }
    expect(sa.state).toBe('pending')
    expect(sa.runtime).toBe('app')
    expect(sa.settings_url).toContain('Privacy_ScreenCapture')
    expect(sa.hint).toContain('屏幕录制')
    expect(screen.every(k => k === 'probe')).toBe(true)
  })

  it('非 macOS ⇒ unsupported,一句「没有屏幕可截」', async () => {
    const { call, fileToken } = await boot('unsupported')
    const sa = (await call('GET', '/v1/health', fileToken)).json.screen_access as { state: string; hint: string }
    expect(sa).toMatchObject({ state: 'unsupported', hint: '这台电脑没有屏幕可截' })
  })
})
