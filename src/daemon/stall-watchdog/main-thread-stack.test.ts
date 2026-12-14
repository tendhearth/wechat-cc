import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { captureMainThreadStack, parseSampleMainThread } from './main-thread-stack'

// 真机抓的:bun 主线程同步打开一个没有写端的 FIFO,和 2026-12-07 homes 卡在权限框上的样子一样(停在 openat)。
const OPENAT = readFileSync(join(__dirname, '__fixtures__', 'sample-openat-main-thread.txt'), 'utf8')

describe('parseSampleMainThread —— 从 sample 的调用图里认出主线程停在哪', () => {
  it('停在 openat ⇒ 最深的有名字的帧是它,判为「在等文件 / 权限框」', () => {
    const s = parseSampleMainThread(OPENAT)
    expect(s.frames.slice(-2)).toEqual(['openat$NOCANCEL', '__openat_nocancel'])
    expect(s.waitingOnFile).toBe(true)
  })

  it('停在别处(等锁)⇒ 不说是权限框', () => {
    const text = [
      'Call graph:',
      '    500 Thread_1   DispatchQueue_1: com.apple.main-thread  (serial)',
      '    + 500 start  (in dyld) + 6652  [0x1]',
      '    +   500 ???  (in bun)  load address 0x1 + 0x2  [0x3]',
      '    +     500 _pthread_cond_wait  (in libsystem_pthread.dylib) + 980  [0x4]',
      '    +       500 __psynch_cvwait  (in libsystem_kernel.dylib) + 8  [0x5]',
      '    500 Thread_2: other',
      '    + 500 open  (in libsystem_kernel.dylib) + 1  [0x6]',
    ].join('\n')
    const s = parseSampleMainThread(text)
    expect(s.frames).toEqual(['start', '_pthread_cond_wait', '__psynch_cvwait'])
    expect(s.waitingOnFile).toBe(false)
  })

  it('有分支时只沿样本最多的第一条走', () => {
    const text = [
      '    9 Thread_1   DispatchQueue_1: com.apple.main-thread  (serial)',
      '    + 9 start  (in dyld) + 1  [0x1]',
      '    +   7 openat  (in libsystem_kernel.dylib) + 1  [0x2]',
      '    +   2 kevent  (in libsystem_kernel.dylib) + 1  [0x3]',
    ].join('\n')
    expect(parseSampleMainThread(text)).toEqual({ frames: ['start', 'openat'], waitingOnFile: true })
  })

  it('认不出的输入 ⇒ 空,不抛', () => {
    expect(parseSampleMainThread('garbage')).toEqual({ frames: [], waitingOnFile: false })
  })

  it('非 macOS ⇒ 不去跑 sample', () => {
    expect(captureMainThreadStack(process.pid, { platform: 'linux' })).toBeNull()
  })
})
