import { describe, expect, it } from 'vitest'
import { EventEmitter } from 'node:events'
import { join } from 'node:path'
import { findOnPath } from '../../lib/util'
import { defaultScreenChildSpawn, makeScreenChildRunner, parseScreenChildOutput, selfCliForDaemon, type ScreenChildSpawn } from './screen-child'

const REPO = join(__dirname, '..', '..', '..')
const CLI = join(REPO, 'cli.ts')

describe('parseScreenChildOutput', () => {
  it('取最后一行认得的 JSON;别的行(日志)跳过;认不出 ⇒ unknown', () => {
    expect(parseScreenChildOutput('{"screen":"granted"}\n')).toBe('granted')
    expect(parseScreenChildOutput('some log\n{"screen":"not_granted"}\n\n')).toBe('not_granted')
    expect(parseScreenChildOutput('{"screen":"maybe"}')).toBe('unknown')
    expect(parseScreenChildOutput('')).toBe('unknown')
  })
})

describe('selfCliForDaemon', () => {
  it('源码模式:跑 daemon 的那个运行时 + 仓库里的 cli.ts', () => {
    const r = selfCliForDaemon()
    expect(r).toEqual({ cmd: process.execPath, args: [CLI] })
  })
})

/** 假 spawn:记下命令行,按脚本吐输出 / 退出。 */
function fakeSpawn(script: (child: EventEmitter & { stdout: EventEmitter & { setEncoding(): void }; kill(sig?: string): boolean }) => void) {
  const seen: Array<{ cmd: string; args: string[]; opts: Record<string, unknown> }> = []
  let killed = ''
  const spawn = ((cmd: string, args: string[], opts: Record<string, unknown>) => {
    seen.push({ cmd, args, opts })
    const stdout = Object.assign(new EventEmitter(), { setEncoding() {} })
    const child = Object.assign(new EventEmitter(), { stdout, kill: (sig?: string) => { killed = sig ?? 'SIGTERM'; return true } })
    queueMicrotask(() => script(child))
    return child
  }) as unknown as ScreenChildSpawn
  return { spawn, seen, killed: () => killed }
}

describe('makeScreenChildRunner', () => {
  const resolve = () => ({ cmd: '/Apps/Tendhearth CC.app/Contents/MacOS/tendhearth-cc-cli', args: [] })

  it('查 / 要各自跑对应的隐藏子命令,窗口隐藏,读回一行 JSON', async () => {
    const f = fakeSpawn(c => { c.stdout.emit('data', '{"screen":"granted"}\n'); c.emit('close', 0) })
    const run = makeScreenChildRunner({ resolve, spawn: f.spawn })
    expect(await run('probe')).toBe('granted')
    expect(await run('request')).toBe('granted')
    expect(f.seen.map(s => [s.cmd, ...s.args].join(' '))).toEqual([
      '/Apps/Tendhearth CC.app/Contents/MacOS/tendhearth-cc-cli permissions _probe-screen',
      '/Apps/Tendhearth CC.app/Contents/MacOS/tendhearth-cc-cli permissions _request-screen',
    ])
    expect(f.seen[0]!.opts.windowsHide).toBe(true)
  })

  it('子进程不答话 ⇒ 到时限杀掉,记 unknown(不挂住 daemon)', async () => {
    const f = fakeSpawn(() => { /* 永远不退出 */ })
    const run = makeScreenChildRunner({ resolve, spawn: f.spawn, timeoutMs: 20 })
    expect(await run('probe')).toBe('unknown')
    expect(f.killed()).toBe('SIGKILL')
  })

  it('起不来 / 出错 / 找不到自己的命令行 ⇒ unknown,不抛', async () => {
    const boom = (() => { throw new Error('ENOENT') }) as unknown as ScreenChildSpawn
    expect(await makeScreenChildRunner({ resolve, spawn: boom })('probe')).toBe('unknown')
    const err = fakeSpawn(c => c.emit('error', new Error('EACCES')))
    expect(await makeScreenChildRunner({ resolve, spawn: err.spawn })('probe')).toBe('unknown')
    expect(await makeScreenChildRunner({ resolve: () => ({ error: 'self_cli_not_found' as const }), spawn: err.spawn })('probe')).toBe('unknown')
  })
})

// 真的默认 spawn(defaultScreenChildSpawn)+ 真的 CLI:`bun cli.ts permissions _probe-screen`(只查,从不弹框)。
describe.skipIf(!findOnPath('bun'))('真子进程:defaultScreenChildSpawn 跑真的隐藏子命令', () => {
  it('macOS ⇒ granted / not_granted;别的系统 ⇒ unsupported', async () => {
    const run = makeScreenChildRunner({ spawn: defaultScreenChildSpawn, resolve: () => ({ cmd: findOnPath('bun')!, args: [CLI] }), timeoutMs: 30_000 })
    const r = await run('probe')
    if (process.platform === 'darwin') expect(['granted', 'not_granted']).toContain(r)
    else expect(r).toBe('unsupported')
  }, 40_000)
})
