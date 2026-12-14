import { afterEach, describe, expect, it } from 'vitest'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { captureForStallAlert, resolveStallScreen, sendStallAlert } from './stall-screen'
import { stalledText } from './stall-alert'
import type { ScreencaptureSpawn } from '../screen/capture'

let dir = ''
afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); dir = '' })

function fakeScreencapture(displays: number) {
  const calls: string[][] = []
  const spawn = ((_c: string, args: string[]) => {
    calls.push(args)
    const child = Object.assign(new EventEmitter(), { kill: () => true })
    const d = Number(args[args.indexOf('-D') + 1])
    queueMicrotask(() => { if (d <= displays) { writeFileSync(args[args.length - 1]!, 'png'); child.emit('close', 0) } else child.emit('close', 1) })
    return child
  }) as unknown as ScreencaptureSpawn
  return { spawn, calls }
}

describe('看门狗附截图', () => {
  it('允许了:截图、文字里说「截图见下」;审计记 reason=watchdog', async () => {
    dir = mkdtempSync(join(tmpdir(), 'stall-shot-'))
    const fake = fakeScreencapture(2), logs: string[] = []
    const shot = await captureForStallAlert({ enabled: true, stateDir: dir, probe: async () => 'granted', runtime: 'app', platform: 'darwin', spawn: fake.spawn, log: (t, l) => logs.push(`[${t}] ${l}`) })
    expect(shot.files).toHaveLength(2)
    expect(shot.note).toBe('这台电脑现在的屏幕截图见下。')
    expect(logs).toEqual(['[SCREEN] capture by=watchdog reason=watchdog files=2'])
  })
  it('没允许:不起 screencapture,文字里告诉去哪打开', async () => {
    dir = mkdtempSync(join(tmpdir(), 'stall-shot-'))
    const fake = fakeScreencapture(1)
    const shot = await captureForStallAlert({ enabled: true, stateDir: dir, probe: async () => 'not_granted', runtime: 'app', platform: 'darwin', spawn: fake.spawn })
    expect(fake.calls).toEqual([])
    expect(shot.files).toEqual([])
    expect(shot.note).toContain('系统设置 › 隐私与安全性 › 屏幕录制')
  })
  it('关掉 / 非 macOS:不查不截,文字不提截图', async () => {
    let probed = 0
    const probe = async () => { probed++; return 'granted' as const }
    expect(await captureForStallAlert({ enabled: false, stateDir: '/nope', probe, runtime: 'app' })).toEqual({ state: 'off', files: [], note: '' })
    expect(await captureForStallAlert({ enabled: true, stateDir: '/nope', probe, runtime: 'unsupported', platform: 'linux' })).toEqual({ state: 'unsupported', files: [], note: '' })
    expect(probed).toBe(0)
  })
  it('报警文字带上截图那半句,放在「恢复了我再告诉你」之前', () => {
    expect(stalledText({ machine: 'm', stalledForMs: 30_000, waitingOnFile: true, screenNote: '这台电脑现在的屏幕截图见下。' }))
      .toMatch(/点「允许」就会恢复。这台电脑现在的屏幕截图见下。恢复了我再告诉你。$/)
  })
  it('发送(假发送器):先文字后图,文字没送到的人不发图', async () => {
    const out: string[] = []
    const r = await sendStallAlert({
      recipients: ['a', 'b'], text: '卡住了', files: ['/s/1.png', '/s/2.png'],
      sendText: async (c, t) => { out.push(`${c}:text:${t}`); return c === 'a' },
      sendImage: async (c, p) => { out.push(`${c}:image:${p}`); return true },
    })
    expect(out).toEqual(['a:text:卡住了', 'a:image:/s/1.png', 'a:image:/s/2.png', 'b:text:卡住了'])
    expect(r).toEqual({ notified: 1, images: 2 })
  })
  it('测试进程里缺省不截(别截开发机的屏幕);=0 关、=1 开', () => {
    expect(resolveStallScreen({})).toBe(true)
    expect(resolveStallScreen({ VITEST: 'true' })).toBe(false)
    expect(resolveStallScreen({ VITEST: 'true', WECHAT_STALL_SCREEN: '1' })).toBe(true)
    expect(resolveStallScreen({ WECHAT_STALL_SCREEN: '0' })).toBe(false)
  })
})
