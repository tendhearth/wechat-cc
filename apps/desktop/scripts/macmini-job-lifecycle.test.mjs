import { test, expect, vi, afterEach } from 'vitest'
import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { jobLifecycle, waitForStep } from './macmini-job-lifecycle.mjs'

for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129], ['timeout', 124]]) {
  test(`${signal} stops owned groups before release, with forced kill after grace`, async () => {
    const processRef = new EventEmitter()
    const events = []
    const timers = []
    processRef.kill = (pid, sig) => events.push([pid, sig])
    processRef.exit = value => events.push(['exit', value])
    const lifecycle = jobLifecycle({ processRef, setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length }, clearTimer: vi.fn(), timeoutMs: 20 })
    lifecycle.acquired(async () => { events.push('release') })
    lifecycle.onStop(async () => { events.push('cleanup') })
    const child = new EventEmitter(); child.pid = 123
    lifecycle.track(child)
    if (signal === 'timeout') timers[0].fn(); else processRef.emit(signal)
    expect(events).toEqual([[-123, 'SIGTERM']])
    expect(() => lifecycle.assertRunning()).toThrow('Mini job is stopping')
    const finishing = lifecycle.finish()
    expect(finishing).toBeInstanceOf(Promise)
    expect(timers[1].ms).toBe(5000)
    timers[1].fn()
    expect(events).toEqual([[-123, 'SIGTERM'], [-123, 'SIGKILL']])
    child.emit('close')
    await finishing
    await new Promise(resolve => setImmediate(resolve))
    expect(events).toEqual([[-123, 'SIGTERM'], [-123, 'SIGKILL'], 'cleanup', 'release', ['exit', code]])
    expect(processRef.listenerCount('SIGTERM')).toBe(0)
  })
}

test('normal completion cancels timeout, removes handlers and releases', async () => {
  const processRef = new EventEmitter()
  const release = vi.fn(), clearTimer = vi.fn()
  const lifecycle = jobLifecycle({ processRef, setTimer: () => 7, clearTimer })
  lifecycle.acquired(release)
  await lifecycle.finish()
  expect(release).toHaveBeenCalledOnce()
  expect(clearTimer).toHaveBeenCalledWith(7)
  expect(processRef.listenerCount('SIGHUP')).toBe(0)
})

test('late tracked child during stop cleanup is terminated and closed before release',async()=>{
 const processRef=new EventEmitter(),events=[]
 processRef.kill=(pid,signal)=>events.push([pid,signal]);processRef.exit=code=>events.push(['exit',code])
 let continueCleanup,enteredCleanup
 const cleanupEntered=new Promise(r=>enteredCleanup=r),cleanupGate=new Promise(r=>continueCleanup=r)
 const lifecycle=jobLifecycle({processRef})
 lifecycle.acquired(async()=>events.push('release'))
 lifecycle.onStop(async()=>{enteredCleanup();await cleanupGate})
 processRef.emit('SIGTERM');await cleanupEntered
 const late=new EventEmitter();late.pid=456
 lifecycle.track(late)
 expect(events).toContainEqual([-456,'SIGTERM'])
 continueCleanup();await new Promise(r=>setImmediate(r))
 expect(events).not.toContain('release')
 late.emit('close');await lifecycle.finish()
 expect(events).toContain('release')
})

// 2026-12-12 xgz 上跑 App 全套:每条流程结束后都留下一个 `simctl spawn … log stream`(Maestro 起的,ppid 变成 1),
// 跑到第 31 条时攒了 30 个;还有一个 `simctl io recordVideo` 连任务结束、模拟器关机后都还活着。
// 第 31 条的测试驱动进程退出后,Maestro 空等了 13 分钟没人管,家族锁一直被占着。
const alive = pid => { try { process.kill(pid, 0); return true } catch (error) { return error.code !== 'ESRCH' } }
const gone = async pid => { for (let i = 0; i < 100 && alive(pid); i++) await new Promise(resolve => setTimeout(resolve, 20)); return !alive(pid) }
const spawned = []
const detachedShell = script => { const child = spawn('/bin/sh', ['-c', script], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] }); spawned.push(child.pid); return child }
// 断言没过也不把 sleep 留在跑测试的机器上。
afterEach(() => { for (const pid of spawned.splice(0)) try { process.kill(-pid, 'SIGKILL') } catch {} })

test.skipIf(process.platform === 'win32')('a finished step takes the background processes it left in its group with it', async () => {
  const child = detachedShell('sleep 300 >/dev/null 2>&1 & echo $!')
  let out = ''
  child.stdout.on('data', chunk => { out += chunk })
  expect(await waitForStep(child)).toEqual({ code: 0, timedOut: false })
  const leftover = Number(out.trim())
  expect(leftover).toBeGreaterThan(1)
  expect(await gone(leftover)).toBe(true)
})

test.skipIf(process.platform === 'win32')('a step that outlives its budget is stopped as a whole group and reported as timed out, not as an ordinary failure', async () => {
  const child = detachedShell('sleep 300 >/dev/null 2>&1 & echo $!; sleep 300')
  let out = ''
  child.stdout.on('data', chunk => { out += chunk })
  const started = Date.now()
  const result = await waitForStep(child, { timeoutMs: 300 })
  expect(result.timedOut).toBe(true)
  expect(result.code).not.toBe(0)
  expect(Date.now() - started).toBeLessThan(5000)
  expect(await gone(Number(out.trim()))).toBe(true)
})

test.skipIf(process.platform === 'win32')('a step inside its budget keeps its own exit code', async () => {
  expect(await waitForStep(detachedShell('exit 3'), { timeoutMs: 5000 })).toEqual({ code: 3, timedOut: false })
})
