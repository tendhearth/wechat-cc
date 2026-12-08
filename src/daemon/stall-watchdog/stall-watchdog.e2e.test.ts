/**
 * 真线程、真阻塞:子进程的主线程同步卡在 open(FIFO) 上(和 2026-12-07 homes 卡在权限框上一样是内核里的阻塞),
 * 看门狗线程照常运转:报「卡住了」(macOS 上能认出是卡在打开文件),主线程放开后报「恢复了」。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { spawn, execFileSync } from 'node:child_process'
import { closeSync, constants, existsSync, mkdtempSync, openSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const lines = (p: string) => existsSync(p) ? readFileSync(p, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : []
let dir = ''
afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); dir = '' })

describe('stall watchdog —— 主线程真卡住时,另一个线程照样报警', () => {
  it.skipIf(process.platform === 'win32')('卡住 ⇒ 报一次;放开 ⇒ 报恢复', async () => {
    dir = mkdtempSync(join(tmpdir(), 'stall-e2e-'))
    const fifo = join(dir, 'fifo'), outbox = join(dir, 'outbox.jsonl'), events = join(dir, 'events.jsonl')
    execFileSync('mkfifo', [fifo])
    // Worker + SharedArrayBuffer 走的是 Bun 的实现(daemon 跑在 Bun 上);vitest 若跑在 Node 下,子进程仍用 bun
    const child = spawn(process.versions.bun ? process.execPath : 'bun', [join(__dirname, '__fixtures__', 'stall-harness.ts'), dir, outbox, events, fifo], { stdio: 'ignore', env: { ...process.env, WECHAT_STATE_DIR: dir } })
    const exited = new Promise<number | null>(r => child.on('exit', code => r(code)))
    try {
      // 主线程卡着:只有看门狗线程自己写的东西(报警、事故流水)会出现;主线程那边的事件要等它放开才收得到
      await expect.poll(() => lines(outbox).length, { timeout: 10_000, interval: 100 }).toBe(1)
      expect(lines(events).map(e => e.type)).toEqual(['ready', 'blocking'])
      const stalled = lines(join(dir, 'stall-incidents.jsonl'))[0]
      expect(stalled.kind).toBe('stalled')
      expect(stalled.stalledForMs).toBeGreaterThanOrEqual(800)
      expect(stalled.notified).toBe(1)
      if (process.platform === 'darwin') {
        expect(stalled.waitingOnFile).toBe(true)
        expect(lines(outbox)[0].text).toContain('系统权限框')
      }
      expect(lines(outbox)[0].text).toContain('「test-mac」上的 Tendhearth CC 卡住了')
      // 放开:打开写端,子进程主线程的 open 返回
      const w = openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK); closeSync(w)
      await expect.poll(() => lines(events).map(e => e.type), { timeout: 10_000, interval: 100 }).toEqual(['ready', 'blocking', 'unblocked', 'stalled', 'recovered'])
      expect(lines(outbox).map(l => l.text)).toEqual([expect.stringContaining('卡住了'), expect.stringContaining('恢复了')])
      const incidents = lines(join(dir, 'stall-incidents.jsonl'))
      expect(incidents.map(i => i.kind)).toEqual(['stalled', 'recovered'])
      expect(await exited).toBe(0)
    } finally {
      child.kill('SIGKILL')
    }
  }, 30_000)
})
