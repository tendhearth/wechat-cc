import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { closeSync, createReadStream, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync,
  readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { jobLifecycle } from './macmini-job-lifecycle.mjs'
import { validJobId } from './macmini-ui-protocol.mjs'

function jobsRoot(executorDir) {
  const root = join(dirname(dirname(realpathSync(executorDir))), 'jobs')
  mkdirSync(root, { recursive: true, mode: 0o700 })
  if (realpathSync(root) !== root) throw Error('Unsafe jobs root')
  return root
}

function jobPath(root, id) {
  if (!validJobId(id)) throw Error('Invalid job id')
  const dir = join(root, id)
  if (existsSync(dir) && realpathSync(dir) !== dir) throw Error('Unsafe job path')
  return dir
}

function publish(dir, name, data) {
  const path = join(dir, name)
  writeFileSync(path + '.tmp', JSON.stringify(data), { flag: 'wx', mode: 0o600 })
  renameSync(path + '.tmp', path)
}

// This bundle runs without the repository's TypeScript helpers. TextDecoder strips a UTF-8 BOM.
function readJsonFile(path) {
  return JSON.parse(new TextDecoder().decode(readFileSync(path)))
}

function receipt(dir, name) {
  try { return readJsonFile(join(dir, name)) }
  catch (error) { if (error.code !== 'ENOENT') throw error }
}

function alive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false
  try { process.kill(pid, 0); return true } catch (error) { return error.code !== 'ESRCH' }
}

function scan(root, prune) {
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !validJobId(entry.name)) continue
    const dir = jobPath(root, entry.name)
    const result = receipt(dir, 'result.json')
    if (prune) {
      if (result && Date.parse(result.finishedAt) < Date.now() - 7 * 86400000) rmSync(dir, { recursive: true, force: true })
      continue
    }
    const state = receipt(dir, 'state.json')
    const status = result ? 'finished' : !state ? 'starting' : alive(state.pid) ? 'running' : 'lost'
    console.log(JSON.stringify({ id: entry.name, command: state?.command, startedAt: state?.startedAt, status, code: result?.code }))
  }
}

// The bootstrap's pin belongs to the SSH follower. Publish our own before announcing readiness.
export async function runChild(executorDir, dir, timeoutMs, runRemote) {
  if (jobPath(jobsRoot(executorDir), basename(dir)) !== dir) throw Error('Unsafe job path')
  const pin = join(dirname(executorDir), `${basename(executorDir)}.${process.pid}.${randomUUID()}.pin`)
  process.once('exit', code => {
    try { publish(dir, 'result.json', { code, finishedAt: new Date() }) }
    finally { rmSync(pin, { force: true }) }
  })
  writeFileSync(pin, '', { flag: 'wx', mode: 0o600 })
  const lifecycle = jobLifecycle({ timeoutMs })
  const body = join(dir, 'body')
  const { command } = readJsonFile(body)
  publish(dir, 'state.json', { pid: process.pid, command, startedAt: new Date(), executorDir, pin })
  process.exitCode = (await runRemote(createReadStream(body), executorDir, lifecycle)) ?? 0
}

export async function startJob(executorDir, id, body, deadline) {
  if (!validJobId(id)) throw Error('Invalid job id')
  const root = jobsRoot(executorDir)
  const dir = jobPath(root, id)
  mkdirSync(dir, { mode: 0o700 })
  const fds = []
  let child
  try {
    scan(root, true)
    writeFileSync(join(dir, 'body'), body, { flag: 'wx', mode: 0o600 })
    for (const file of ['out.log', 'err.log']) fds.push(openSync(join(dir, file), 'wx', 0o600))
    const timeoutMs = Math.ceil(deadline - performance.now())
    if (timeoutMs <= 0) throw Error('UI lab job timed out')
    child = spawn(process.execPath, [join(executorDir, 'macmini-lab-executor.mjs'), '--job', dir, String(timeoutMs)],
      { detached: true, stdio: ['ignore', ...fds] })
    await new Promise((resolve, reject) => { child.once('error', reject); child.once('spawn', resolve) })
    child.unref()
  } catch (error) {
    rmSync(dir, { recursive: true, force: true })
    throw error
  } finally { for (const fd of fds) closeSync(fd) }
  return follow(dir, 0, 0, child.pid)
}

// 255 是 SSH 自己报「连接没了」的码，客户端见到它就重连。任务真以 255 退出时不能原样交回去，
// 否则客户端会把一个已经结束的任务当成断线，一直重连到预算耗尽。
function followedCode(code) {
  if (Number.isInteger(code) && code !== 255) return code
  console.error(`任务的退出码是 ${code}，按 1 报告（255 留给连接中断）`)
  return 1
}

function lost() {
  console.error('任务没留下结果就不见了')
  return 1
}

async function follow(dir, outOffset = 0, errOffset = 0, pid) {
  const streams = [[process.stdout, 'out.log', outOffset], [process.stderr, 'err.log', errOffset]]
  const disconnect = () => process.exit(255)
  process.once('SIGHUP', disconnect)
  const files = []
  try {
    for (const [stream, name, offset] of streams) {
      if (!Number.isSafeInteger(offset) || offset < 0) throw Error('Invalid job offset')
      stream.on('error', disconnect)
      files.push({ stream, offset, fd: openSync(join(dir, name), 'r') })
    }
    const startup = Date.now()
    let state
    for (;;) {
      state ??= receipt(dir, 'state.json')
      const owner = state?.pid ?? pid
      const dead = owner ? !alive(owner) : Date.now() - startup > 60000
      // Snapshot the result BEFORE reading: if it exists, both files are now final.
      const result = receipt(dir, 'result.json')
      if (state || result) {
        for (const file of files) {
          const end = fstatSync(file.fd).size
          while (file.offset < end) {
            const bytes = Buffer.allocUnsafe(Math.min(65536, end - file.offset))
            const count = readSync(file.fd, bytes, 0, bytes.length, file.offset)
            if (!count) break
            file.offset += count
            if (!file.stream.write(bytes.subarray(0, count))) await new Promise(resolve => file.stream.once('drain', resolve))
          }
        }
      }
      if (result) return followedCode(result.code)
      if (dead) return lost()
      await delay(250)
    }
  } finally {
    process.removeListener('SIGHUP', disconnect)
    for (const { fd } of files) closeSync(fd)
  }
}

export async function manageJob(executorDir, { action, id, outOffset, errOffset }) {
  const root = jobsRoot(executorDir)
  if (action === 'list') { scan(root, false); return 0 }
  const dir = jobPath(root, id)
  if (!existsSync(dir)) { console.error('没有这个任务'); return 66 }
  if (action === 'attach') return follow(dir, outOffset, errOffset)
  if (action !== 'cancel') throw Error('Invalid job action')
  const deadline = Date.now() + 60000
  let sent = false
  while (!receipt(dir, 'result.json')) {
    const state = receipt(dir, 'state.json')
    if (state && !sent) {
      if (!alive(state.pid) || !existsSync(state.pin)) return receipt(dir, 'result.json') ? 0 : lost()
      try { process.kill(-state.pid, 'SIGTERM') }
      catch (error) { if (error.code !== 'ESRCH') throw error }
      sent = true
    }
    if (Date.now() >= deadline) throw Error('等待任务取消超时')
    await delay(250)
  }
  return 0
}
