import { afterEach, describe, expect, it } from 'vitest'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { makeScreenCommand, type ScreenCommandDeps } from './command'
import type { ScreencaptureSpawn } from './capture'
import { GROUP_REFUSAL_TEXT, NO_SCREEN_TEXT, screenCaptionText, stallScreenNote, screenUnavailableText } from './text'

let dir = ''
afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); dir = '' })

function fakeScreencapture(displays: number) {
  const calls: string[][] = []
  const spawn = ((_cmd: string, args: string[]) => {
    calls.push(args)
    const child = Object.assign(new EventEmitter(), { kill: () => true })
    const d = Number(args[args.indexOf('-D') + 1])
    queueMicrotask(() => { if (d <= displays) { writeFileSync(args[args.length - 1]!, 'png'); child.emit('close', 0) } else child.emit('close', 1) })
    return child
  }) as unknown as ScreencaptureSpawn
  return { spawn, calls }
}

function make(over: Partial<ScreenCommandDeps> & { displays?: number } = {}) {
  dir = mkdtempSync(join(tmpdir(), 'screen-cmd-'))
  const texts: Array<[string, string]> = [], images: Array<[string, string]> = [], logs: string[] = []
  const fake = fakeScreencapture(over.displays ?? 1)
  const cmd = makeScreenCommand({
    stateDir: dir, platform: 'darwin', runtime: 'app',
    probe: async () => 'granted',
    sendText: async (c, t) => { texts.push([c, t]) },
    sendImage: async (c, p) => { images.push([c, p]) },
    log: (tag, l) => logs.push(`[${tag}] ${l}`),
    machineName: async () => '家里的 Mac mini',
    now: () => new Date(2026, 11, 8, 14, 3, 5),
    spawn: fake.spawn,
    ...over,
  })
  return { cmd, texts, images, logs, fake }
}

describe('按需截屏', () => {
  it('允许了:一行说明(机器名、时间、几块屏)+ 每块屏一张图,只发给发命令的人;记审计', async () => {
    const { cmd, texts, images, logs } = make({ displays: 2 })
    await cmd.capture('o@im.wechat')
    expect(texts).toEqual([['o@im.wechat', '「家里的 Mac mini」现在的屏幕(12月8日 14:03:05 截的,共 2 块屏):']])
    expect(images.map(([c, p]) => [c, p.endsWith('-d1.png') || p.endsWith('-d2.png')])).toEqual([['o@im.wechat', true], ['o@im.wechat', true]])
    expect(logs).toContain('[SCREEN] capture by=o@im.wechat reason=command files=2')
  })

  it('没允许:不起 screencapture,只回一句告诉去系统设置里打开', async () => {
    const { cmd, texts, images, fake } = make({ probe: async () => 'not_granted' })
    await cmd.capture('o@im.wechat')
    expect(fake.calls).toEqual([])
    expect(images).toEqual([])
    expect(texts).toHaveLength(1)
    expect(texts[0]![1]).toContain('系统设置 › 隐私与安全性 › 屏幕录制')
    expect(texts[0]![1]).toContain('Tendhearth CC')
  })

  it('非 macOS:「这台机器没有屏幕可截」,也不查权限', async () => {
    let probed = 0
    const { cmd, texts, fake } = make({ platform: 'linux', runtime: 'unsupported', probe: async () => { probed++; return 'granted' } })
    await cmd.capture('o@im.wechat')
    expect(texts).toEqual([['o@im.wechat', NO_SCREEN_TEXT]])
    expect(probed).toBe(0)
    expect(fake.calls).toEqual([])
  })

  it('一张都没截出来 / 图片发不出去:各回一句,不抛', async () => {
    const none = make({ displays: 0 })
    await none.cmd.capture('o')
    expect(none.texts.map(t => t[1])).toEqual(['这次没截到屏幕,稍后再试一次。'])
    rmSync(dir, { recursive: true, force: true })
    const fail = make({ sendImage: async () => { throw new Error('cdn down') } })
    await fail.cmd.capture('o')
    expect(fail.texts.map(t => t[1]).at(-1)).toBe('屏幕截到了,但图片没发出去,稍后再试一次。')
  })
})

describe('截屏的话 —— 给最终用户看', () => {
  it('不出现内部术语', () => {
    const all = [
      NO_SCREEN_TEXT, GROUP_REFUSAL_TEXT,
      screenUnavailableText('not_granted', 'app'), screenUnavailableText('unknown', 'app'), screenUnavailableText('unsupported', 'unsupported'),
      screenCaptionText('m', new Date(), 1), screenCaptionText('m', new Date(), 3),
      stallScreenNote({ state: 'granted', files: 1, runtime: 'app' }), stallScreenNote({ state: 'not_granted', files: 0, runtime: 'app' }),
    ].join('\n')
    for (const w of ['Seat', 'Epoch', 'Hand', 'TCC', 'bun', 'pid', 'daemon', 'probe', 'screencapture', '进程']) expect(all).not.toContain(w)
  })
  it('一块屏不说「共 1 块」', () => {
    expect(screenCaptionText('m', new Date(2026, 0, 2, 3, 4, 5), 1)).toBe('「m」现在的屏幕(1月2日 03:04:05 截的):')
  })
  it('卡死报警里的半句:有图 / 没允许 / 非 macOS / 关掉', () => {
    expect(stallScreenNote({ state: 'granted', files: 2, runtime: 'app' })).toBe('这台电脑现在的屏幕截图见下。')
    expect(stallScreenNote({ state: 'not_granted', files: 0, runtime: 'app' })).toContain('屏幕录制')
    expect(stallScreenNote({ state: 'unsupported', files: 0, runtime: 'unsupported' })).toBe('')
    expect(stallScreenNote({ state: 'off', files: 0, runtime: 'app' })).toBe('')
  })
})
