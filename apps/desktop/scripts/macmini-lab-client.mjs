import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { BOOTSTRAP_MISSING_EXIT, browserHarness, sshInvocation, validJobId } from './macmini-ui-protocol.mjs'
import { BOOTSTRAP_VERSION } from './macmini-lab-bootstrap.mjs'

const repository = new URL('../../../', import.meta.url)
const local = name => readFileSync(new URL(name, import.meta.url))
const digest = bytes => createHash('sha256').update(bytes).digest('hex')

export function executorBundle(read = readFileSync) {
  const modules = ['app-snapshot', 'browser-snapshot', 'embedded-island', 'embedded-ui', 'embedded-web-pick', 'job-lifecycle',
    'lab-executor', 'lab-jobs', 'machine-lock', 'lab-health', 'snapshot-retention', 'source-manifest',
    'ui-app', 'ui-protocol', 'ui-remote'].map(name => `macmini-${name}.mjs`)
  const paths = new Map([...modules.map(name => [name, 'apps/desktop/scripts/' + name]), ...browserHarness])
  const bundle = JSON.stringify([...paths.keys()].sort().map(name => [name,
    read(new URL(paths.get(name), repository)).toString('base64')]))
  return { bundle, sha256: digest(bundle) }
}

export function executorHeader(request, pack = executorBundle()) {
  const header = Buffer.from(JSON.stringify({ version: BOOTSTRAP_VERSION, ...pack, request }))
  const size = Buffer.alloc(4)
  size.writeUInt32BE(header.length)
  return Buffer.concat([size, header])
}

export function executorInvocation(command, target, flow, env, snapshot) {
  const transport = sshInvocation(command, target, env.CC_UI_SSH_CONFIG, flow, env, 'run')
  return { ...transport, header: executorHeader(snapshot ?? { kind: 'ui' }) }
}

export function sshEnvironment(source) {
  const env = {}
  for (const key of ['HOME', 'USER', 'LOGNAME', 'PATH', 'TMPDIR', 'SHELL', 'LANG', 'LC_ALL', 'SSH_AUTH_SOCK']) {
    if (source[key]) env[key] = source[key]
  }
  return env
}

const finished = (child, name) => new Promise((resolve, reject) => {
  child.once('error', reject)
  child.once('close', (code, signal) => code === 0
    ? resolve()
    : reject(Object.assign(Error(`${name} exited ${code ?? signal}`), { exitCode: code })))
})

export async function sendSnapshot({ transport, payload, archiveArgs, env, spawnProcess = spawn }) {
  const remote = spawnProcess(transport.file, transport.args, {
    env: sshEnvironment(env), stdio: ['pipe', 'inherit', 'inherit'],
  })
  const remoteDone = finished(remote, 'Snapshot SSH')
  const archive = archiveArgs && spawnProcess('/usr/bin/git', archiveArgs, { stdio: ['ignore', 'pipe', 'inherit'] })
  const archiveDone = archive && finished(archive, 'Git archive')
  archiveDone?.catch(() => {}) // The pipeline may close before it starts reading the archive.
  const input = Readable.from((async function* () {
    yield transport.header
    if (archive) { yield* archive.stdout; await archiveDone }
    else yield payload
  })())
  const sent = pipeline(input, remote.stdin).catch(async error => {
    // SSH can close stdin before reporting why it rejected the request.
    if (['EPIPE', 'ERR_STREAM_PREMATURE_CLOSE'].includes(error.code)) await remoteDone
    throw error
  })
  try { await Promise.all([remoteDone, sent]) }
  catch (error) {
    archive?.kill()
    remote.kill()
    if (error.exitCode === BOOTSTRAP_MISSING_EXIT) return BOOTSTRAP_MISSING_EXIT
    throw error
  }
}

export function installInvocation(target, env) {
  const transport = sshInvocation('status', target, env.CC_UI_SSH_CONFIG, undefined, env, 'install')
  const bootstrap = local('macmini-lab-bootstrap.mjs')
  const lock = local('macmini-machine-lock.mjs')
  const installer = local('macmini-lab-install.mjs').toString('base64')
  const command = `--input-type=module -e 'await (await import("data:text/javascript;base64,${installer}")).installFromStdin()'`
  transport.args[transport.args.length - 1] = transport.args.at(-1).replace(/\/[^ ]+bootstrap\.mjs$/, command)
  const sha256 = digest(bootstrap)
  return { ...transport, version: BOOTSTRAP_VERSION, sha256,
    input: JSON.stringify({ bootstrap: bootstrap.toString('base64'), sha256, lock: lock.toString('base64') }) }
}

// Management uses the same headless transport as status, without adding UI lanes.
export function jobInvocation(request, target, env, pack) {
  if (request.kind === 'job' && request.action !== 'list' && !validJobId(request.id)) throw Error('Invalid job id')
  const ui = request.kind === 'ui'
  const transport = sshInvocation(ui ? request.command : 'status', target, env.CC_UI_SSH_CONFIG, request.flow, env, 'job')
  const header = executorHeader(ui ? { kind: 'ui', job: request.job } : request, pack)
  return { ...transport, header, input: ui ? transport.input : '' }
}

