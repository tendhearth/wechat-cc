import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createFsAccessMonitor } from '../../lib/fs-access'
import type { ScreenCaptureState } from '../../lib/screen-access'
import { createSetupPermissions, describeScreenAccess, detectPermissionsRuntime, SOURCE_MODE_HINT } from './service'
import type { ScreenChildKind } from './screen-child'
import { permissionsPath, readPermissions } from './store'

const never = () => new Promise<never>(() => {})
const eperm = () => Object.assign(new Error('EPERM'), { code: 'EPERM' })

/** 假时钟:sleep 只拨表,不真等。 */
function clock(start = Date.parse('2026-12-08T10:00:00Z')) {
  let t = start
  return { now: () => t, sleep: async (ms: number) => { t += ms }, advance: (ms: number) => { t += ms } }
}

/** 假的子进程:按顺序回答;记下每次是查还是要。 */
function screenScript(answers: Partial<Record<ScreenChildKind, ScreenCaptureState[]>>, fallback: ScreenCaptureState = 'not_granted') {
  const calls: ScreenChildKind[] = []
  const queues = { probe: [...(answers.probe ?? [])], request: [...(answers.request ?? [])] }
  return { calls, run: async (k: ScreenChildKind) => { calls.push(k); return queues[k].shift() ?? fallback } }
}

let stateDir = ''
beforeEach(() => { stateDir = mkdtempSync(join(tmpdir(), 'setup-perms-')) })
afterEach(() => { rmSync(stateDir, { recursive: true, force: true }) })

const okFs = () => createFsAccessMonitor({ home: '/Users/x', platform: 'darwin', readdir: async () => [] })

describe('detectPermissionsRuntime', () => {
  it('在 X.app/Contents/MacOS 里 ⇒ app;裸 bun ⇒ source;非 macOS ⇒ unsupported', () => {
    expect(detectPermissionsRuntime('darwin', '/Applications/Tendhearth CC.app/Contents/MacOS/tendhearth-cc-cli')).toBe('app')
    expect(detectPermissionsRuntime('darwin', '/Users/x/.bun/bin/bun')).toBe('source')
    expect(detectPermissionsRuntime('linux', '/usr/bin/wechat-cc-cli')).toBe('unsupported')
    expect(detectPermissionsRuntime('win32', 'C:\\x\\wechat-cc-cli.exe')).toBe('unsupported')
  })
})

