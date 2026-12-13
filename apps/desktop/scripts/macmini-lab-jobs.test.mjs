import { afterEach, expect, test } from 'vitest'
import { execFileSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { readJsonFile as json } from '../../../src/lib/read-json-file'
import { executorBundle, executorHeader } from './macmini-lab-client.mjs'

const node = process.platform !== 'win32' && execFileSync('/bin/sh', ['-c', 'which -a node'], { encoding: 'utf8' })
  .split('\n').filter(Boolean).find(path => basename(realpathSync(path)) === 'node')
const real = test.skipIf(!node)
const roots = []
const groups = new Set()
afterEach(() => {
  for (const { dir } of roots) if (existsSync(join(dir, 'state.json'))) groups.add(json(join(dir, 'state.json')).pid)
  for (const pid of groups) if (pid > 1) try { process.kill(-pid, 'SIGKILL') } catch {}
  groups.clear()
  for (const { home } of roots.splice(0)) {
    const cache = join(home, 'ci/cc-ui-lab/executors', pack.sha256)
    if (existsSync(cache)) chmodSync(cache, 0o700)
    rmSync(home, { recursive: true, force: true })
  }
})

// Only replace the UI driver. Run the real bootstrap, bundled lock, executor and lifecycle.
const driver = `
import { acquireMachineLock } from './macmini-machine-lock.mjs'
import { setTimeout as delay } from 'node:timers/promises'
export async function runRemote(input, executor, lifecycle) {
  let body = ''
  for await (const chunk of input) body += chunk
  if (process.argv[2] !== '--job') {
    await lifecycle.finish()
    console.log('direct', body.trim())
    return 3
  }
  await acquireMachineLock({ path: process.env.LOCK, lane: 'unit', sha: 'abcdef0', load: () => 0, onAcquired: lifecycle.acquired })
  console.log('开始')
  console.error('first')
  await delay(Number(process.env.WAIT))
  if (process.env.FAIL) throw Error('driver failed')
  console.log('done')
  console.error('last')
  await lifecycle.finish()
  return Number(process.env.CODE ?? 7)
}`
const pack = executorBundle(url => url.pathname.endsWith('/macmini-ui-remote.mjs') ? Buffer.from(driver) : readFileSync(url))
function fixture() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'lab-jobs-')))
  const labHome = join(home, 'ci/cc-ui-lab')
  mkdirSync(labHome, { recursive: true })
  const id = randomUUID()
  const jobs = join(labHome, 'jobs')
  const dir = join(jobs, id)
  const lock = join(home, 'ci/lock')
  roots.push({ home, dir })
  const start = (request = { kind: 'ui', job: { id } }, command = 'unit', env = {}) => {
    const script = `
      import { serve } from '${new URL('./macmini-lab-bootstrap.mjs', import.meta.url).href}'
      process.exitCode = await serve(process.stdin, { locate: () => (${JSON.stringify({ home, labHome })}) })
    `
    const child = spawn(node, ['--input-type=module', '-e', script], { detached: true,
      env: { ...process.env, CC_UI_JOB_TRANSPORT: '1', WAIT: '650', LOCK: lock, CC_UI_LOCK_WAIT_MS: '1500', ...env } })
    groups.add(child.pid)
    const result = { out: '', err: '' }
    child.stdout.on('data', chunk => { result.out += chunk })
    child.stderr.on('data', chunk => { result.err += chunk })
    child.stdin.on('error', () => {})
    child.stdin.end(Buffer.concat([executorHeader(request, pack), Buffer.from(JSON.stringify({ command }) + '\n')]))
    const done = new Promise(resolve => child.once('close', code => resolve({ ...result, code })))
    return { child, done, result }
  }
  const control = (action, offsets) => start({ kind: 'job', action, id, ...offsets }).done
  return { id, jobs, dir, lock, start, control }
}
async function until(check) {
  for (let i = 0; i < 150; i++) {
    if (check()) return
    await delay(20)
  }
  throw Error('job did not reach expected state')
}

