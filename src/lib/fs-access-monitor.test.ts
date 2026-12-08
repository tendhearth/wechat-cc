// @repo-guard daemon 代码里不许调同步的文件夹权限探针(权限框没人点时会冻住整个 daemon)
import { afterAll, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, openSync, closeSync, constants, readFileSync, readdirSync, rmSync } from 'node:fs'
import { promises as fsPromises } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createFsAccessMonitor, describeFsAccess } from './fs-access'

// 2026-12-07 homes 真机:launchd 起的 daemon 读 ~/Documents 时,系统弹权限框,那次 openat 一直等到有人点。
// 同步探针放在主线程 ⇒ 一次 /v1/health 冻住整个 daemon。这里证明新探针:不卡调用方、限时、卡住的那次不重复发。

const err = (code: string) => Object.assign(new Error(code), { code })
const never = () => new Promise<never>(() => {})

describe('createFsAccessMonitor —— daemon 用的异步文件夹权限探针', () => {
  it('还没探完时 snapshot 立刻返回 unknown;探完后给真结果(denied / ok / missing)', async () => {
    const m = createFsAccessMonitor({ home: '/Users/x', platform: 'darwin', readdir: async (p) => {
      if (p.endsWith('Documents')) throw err('EPERM')
      if (p.endsWith('Downloads')) throw err('ENOENT')
      return []
    } })
    const first = m.snapshot()
    expect(first.folders.map(f => f.state)).toEqual(['unknown', 'unknown', 'unknown'])
    const r = await m.refresh()
    expect(Object.fromEntries(r.folders.map(f => [f.folder, f.state]))).toEqual({ documents: 'denied', desktop: 'ok', downloads: 'missing' })
    expect(r.anyDenied).toBe(true)
    expect(m.snapshot().anyDenied).toBe(true)
  })

  it('readdir 一直不返回(权限框没人点):限时记 unknown 并写明原因,不 throw、不挂住', async () => {
    const m = createFsAccessMonitor({ home: '/Users/x', platform: 'darwin', timeoutMs: 30, readdir: async (p) => p.endsWith('Documents') ? never() : [] })
    const started = Date.now()
    const r = await m.refresh()
    expect(Date.now() - started).toBeLessThan(2_000)
    const docs = r.folders.find(f => f.folder === 'documents')!
    expect(docs.state).toBe('unknown')
    expect(docs.error).toContain('权限框')
    expect(docs.waiting).toBe(true)
    expect(r.anyWaiting).toBe(true)
    expect(r.folders.find(f => f.folder === 'desktop')!.waiting).toBeUndefined()
    expect(r.folders.find(f => f.folder === 'desktop')!.state).toBe('ok')
    expect(describeFsAccess(r)).toBe('Tendhearth CC 在等这台电脑上有人点「允许」(想读「Documents」)—— 点完就好,不用重启')
  })

  it('还没探完(unknown 但不是在等人点)⇒ 提示说「还在检查」,不说「正常」', () => {
    const m = createFsAccessMonitor({ home: '/Users/x', platform: 'darwin', readdir: () => never() })
    const r = m.snapshot()
    expect(r.anyWaiting).toBe(false)
    expect(describeFsAccess(r)).toBe('文件访问还在检查')
  })

  it('卡住的那次没返回之前,再探也不会再发一个 readdir(线程池不越积越多);返回之后才重新探', async () => {
    let release: (() => void) | null = null
    const calls: string[] = []
    const m = createFsAccessMonitor({ home: '/Users/x', platform: 'darwin', timeoutMs: 20, readdir: (p) => {
      calls.push(p)
      if (p.endsWith('Documents') && calls.filter(c => c === p).length === 1) return new Promise(res => { release = () => res([]) })
      return Promise.resolve([])
    } })
    await m.refresh(); await m.refresh(); await m.refresh()
    expect(calls.filter(c => c.endsWith('Documents'))).toHaveLength(1)
    release!()
    await new Promise(r => setTimeout(r, 5))
    const r = await m.refresh()
    expect(calls.filter(c => c.endsWith('Documents'))).toHaveLength(2)
    expect(r.folders.find(f => f.folder === 'documents')!.state).toBe('ok')
  })

  it('同时来几次 snapshot 只发一轮探测', async () => {
    let n = 0
    const m = createFsAccessMonitor({ home: '/Users/x', platform: 'darwin', readdir: async () => { n++; return [] } })
    m.snapshot(); m.snapshot(); m.snapshot()
    await m.refresh()
    expect(n).toBe(3) // 三个目录各一次
  })
})

// 真系统调用卡住(不打桩):FIFO 没有写端时 open 会一直阻塞 —— 和权限框里的 openat 同一种卡法。
// 要证明的是卡在运行时线程池里,主线程照常转(定时器照常触发),探针按时给出 unknown。
describe.skipIf(process.platform === 'win32')('真阻塞的系统调用不卡主线程', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wcc-fsprobe-'))
  const fifo = join(dir, 'blocked')
  afterAll(() => {
    // 打开写端,放走卡在 open 上的那个线程池线程,再清理。
    try { closeSync(openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK)) } catch { /* 读端已走 */ }
    rmSync(dir, { recursive: true, force: true })
  })

  it('Documents 的 readdir 卡在 open(FIFO)上:定时器照常跑,探针 200ms 内交 unknown', async () => {
    execFileSync('mkfifo', [fifo])
    const m = createFsAccessMonitor({ home: dir, platform: 'darwin', timeoutMs: 150, readdir: (p) =>
      p.endsWith('Documents') ? fsPromises.open(fifo, 'r').then(h => h.close()) : Promise.resolve([]) })
    let ticks = 0
    const ticker = setInterval(() => { ticks++ }, 10)
    const r = await m.refresh()
    clearInterval(ticker)
    expect(ticks).toBeGreaterThanOrEqual(5)
    expect(r.folders.find(f => f.folder === 'documents')!.state).toBe('unknown')
  })
})

describe('daemon 里不许用同步探针', () => {
  // 以后谁在 daemon 代码里又直接调同步的 probeFsAccess,弹框时整个 daemon 会再冻住。
  const walk = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap(e =>
    e.isDirectory() ? walk(join(d, e.name)) : e.name.endsWith('.ts') && !e.name.endsWith('.test.ts') ? [join(d, e.name)] : [])
  it('src/daemon 下没有 probeFsAccess(', () => {
    const root = join(__dirname, '..', 'daemon')
    const hits = walk(root).filter(f => /\bprobeFsAccess\(/.test(readFileSync(f, 'utf8')))
    expect(hits).toEqual([])
  })
})
