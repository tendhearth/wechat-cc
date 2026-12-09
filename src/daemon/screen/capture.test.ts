import { afterEach, describe, expect, it } from 'vitest'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { CAFFEINATE_BIN, captureScreensProbeFirst, SCREENCAPTURE_BIN, SCREENS_DIR, type ScreencaptureSpawn } from './capture'

let dir = ''
afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); dir = '' })

/** 假 screencapture:display ≤ displays 时把文件写出来、退出 0;别的退出 1、不写文件。 */
function fakeScreencapture(displays: number, opts: { hang?: boolean } = {}) {
  const calls: string[][] = []
  const spawn = ((cmd: string, args: string[]) => {
    calls.push([cmd, ...args])
    const child = Object.assign(new EventEmitter(), { kill: () => { queueMicrotask(() => child.emit('close', null)); return true } })
    if (opts.hang) return child
    const d = Number(args[args.indexOf('-D') + 1])
    const file = args[args.length - 1]!
    queueMicrotask(() => {
      if (d <= displays) { writeFileSync(file, `png-${d}`); child.emit('close', 0) } else child.emit('close', 1)
    })
    return child
  }) as unknown as ScreencaptureSpawn
  return { spawn, calls }
}

const base = () => { dir = mkdtempSync(join(tmpdir(), 'screen-cap-')); return { stateDir: dir, reason: 'command' as const, platform: 'darwin' as const, now: () => new Date('2026-12-08T06:03:05Z'), wake: async () => {} } }

describe('截屏:先在新进程里静默查权限,只有允许了才截', () => {
  it('没允许 ⇒ 一次 screencapture 都不起', async () => {
    const fake = fakeScreencapture(1)
    for (const state of ['not_granted', 'unknown'] as const) {
      const r = await captureScreensProbeFirst({ ...base(), probe: async () => state, spawn: fake.spawn })
      expect(r).toEqual({ kind: 'unavailable', state })
    }
    expect(fake.calls).toEqual([])
  })

  it('非 macOS ⇒ 不查、不截,unsupported', async () => {
    const fake = fakeScreencapture(1)
    let probed = 0
    const r = await captureScreensProbeFirst({ ...base(), platform: 'linux', probe: async () => { probed++; return 'granted' }, spawn: fake.spawn })
    expect(r).toEqual({ kind: 'unavailable', state: 'unsupported' })
    expect(probed).toBe(0)
    expect(fake.calls).toEqual([])
  })

  it('查权限抛错 ⇒ 当 unknown,不截', async () => {
    const fake = fakeScreencapture(1)
    const r = await captureScreensProbeFirst({ ...base(), probe: async () => { throw new Error('x') }, spawn: fake.spawn })
    expect(r).toEqual({ kind: 'unavailable', state: 'unknown' })
    expect(fake.calls).toEqual([])
  })

  it('多块屏:-D 1、2、3… 逐个截,截不出来那块就停;文件在 screens/ 里、0600', async () => {
    const fake = fakeScreencapture(2)
    const r = await captureScreensProbeFirst({ ...base(), probe: async () => 'granted', spawn: fake.spawn })
    expect(r.kind).toBe('captured')
    const files = r.kind === 'captured' ? r.files : []
    expect(files).toHaveLength(2)
    expect(fake.calls.map(c => c.slice(0, 7))).toEqual([
      [SCREENCAPTURE_BIN, '-x', '-t', 'png', '-D', '1', files[0]],
      [SCREENCAPTURE_BIN, '-x', '-t', 'png', '-D', '2', files[1]],
      [SCREENCAPTURE_BIN, '-x', '-t', 'png', '-D', '3', expect.any(String)],
    ])
    for (const f of files) expect(f.startsWith(join(dir, SCREENS_DIR) + sep)).toBe(true)
    if (process.platform !== 'win32') { // Windows 没有 POSIX mode
      for (const f of files) expect(statSync(f).mode & 0o777).toBe(0o600)
      expect(statSync(join(dir, SCREENS_DIR)).mode & 0o777).toBe(0o700)
    }
    expect(readdirSync(join(dir, SCREENS_DIR))).toHaveLength(2) // 第 3 块没截出来,不留空文件
  })

  it('一块屏 ⇒ 一张;封顶,不会无限试下去', async () => {
    const one = fakeScreencapture(1)
    const r1 = await captureScreensProbeFirst({ ...base(), probe: async () => 'granted', spawn: one.spawn })
    expect(r1.kind === 'captured' && r1.files.length).toBe(1)
    rmSync(dir, { recursive: true, force: true })
    const many = fakeScreencapture(100)
    const r2 = await captureScreensProbeFirst({ ...base(), probe: async () => 'granted', spawn: many.spawn, maxDisplays: 4 })
    expect(r2.kind === 'captured' && r2.files.length).toBe(4)
    expect(many.calls).toHaveLength(4)
  })

  it('screencapture 卡住 ⇒ 到时限杀掉,不等下去(主线程只异步等)', async () => {
    const fake = fakeScreencapture(1, { hang: true })
    const r = await captureScreensProbeFirst({ ...base(), probe: async () => 'granted', spawn: fake.spawn, timeoutMs: 50 })
    expect(r).toEqual({ kind: 'captured', files: [] })
  })

  it('审计:每次一行 [SCREEN] capture by=… reason=… files=N(没截也记)', async () => {
    const lines: string[] = []
    const log = (tag: string, line: string) => lines.push(`[${tag}] ${line}`)
    await captureScreensProbeFirst({ ...base(), by: 'o@im.wechat', probe: async () => 'granted', spawn: fakeScreencapture(2).spawn, log })
    await captureScreensProbeFirst({ ...base(), by: 'o@im.wechat', probe: async () => 'not_granted', spawn: fakeScreencapture(2).spawn, log })
    await captureScreensProbeFirst({ ...base(), reason: 'watchdog', by: 'watchdog', probe: async () => 'granted', spawn: fakeScreencapture(1).spawn, log })
    expect(lines).toEqual([
      '[SCREEN] capture by=o@im.wechat reason=command files=2',
      '[SCREEN] capture by=o@im.wechat reason=command files=0 screen=not_granted',
      '[SCREEN] capture by=watchdog reason=watchdog files=1',
    ])
  })

  it('截之前先叫醒显示器(睡着时截出来是全黑的):caffeinate -u 在第一次 screencapture 之前;没允许就不叫', async () => {
    const order: string[] = []
    const fake = fakeScreencapture(1)
    const spawn = ((cmd: string, args: string[], o: unknown) => {
      order.push(cmd)
      if (cmd === CAFFEINATE_BIN) {
        expect(args).toEqual(['-u', '-t', '5'])
        return Object.assign(new EventEmitter(), { unref: () => {} })
      }
      return (fake.spawn as unknown as (c: string, a: string[], o: unknown) => unknown)(cmd, args, o)
    }) as unknown as ScreencaptureSpawn
    const { wake: _noWake, ...noWake } = base()
    const r = await captureScreensProbeFirst({ ...noWake, probe: async () => 'granted', spawn, wakeSettleMs: 0 })
    expect(r.kind === 'captured' && r.files.length).toBe(1)
    expect(order).toEqual([CAFFEINATE_BIN, SCREENCAPTURE_BIN, SCREENCAPTURE_BIN])
    order.length = 0
    await captureScreensProbeFirst({ ...noWake, probe: async () => 'not_granted', spawn, wakeSettleMs: 0 })
    expect(order).toEqual([])
  })
})