real('short and legacy requests call runRemote directly without creating jobs', async () => {
  const { start, jobs } = fixture()
  for (const command of ['status', 'doctor', 'embedded', 'unit']) {
    const request = command === 'unit' ? { kind: 'ui' } : undefined
    expect(await start(request, command).done).toEqual({ out: 'direct ' + JSON.stringify({ command }) + '\n', err: '', code: 3 })
    expect(existsSync(jobs)).toBe(false)
  }
})
real('invalid, duplicate and symlink job paths are refused, absent attach returns 66', async () => {
  const { start, control, jobs, dir } = fixture()
  expect((await start({ kind: 'ui', job: { id: '../bad' } }).done).err).toMatch(/Invalid job/)
  expect((await control('attach')).code).toBe(66)
  mkdirSync(dir, { recursive: true })
  expect((await start().done).err).toContain('EEXIST')
  rmSync(dir, { recursive: true })
  symlinkSync(tmpdir(), dir)
  expect((await control('cancel')).err).toMatch(/Unsafe/)
  expect(readdirSync(jobs)).toHaveLength(1)
})
real('detached job pins the bundle, preserves body and drains both logs before returning 7', async () => {
  const { start, dir, jobs, lock, control } = fixture()
  const old = join(jobs, randomUUID())
  mkdirSync(old, { recursive: true })
  writeFileSync(join(old, 'result.json'), JSON.stringify({ code: 0, finishedAt: new Date(0) }))
  const job = start()
  await until(() => job.result.out.includes('开始'))
  const { pid, executorDir } = json(join(dir, 'state.json'))
  const pins = () => readdirSync(join(executorDir, '..')).filter(name => name.startsWith(pack.sha256 + '.' + pid + '.'))
  expect(pins()).toHaveLength(1)
  expect(readFileSync(join(lock, 'info'), 'utf8')).toContain('pid=' + pid)
  expect(readFileSync(join(dir, 'body'), 'utf8')).toBe('{"command":"unit"}\n')
  expect(existsSync(old)).toBe(false)
  expect((await control('list')).out).toContain('running')
  expect(await job.done).toEqual({ out: '开始\ndone\n', err: 'first\nlast\n', code: 7 })
  expect(pins()).toHaveLength(0)
  expect(json(join(dir, 'result.json')).code).toBe(7)
})
real('killing the follower leaves the job alive and attach resumes at independent byte offsets', async () => {
  const { start, control, dir } = fixture()
  const job = start()
  await until(() => job.result.err.includes('first') && job.result.out.includes('开始'))
  job.child.kill('SIGKILL')
  await job.done
  expect(await control('attach', { outOffset: Buffer.byteLength(job.result.out), errOffset: 3 }))
    .toEqual({ out: 'done\n', err: 'st\nlast\n', code: 7 })
  expect(json(join(dir, 'result.json')).code).toBe(7)
})
real('cancel reaches a live lock holder, releases its lock and is idempotent', async () => {
  const { start, control, lock, dir } = fixture()
  const job = start(undefined, 'unit', { WAIT: '15000' })
  await until(() => job.result.out.includes('开始'))
  expect(await control('cancel')).toMatchObject({ code: 0 })
  expect(json(join(dir, 'result.json')).code).toBe(143)
  expect(existsSync(lock)).toBe(false)
  expect((await job.done).code).toBe(143)
  expect((await control('cancel')).code).toBe(0)
})
real('SIGKILL leaves no result and attach reports the lost job', async () => {
  const { start, control, dir } = fixture()
  const job = start(undefined, 'unit', { WAIT: '15000' })
  await until(() => job.result.out.includes('开始'))
  process.kill(-json(join(dir, 'state.json')).pid, 'SIGKILL')
  expect((await job.done).code).toBe(1)
  expect(await control('attach')).toMatchObject({ code: 1, err: expect.stringContaining('没留下结果') })
})
real('uncaught driver failures leave a nonzero result', async () => {
  const { start, dir } = fixture()
  expect((await start(undefined, 'unit', { FAIL: '1', WAIT: '1' }).done).code).toBe(1)
  expect(json(join(dir, 'result.json')).code).toBe(1)
})

real('the lifecycle timeout persists 124 and releases the family lock', async () => {
  const { start, dir, lock } = fixture()
  const job = start(undefined, 'unit', { WAIT: '15000', CC_UI_JOB_TIMEOUT_MS: '1000' })
  expect((await job.done).code).toBe(124)
  expect(json(join(dir, 'result.json')).code).toBe(124)
  expect(existsSync(lock)).toBe(false)
})
real('SIGHUP only disconnects the follower, a later attach replays the completed job', async () => {
  const { start, control, dir } = fixture()
  const job = start()
  await until(() => job.result.out.includes('开始'))
  job.child.kill('SIGHUP')
  await job.done
  await until(() => existsSync(join(dir, 'result.json')))
  expect(await control('attach')).toEqual({ out: '开始\ndone\n', err: 'first\nlast\n', code: 7 })
  expect((await control('list')).out).toContain('"code":7')
})
real('a job that itself exits 255 is reported as 1, so the client does not mistake it for a dropped connection', async () => {
  const { start, control, dir } = fixture()
  const first = await start(undefined, 'unit', { CODE: '255', WAIT: '1' }).done
  expect(first.code).toBe(1)
  expect(first.out).toBe('开始\ndone\n')
  expect(first.err).toContain('255')
  expect(json(join(dir, 'result.json')).code).toBe(255)
  expect((await control('attach')).code).toBe(1)
  expect((await control('list')).out).toContain('"code":255')
})
