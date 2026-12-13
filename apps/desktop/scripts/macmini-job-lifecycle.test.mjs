import { test, expect, vi, afterEach } from 'vitest'
import { spawn, execFileSync } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { basename } from 'node:path'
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
// 跑到第 30 条(pair-link)时攒了 30 个;还有一个 `simctl io recordVideo` 连任务结束、模拟器关机后都还活着。
// 那一条的测试驱动进程退出后,Maestro 空等了 13 分钟没人管,家族锁一直被占着。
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

// 2026-12-13 00:40 发起测试的那台笔记本合上了盖子,连接断了。测试机上的任务下一次往 stdout 写就是 EPIPE,
// 没人接这个 error,Node 直接崩:收尾一步没走,家族锁被一个死进程占了两小时,自有模拟器一直开着。
// 客户端没了要当成挂断处理:整组结束、收尾、放锁,再退出。
test('a client that went away is a hang-up: owned groups stop and the lock is released before exit', async () => {
  const processRef = new EventEmitter()
  processRef.stdout = new EventEmitter()
  processRef.stderr = new EventEmitter()
  const events = []
  processRef.kill = (pid, sig) => events.push([pid, sig])
  processRef.exit = value => events.push(['exit', value])
  const lifecycle = jobLifecycle({ processRef, setTimer: () => 1, clearTimer: vi.fn(), timeoutMs: 1000 })
  lifecycle.onStop(async () => events.push('cleanup'))
  lifecycle.acquired(async () => events.push('release'))
  const child = new EventEmitter(); child.pid = 42
  lifecycle.track(child)
  processRef.stdout.emit('error', Object.assign(Error('write EPIPE'), { code: 'EPIPE' }))
  // 收尾途中再写、再报错,不能把收尾打断。
  processRef.stderr.emit('error', Object.assign(Error('write EPIPE'), { code: 'EPIPE' }))
  child.emit('close')
  await lifecycle.finish()
  expect(events).toEqual([[-42, 'SIGTERM'], 'cleanup', 'release', ['exit', 129]])
})

// 测试机上执行器是真的 Node 跑的。`bun --bun vitest` 会把 PATH 里的 node 换成 Bun(Bun 写断掉的管道不报错),所以这里点名找真的那份。
const realNode = (() => {
  if (process.platform === 'win32') return null
  try {
    for (const candidate of execFileSync('/bin/sh', ['-c', 'which -a node'], { encoding: 'utf8' }).split('\n').filter(Boolean)) {
      if (basename(realpathSync(candidate)) === 'node') return candidate
    }
  } catch {}
  return null
})()

test.skipIf(!realNode)('a real job whose output pipe closes still releases the lock (it used to crash on the next line it printed)', async () => {
  const { mkdtemp, readFile, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { fileURLToPath } = await import('node:url')
  const directory = await mkdtemp(join(tmpdir(), 'cc-lifecycle-'))
  const marker = join(directory, 'released')
  const script = `
    import { jobLifecycle } from ${JSON.stringify(fileURLToPath(new URL('./macmini-job-lifecycle.mjs', import.meta.url)))}
    import { writeFileSync } from 'node:fs'
    const lifecycle = jobLifecycle()
    lifecycle.acquired(async () => { writeFileSync(${JSON.stringify(marker)}, 'released') })
    setInterval(() => console.log(JSON.stringify({ step: 'still working' })), 5)
  `
  // 读的那头(head)读完第一行就走,管道随之关闭 —— 和客户端断线后测试机上看到的一样。不靠运行时自己关管道的细节。
  const child = spawn('/bin/bash', ['-c', '"$CC_NODE" --input-type=module -e "$CC_JOB" | head -n 1; echo "code=${PIPESTATUS[0]}"'],
    { detached: true, stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, CC_NODE: realNode, CC_JOB: script } })
  spawned.push(child.pid)
  try {
    let out = ''
    child.stdout.on('data', chunk => { out += chunk })
    await new Promise(resolve => child.once('close', resolve))
    expect(out.trim().split('\n')).toEqual([JSON.stringify({ step: 'still working' }), 'code=129'])
    expect(await readFile(marker, 'utf8')).toBe('released')
  } finally { await rm(directory, { recursive: true, force: true }) }
}, 30000)