describe('request —— 设置时要权限', () => {
  it('屏幕:先只查;没允许才起子进程要(弹框),然后每 2 秒起新进程查,允许了就停', async () => {
    const c = clock()
    const screen = screenScript({ probe: ['not_granted', 'not_granted', 'granted'], request: ['not_granted'] })
    const sp = createSetupPermissions({ stateDir, fsAccess: okFs(), screenChild: screen.run, runtime: 'app', now: c.now, sleep: c.sleep })
    const r = await sp.request(['screen'])
    expect(screen.calls).toEqual(['probe', 'request', 'probe', 'probe'])
    expect(r.ok && r.items.screen.state).toBe('granted')
    const rec = readPermissions(stateDir).items.screen!
    expect(rec.state).toBe('granted')
    expect(rec.requestedAt).toBe('2026-12-08T10:00:00.000Z')
    expect(rec.checkedAt).toBe('2026-12-08T10:00:04.000Z')
  })

  it('已经允许过 ⇒ 不弹框(不起 request 子进程)', async () => {
    const screen = screenScript({ probe: ['granted'] })
    const sp = createSetupPermissions({ stateDir, fsAccess: okFs(), screenChild: screen.run, runtime: 'app' })
    const r = await sp.request(['screen'])
    expect(screen.calls).toEqual(['probe'])
    expect(r.ok && r.items.screen.state).toBe('granted')
  })

  it('屏幕前没人点:到 2 分钟就停,记「待授权」(pending),不无限等', async () => {
    const c = clock()
    const screen = screenScript({}, 'not_granted')
    const sp = createSetupPermissions({ stateDir, fsAccess: okFs(), screenChild: screen.run, runtime: 'app', now: c.now, sleep: c.sleep })
    const r = await sp.request(['screen'])
    expect(r.ok && r.items.screen.state).toBe('pending')
    expect(screen.calls.filter(k => k === 'request')).toHaveLength(1)
    // 2 分钟、每 2 秒一次:首查 1 + 轮询 ≤ 59
    expect(screen.calls.filter(k => k === 'probe').length).toBeLessThanOrEqual(60)
    expect(c.now() - Date.parse('2026-12-08T10:00:00Z')).toBeLessThanOrEqual(120_000)
    expect(readPermissions(stateDir).items.screen?.state).toBe('pending')
  })

  it('文件夹:用 daemon 里的异步探针;框在等人点就每 2 秒再探,点完记下结果', async () => {
    const c = clock()
    let click: () => void = () => {}
    const dialog = new Promise<unknown>(r => { click = () => r([]) })   // 那次 readdir 一直等到有人点「允许」
    const fs = createFsAccessMonitor({ home: '/Users/x', platform: 'darwin', timeoutMs: 5, readdir: async (p) => {
      if (p.endsWith('Documents')) return dialog
      if (p.endsWith('Downloads')) throw eperm()
      return []
    } })
    let refreshes = 0
    const watched = { ...fs, refresh: async () => { if (++refreshes === 3) click(); return fs.refresh() } }
    const sp = createSetupPermissions({ stateDir, fsAccess: watched, screenChild: screenScript({}).run, runtime: 'app', now: c.now, sleep: c.sleep })
    const r = await sp.request(['documents', 'desktop', 'downloads'])
    expect(r.ok && [r.items.documents.state, r.items.desktop.state, r.items.downloads.state]).toEqual(['granted', 'granted', 'denied'])
    expect(refreshes).toBe(3)
    const stored = readPermissions(stateDir).items
    expect(stored.documents?.state).toBe('granted')
    expect(stored.downloads?.state).toBe('denied')
    expect(stored.screen).toBeUndefined()
  })

  it('文件夹的框一直没人点 ⇒ 到时限记 pending', async () => {
    const c = clock()
    const fs = createFsAccessMonitor({ home: '/Users/x', platform: 'darwin', timeoutMs: 1, readdir: async (p) => p.endsWith('Documents') ? never() : [] })
    const sp = createSetupPermissions({ stateDir, fsAccess: fs, screenChild: screenScript({}).run, runtime: 'app', now: c.now, sleep: c.sleep })
    const r = await sp.request(['documents'])
    expect(r.ok && r.items.documents.state).toBe('pending')
    expect(c.now() - Date.parse('2026-12-08T10:00:00Z')).toBeLessThanOrEqual(120_000)
  })

  it('屏幕和文件夹并行,同一时刻只跑一轮(并发的请求拿同一个结果)', async () => {
    const screen = screenScript({ probe: ['granted'] })
    const sp = createSetupPermissions({ stateDir, fsAccess: okFs(), screenChild: screen.run, runtime: 'app' })
    const [a, b] = await Promise.all([sp.request(), sp.request()])
    expect(a).toBe(b)
    expect(screen.calls).toEqual(['probe'])
    expect(a.ok && Object.values(a.items).map(i => i.state)).toEqual(['granted', 'granted', 'granted', 'granted'])
  })

  it('源码版(裸 bun)⇒ 跳过:不起子进程、不读目录、不写文件,带提示', async () => {
    const screen = screenScript({})
    let reads = 0
    const fs = createFsAccessMonitor({ home: '/Users/x', platform: 'darwin', readdir: async () => { reads++; return [] } })
    const sp = createSetupPermissions({ stateDir, fsAccess: fs, screenChild: screen.run, runtime: 'source' })
    const r = await sp.request()
    expect(r).toEqual({ ok: false, skipped: 'source_mode', runtime: 'source', hint: SOURCE_MODE_HINT })
    expect(r.ok === false && r.hint).toContain('bun')
    expect(screen.calls).toEqual([])
    expect(reads).toBe(0)
    expect(() => statSync(permissionsPath(stateDir))).toThrow()
  })

  it('非 macOS ⇒ 每项都记 unsupported,什么都不弹', async () => {
    const screen = screenScript({})
    const sp = createSetupPermissions({ stateDir, fsAccess: okFs(), screenChild: screen.run, runtime: 'unsupported' })
    const r = await sp.request()
    expect(r.ok && Object.values(r.items).map(i => i.state)).toEqual(['unsupported', 'unsupported', 'unsupported', 'unsupported'])
    expect(screen.calls).toEqual([])
    expect(readPermissions(stateDir).items.screen?.state).toBe('unsupported')
  })
})

