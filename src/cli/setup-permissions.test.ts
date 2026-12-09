import { describe, expect, it } from 'vitest'
import type { SetupPermissionsViewT } from '@wechat-cc/protocol/desktop-api'
import { ASK_AT_SCREEN, EXIT, NO_DAEMON, PENDING_HELP, runPermissionsRequest, runPermissionsStatus, shouldOfferPermissionStep, waitForDaemon, type CallResult } from './setup-permissions'

function view(states: Partial<Record<'screen' | 'documents' | 'desktop' | 'downloads', 'granted' | 'denied' | 'pending' | 'unsupported'>>, extra: Partial<SetupPermissionsViewT> = {}): SetupPermissionsViewT {
  const e = (k: keyof typeof states) => ({ state: states[k] ?? 'granted' })
  return { ok: true, runtime: 'app', items: { screen: e('screen'), documents: e('documents'), desktop: e('desktop'), downloads: e('downloads') }, settingsUrls: { screen: 's', folders: 'f' }, ...extra }
}

function harness(reply: CallResult) {
  const out: string[] = []
  const err: string[] = []
  const calls: Array<{ method: string; path: string; body: unknown; timeoutMs: number }> = []
  return {
    out, err, calls,
    deps: {
      call: async (method: 'GET' | 'POST', path: string, body: unknown, timeoutMs: number) => { calls.push({ method, path, body, timeoutMs }); return reply },
      out: (l: string) => out.push(l), err: (l: string) => err.push(l),
    },
  }
}

const JARGON = /TCC|daemon|Seat|Epoch|Hand\b|bun/

describe('wechat-cc permissions request', () => {
  it('先说去屏幕前点「允许」,经 operator 路由叫 daemon,给足时间等;全允许 ⇒ 退出 0', async () => {
    const h = harness({ status: 200, json: view({}) })
    expect(await runPermissionsRequest(h.deps)).toBe(EXIT.ok)
    expect(h.out[0]).toBe(ASK_AT_SCREEN)
    expect(h.out[0]).toContain('请到这台电脑屏幕前')
    expect(h.calls).toEqual([{ method: 'POST', path: '/v1/permissions/request', body: {}, timeoutMs: expect.any(Number) }])
    expect(h.calls[0]!.timeoutMs).toBeGreaterThanOrEqual(130_000)
    expect(h.out.join('\n')).toContain('看屏幕(出问题时给你截图):已允许')
    expect(h.out.join('\n')).not.toMatch(JARGON)
  })

  it('屏幕前没人点 ⇒「待授权」,说怎么用屏幕共享补上;退出 1', async () => {
    const h = harness({ status: 200, json: view({ screen: 'pending', documents: 'pending' }) })
    expect(await runPermissionsRequest(h.deps, { items: ['screen', 'documents'] })).toBe(EXIT.notAll)
    expect(h.calls[0]!.body).toEqual({ items: ['screen', 'documents'] })
    const text = h.out.join('\n')
    expect(text).toContain('看屏幕(出问题时给你截图):待授权')
    expect(text).toContain(PENDING_HELP)
    expect(text).toContain('屏幕共享')
    expect(text).not.toMatch(JARGON)
  })

  it('只要了几项时,只按这几项判退出码', async () => {
    const h = harness({ status: 200, json: view({ documents: 'pending' }) })
    expect(await runPermissionsRequest(h.deps, { items: ['screen'] })).toBe(EXIT.ok)
  })

  it('源码版 ⇒ 打出 daemon 给的提示,退出 0(不算失败)', async () => {
    const h = harness({ status: 200, json: { ok: false, skipped: 'source_mode', runtime: 'source', hint: '这是源码版:…正式使用请装 Tendhearth CC' } })
    expect(await runPermissionsRequest(h.deps)).toBe(EXIT.ok)
    expect(h.out.at(-1)).toContain('Tendhearth CC')
  })

  it('daemon 没在跑 ⇒ 说先装 / 打开 Tendhearth CC,退出 2', async () => {
    const h = harness(null)
    expect(await runPermissionsRequest(h.deps)).toBe(EXIT.noDaemon)
    expect(h.err).toEqual([NO_DAEMON])
  })

  it('daemon 拒了(403 等)⇒ 退出 3,说出状态码', async () => {
    const h = harness({ status: 403, json: { error: 'forbidden' } })
    expect(await runPermissionsRequest(h.deps)).toBe(EXIT.failed)
    expect(h.err[0]).toContain('403')
  })

  it('--json ⇒ 只打 daemon 的原样结果', async () => {
    const h = harness({ status: 200, json: view({}) })
    await runPermissionsRequest(h.deps, { json: true })
    expect(h.out).toHaveLength(1)
    expect(JSON.parse(h.out[0]!)).toMatchObject({ ok: true, runtime: 'app' })
  })
})

describe('wechat-cc permissions status', () => {
  it('GET /v1/permissions,逐项白话', async () => {
    const h = harness({ status: 200, json: view({ screen: 'pending' }) })
    expect(await runPermissionsStatus(h.deps)).toBe(EXIT.ok)
    expect(h.calls[0]).toMatchObject({ method: 'GET', path: '/v1/permissions' })
    expect(h.out.join('\n')).toContain('看屏幕(出问题时给你截图):待授权')
    expect(h.out.join('\n')).toContain('读「文稿」文件夹:已允许')
  })
  it('源码版带上提示', async () => {
    const h = harness({ status: 200, json: view({}, { runtime: 'source', hint: '源码版提示' }) })
    await runPermissionsStatus(h.deps)
    expect(h.out[0]).toBe('源码版提示')
  })
})

describe('service install 之后要不要接着要权限', () => {
  const base = { platform: 'darwin' as const, appMode: true, json: false, dryRun: false, interactive: true, optOut: false }
  it('macOS 的 Tendhearth CC、有人在终端前 ⇒ run', () => {
    expect(shouldOfferPermissionStep(base)).toBe('run')
  })
  it('源码版 ⇒ source(只提示,不要权限)', () => {
    expect(shouldOfferPermissionStep({ ...base, appMode: false })).toBe('source')
  })
  it('--json(桌面引导页)/ 演练 / --no-permissions / 非交互 / 非 macOS ⇒ skip', () => {
    for (const o of [{ json: true }, { dryRun: true }, { optOut: true }, { interactive: false }, { platform: 'linux' as const }]) {
      expect(shouldOfferPermissionStep({ ...base, ...o })).toBe('skip')
    }
  })
})

describe('waitForDaemon', () => {
  it('起来了就返回 true;一直没起来 ⇒ 到时限 false', async () => {
    let t = 0
    let n = 0
    const sleep = async (ms: number) => { t += ms }
    expect(await waitForDaemon({ ready: async () => ++n >= 3, sleep, now: () => t }, 10_000)).toBe(true)
    expect(n).toBe(3)
    t = 0
    expect(await waitForDaemon({ ready: async () => { throw new Error('ECONNREFUSED') }, sleep, now: () => t }, 5_000)).toBe(false)
    expect(t).toBeLessThanOrEqual(5_000)
  })
})
