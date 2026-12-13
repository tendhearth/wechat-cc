import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { randomUUID } from 'node:crypto'
import { expect, test } from 'vitest'
import { main } from './macmini-ui.mjs'

function fake(responses, env = {}) {
  const calls = []
  const signals = new EventEmitter()
  const log = { out: '', err: '' }
  const sink = key => ({ write(chunk) { log[key] += chunk; return true } })
  const spawnProcess = (file, args, options) => {
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      kill: () => child.emit('close', null, 'SIGTERM') })
    child.stdin.once('data', input => {
      calls.push({ file, args, detached: options.detached, request: JSON.parse(input.subarray(4, 4 + input.readUInt32BE(0))).request })
      const { out = '', err = '', code, signal, interrupt } = responses.shift()
      queueMicrotask(() => {
        child.stdout.write(out)
        child.stderr.write(err)
        if (interrupt) signals.emit(interrupt)
        else child.emit('close', code, signal)
      })
    })
    return child
  }
  let time = 0
  const run = (...args) => main(['node', 'entry', ...args], env, { spawnProcess, signals, stdout: sink('out'), stderr: sink('err'),
    now: () => time, sleep: async ms => { time += ms } })
  return { calls, run, log }
}
test('streams both channels and returns the remote exit status', async () => {
  const { run, calls, log } = fake([{ out: 'ok', err: 'oops', code: 7 }])
  expect(await run('unit')).toBe(7)
  expect(log).toEqual({ out: 'ok', err: 'oops' })
  expect(calls[0].request.job.id).toMatch(/^[a-f0-9-]{36}$/)
})
test('reattaches across signal and 255 with cumulative byte counts', async () => {
  const { run, calls, log } = fake([{ out: '好', err: 'x', code: 255 }, { err: '好', signal: 'SIGTERM' }, { out: '!', code: 7 }])
  expect(await run('app-maestro')).toBe(7)
  const { id } = calls[0].request.job
  expect(calls.slice(1).map(c => c.request)).toEqual([1, 4].map(errOffset => ({ kind: 'job', action: 'attach', id, outOffset: 3, errOffset })))
  // 断线提示只说一次，是本机写的，不算进 errOffset（上面两次重连带的还是 1 和 4）。
  const notice = `与测试机的连接断了，任务 ${id} 在那边照跑；每 5 秒重连一次\n`
  expect(log).toEqual({ out: '好!', err: 'x' + notice + '好' })
})
test('missing job after failed delivery preserves original failure', async () => {
  expect(await fake([{ code: 255 }, { code: 66 }]).run('browser')).toBe(255)
})
test('reattach has a finite budget and reports the id', async () => {
  const { run, calls, log } = fake([{ code: 255 }, { code: 255 }], { CC_UI_REATTACH_MS: '6000' })
  expect(await run('production-build')).toBe(1)
  expect(log.err).toContain('重连超时')
  expect(log.err).toContain(calls[0].request.job.id)
})
test.each([['SIGINT', 130], ['SIGTERM', 143]])('%s cancels exactly once', async (interrupt, code) => {
  const { run, calls } = fake([{ interrupt }, { code: 0 }])
  expect(await run('app-build')).toBe(code)
  expect(calls).toHaveLength(2)
  expect(calls[1].request).toEqual({ kind: 'job', action: 'cancel', id: calls[0].request.job.id })
  // 只有取消请求脱离终端的进程组，第二次 Ctrl-C 打不到它。
  expect(calls.map(c => c.detached)).toEqual([false, true])
})
test('management commands use the bootstrap on the headless default or named target', async () => {
  const id = randomUUID()
  const { run, calls } = fake([{ code: 0 }, { code: 0 }, { code: 0 }])
  await run('jobs')
  await run('attach', id)
  await run('cancel', id, 'homebot')
  expect(calls.map(c => c.request)).toEqual([{ kind: 'job', action: 'list' },
    { kind: 'job', action: 'attach', id, outOffset: 0, errOffset: 0 }, { kind: 'job', action: 'cancel', id }])
  expect(calls.map(c => c.args.at(-2))).toEqual(['xgz-mac-mini', 'xgz-mac-mini', 'homebot-mac-mini'])
})

test('only long UI commands opt into the job transport, with original bodies', () => {
  for (const command of ['status', 'doctor', 'embedded', 'embedded-desk', 'capture', 'native-smoke', 'app-status',
    'browser', 'unit', 'production-build', 'app-prepare', 'app-build', 'app-maestro', 'embedded-build', 'embedded-desk-build']) {
    const long = ['browser', 'unit', 'production-build', 'app-prepare', 'app-build', 'app-maestro', 'embedded-build', 'embedded-desk-build'].includes(command)
    const code = main(['node', 'entry', command], { CC_UI_EXPECTED_SOURCE: 'a'.repeat(40) }, (_, args, { input }) => {
      const end = 4 + input.readUInt32BE(0)
      const { request } = JSON.parse(input.subarray(4, end))
      expect(request.kind).toBe('ui')
      expect(Boolean(request.job)).toBe(long)
      expect(args.at(-1).includes('CC_UI_JOB_TRANSPORT=1')).toBe(long)
      expect(JSON.parse(input.subarray(end))).toEqual({ command, ...(command === 'app-maestro' && { flow: 'all' }) })
      return { status: 42 }
    })
    expect(code).toBe(42)
  }
})

test('explicit attach also reconnects, cancellation never carries the App flow', async () => {
  const id = randomUUID()
  const { run, calls } = fake([{ code: 255, out: 'a' }, { code: 0 }])
  expect(await run('attach', id, 'homebot')).toBe(0)
  expect(calls[1].request).toEqual({ kind: 'job', action: 'attach', id, outOffset: 1, errOffset: 0 })
  expect(calls[1].args).toContain('homebot-mac-mini')
  const app = fake([{ interrupt: 'SIGINT' }, { code: 0 }])
  expect(await app.run('app-maestro', 'all')).toBe(130)
  expect(app.calls[1].request.action).toBe('cancel')
})

test.each([['SIGINT', 130], ['SIGTERM', 143]])('%s during a manual attach only stops watching; the job is not cancelled', async (interrupt, code) => {
  const id = randomUUID()
  const { run, calls, log } = fake([{ out: 'a', interrupt }])
  expect(await run('attach', id)).toBe(code)
  expect(calls.map(c => c.request.action)).toEqual(['attach'])
  expect(log.err).toContain(`cancel ${id} xgz`)
})