export async function watchJob(initial, target, env, { spawnProcess = spawn, signals = process,
  stdout = process.stdout, stderr = process.stderr, sleep = delay, now = Date.now } = {}) {
  const id = initial.job?.id ?? initial.id
  const watching = initial.kind === 'ui' || initial.action === 'attach'
  const limit = Number(env.CC_UI_REATTACH_MS ?? env.CC_UI_JOB_TIMEOUT_MS ?? 14400000)
  if (watching && (!Number.isSafeInteger(limit) || limit <= 0)) throw Error('Invalid CC_UI_REATTACH_MS')
  const offsets = { outOffset: 0, errOffset: 0 }
  const pack = executorBundle()
  const control = action => ({ kind: 'job', action, id, ...(action === 'attach' && offsets) })
  const controller = new AbortController()
  const { signal } = controller
  let current
  let interrupted
  const interrupt = code => {
    if (interrupted) return
    interrupted = code
    controller.abort()
    current?.kill()
  }
  const onInt = () => interrupt(130)
  const onTerm = () => interrupt(143)
  // OpenSSH diagnostics are local bytes. Counting them would skip remote stderr on resume.
  const temp = mkdtempSync(join(tmpdir(), 'cc-lab-ssh-'))
  const diagnostics = join(temp, 'ssh.log')
  async function send(request, deadline) {
    const transport = jobInvocation(request, target, env, pack)
    // 取消请求自己一个进程组：人连按两次 Ctrl-C 时，终端的第二个 SIGINT 不会把正在送出去的取消打掉。
    const child = spawnProcess(transport.file, ['-E', diagnostics, ...transport.args],
      { env: sshEnvironment(env), stdio: ['pipe', 'pipe', 'pipe'], detached: request.action === 'cancel' })
    current = child
    let timer
    if (deadline) timer = setTimeout(() => child.kill(), Math.min(2147483647, Math.max(1, deadline - now())))
    try {
      return await new Promise((resolve, reject) => {
        child.once('error', reject)
        child.once('close', (code, killed) => resolve(killed ? 255 : code ?? 1))
        // SSH may stop reading before it reports 255 or a missing bootstrap.
        child.stdin.on('error', error => {
          if (!['EPIPE', 'ECONNRESET', 'ERR_STREAM_DESTROYED'].includes(error.code)) reject(error)
        })
        for (const [source, sink, key] of [[child.stdout, stdout, 'outOffset'], [child.stderr, stderr, 'errOffset']]) {
          source.on('data', bytes => {
            offsets[key] += Buffer.byteLength(bytes)
            if (sink.write(bytes) === false) {
              source.pause()
              sink.once('drain', () => source.resume())
            }
          })
        }
        child.stdin.end(Buffer.concat([transport.header, Buffer.from(transport.input)]))
      })
    } finally {
      current = undefined
      clearTimeout(timer)
      try {
        const log = readFileSync(diagnostics)
        if (log.length) stderr.write(log)
        rmSync(diagnostics)
      } catch (error) { if (error.code !== 'ENOENT') throw error }
    }
  }
  if (watching) {
    signals.on('SIGINT', onInt)
    signals.on('SIGTERM', onTerm)
  }
  try {
    let code = await send(initial)
    let firstAttach = initial.kind === 'ui'
    const deadline = now() + limit
    let announced = false
    while (!interrupted && watching && code === 255) {
      // 这行是本机写的，不算进远端 stderr 的字节数。
      if (!announced) stderr.write(`与测试机的连接断了，任务 ${id} 在那边照跑；每 5 秒重连一次\n`)
      announced = true
      const remaining = deadline - now()
      if (remaining > 0) await sleep(Math.min(5000, remaining), undefined, { signal }).catch(error => {
        if (!signal.aborted) throw error
      })
      if (interrupted) break
      if (now() >= deadline) {
        stderr.write(`任务 ${id} 重连超时，可用 attach ${id} ${target} 继续查看\n`)
        return 1
      }
      code = await send(control('attach'), deadline)
      if (firstAttach && code === 66 && !interrupted) return 255
      firstAttach = false
    }
    if (interrupted) {
      // 手动 attach 只是回来看一眼：Ctrl-C 是「不看了」，不是「停掉它」。要停用 cancel。
      if (initial.kind !== 'ui') {
        stderr.write(`已停止查看，任务 ${id} 仍在运行；要停它用 cancel ${id} ${target}\n`)
        return interrupted
      }
      const status = await send(control('cancel')).catch(error => { stderr.write(error.message + '\n'); return 1 })
      if (status !== 0) stderr.write(`未确认任务已停止，请检查 jobs ${target}，任务 ${id}\n`)
      return interrupted
    }
    return code
  } finally {
    signals.removeListener('SIGINT', onInt)
    signals.removeListener('SIGTERM', onTerm)
    rmSync(temp, { recursive: true, force: true })
  }
}