describe('status / snapshot —— 运行时只做静默检查', () => {
  it('status:屏幕起子进程「只查」(从不 request),结果缓存 5 分钟,过期再查', async () => {
    const c = clock()
    const screen = screenScript({ probe: ['not_granted', 'granted'] })
    const sp = createSetupPermissions({ stateDir, fsAccess: okFs(), screenChild: screen.run, runtime: 'app', now: c.now, sleep: c.sleep })
    expect((await sp.status()).items.screen.state).toBe('pending')
    expect((await sp.status()).items.screen.state).toBe('pending')
    expect(screen.calls).toEqual(['probe'])
    c.advance(5 * 60_000)
    expect((await sp.status()).items.screen.state).toBe('granted')
    expect(screen.calls).toEqual(['probe', 'probe'])
    expect(readPermissions(stateDir).items.screen?.state).toBe('granted')
  })

  it('snapshot 不等:先给存下的,后台去查', async () => {
    let release: (s: ScreenCaptureState) => void = () => {}
    const calls: ScreenChildKind[] = []
    const sp = createSetupPermissions({ stateDir, fsAccess: okFs(), runtime: 'app', screenChild: (k) => { calls.push(k); return new Promise(r => { release = r }) } })
    expect(sp.snapshot().items.screen.state).toBe('pending')
    expect(sp.snapshot().items.screen.state).toBe('pending')
    expect(calls).toEqual(['probe'])   // 同时只有一个检查在跑
    release('granted')
    await new Promise(r => setTimeout(r, 0))
    expect(sp.snapshot().items.screen.state).toBe('granted')
  })

  it('查不了(unknown)⇒ 不改记录;设置时记的 requestedAt 留着', async () => {
    writeFileSync(permissionsPath(stateDir), JSON.stringify({ version: 1, items: { screen: { state: 'granted', requestedAt: '2026-12-01T00:00:00.000Z', checkedAt: '2026-12-01T00:00:00.000Z' } } }))
    const sp = createSetupPermissions({ stateDir, fsAccess: okFs(), screenChild: async () => 'unknown', runtime: 'app' })
    const v = await sp.status()
    expect(v.items.screen).toEqual({ state: 'granted', requestedAt: '2026-12-01T00:00:00.000Z', checkedAt: '2026-12-01T00:00:00.000Z' })
  })

  it('文件夹只看上一次探到的,不为了看状态去读目录(读目录可能弹框)', async () => {
    let reads = 0
    const fs = createFsAccessMonitor({ home: '/Users/x', platform: 'darwin', readdir: async () => { reads++; return [] } })
    const sp = createSetupPermissions({ stateDir, fsAccess: fs, screenChild: async () => 'granted', runtime: 'app' })
    expect((await sp.status()).items.documents.state).toBe('pending')
    expect(reads).toBe(0)
    await fs.refresh()   // health 那边探过了
    expect((await sp.status()).items.documents.state).toBe('granted')
  })

  it('源码版 / 非 macOS:不起子进程', async () => {
    for (const runtime of ['source', 'unsupported'] as const) {
      const screen = screenScript({})
      const sp = createSetupPermissions({ stateDir, fsAccess: okFs(), screenChild: screen.run, runtime })
      const v = await sp.status()
      sp.snapshot()
      expect(screen.calls).toEqual([])
      expect(v.runtime).toBe(runtime)
      if (runtime === 'source') expect(v.hint).toBe(SOURCE_MODE_HINT)
      else expect(v.items.screen.state).toBe('unsupported')
    }
  })

  it('permissions.json 读坏了 ⇒ 当没有,不抛;写出来是 0600', async () => {
    writeFileSync(permissionsPath(stateDir), '{ not json')
    const sp = createSetupPermissions({ stateDir, fsAccess: okFs(), screenChild: async () => 'granted', runtime: 'app' })
    expect((await sp.status()).items.screen.state).toBe('granted')
    expect(JSON.parse(readFileSync(permissionsPath(stateDir), 'utf8')).items.screen.state).toBe('granted')
    if (process.platform !== 'win32') expect(statSync(permissionsPath(stateDir)).mode & 0o777).toBe(0o600)
  })
})

describe('describeScreenAccess —— 给人看的一句', () => {
  it('白话、说 Tendhearth CC,不带内部词', () => {
    for (const s of ['granted', 'pending', 'denied'] as const) {
      const t = describeScreenAccess(s, 'app')
      expect(t).toContain('Tendhearth CC')
      expect(t).not.toMatch(/TCC|bun|daemon|Seat|Hand|Epoch/)
    }
    expect(describeScreenAccess('pending', 'app')).toContain('系统设置 › 隐私与安全性 › 屏幕录制')
    expect(describeScreenAccess('unsupported', 'unsupported')).toBe('这台电脑没有屏幕可截')
    expect(describeScreenAccess('pending', 'source')).toBe(SOURCE_MODE_HINT)
  })
})
