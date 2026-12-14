import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, constants, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { release, tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { setImmediate } from 'node:timers/promises'
import type { GoalCheckProposal } from '@wechat-cc/protocol'
import { readBounded } from '../../adapters/workbench/anchored-fs'
import { credentialKind } from '../../domain/cli-transcript'
import { openAnchored, O_NONBLOCK, sameFile, verifyChain, verifyFromFilesystemRoot, verifyOpened } from '../../lib/runtime/anchored-path'
import { parseGoalCheck } from './check-command'
import { GoalBlocked, goalPathPart, goalPrivateName } from './workspace'

const sandbox = '/usr/bin/sandbox-exec'
const maxBytes = 128 * 1024 * 1024
const maxOutput = 32 * 1024
const digest = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex')
const unsafe = '检查输入含有不支持的文件、链接或改动。请核对工作区。'
const unavailable = '这台机器还不能运行指定检查。请核对现有证据。'
const problem = (line: string) => new GoalBlocked('decision', line)
const ruleDenied = () => problem('规则拦下了检查输入。请核对项目范围和放行规则。')
const checkTimeout = '检查超时，进程已退出。'

function boundBytes(root: string, parts: string[], limit: number, device: bigint) {
  const fd = openAnchored(root, parts, constants.O_RDONLY | O_NONBLOCK, 0, unsafe)
  try {
    const before = verifyOpened(fd, root, parts, unsafe)
    if (!before.isFile() || before.nlink !== 1n || before.dev !== device || before.size > BigInt(limit)) throw problem(unsafe)
    const {bytes} = readBounded(fd, Number(before.size), unsafe, unsafe)
    const after = verifyOpened(fd, root, parts, unsafe)
    if (BigInt(bytes.length) !== before.size || after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs) throw problem(unsafe)
    return {bytes, mode: Number(before.mode & 0o777n)}
  } finally { closeSync(fd) }
}

/** Copy first, then execute exactly the bytes whose manifest the owner approved. */
async function manifest(root: string, live: () => boolean, options: {dest?: string; includePrivate?: boolean; allowPath?(path: string): boolean} = {}) {
  const {dest, includePrivate, allowPath} = options
  const anchor = verifyFromFilesystemRoot(root, unsafe).stat
  const entries = new Map<string, string>()
  let total = 0
  let visited = 0
  async function walk(parts: string[]) {
    if (!live()) throw problem('检查已停止或到时。')
    const {path, stat} = verifyChain(root, parts, unsafe, {leafDirectory: true})
    if (stat.dev !== anchor.dev || parts.length > 48) throw problem(unsafe)
    for (const name of readdirSync(path).sort()) {
      if (++visited > 20_000) throw problem(unsafe)
      if (visited % 64 === 0) {
        await setImmediate()
        if (!live()) throw problem('检查已停止或到时。')
      }
      if (!includePrivate && goalPrivateName.test(name)) continue
      const child = [...parts, name]
      const {path: full, stat: entry} = verifyChain(root, child, unsafe)
      if (allowPath && !allowPath(full)) throw ruleDenied()
      if (entry.dev !== anchor.dev) throw problem(unsafe)
      const rel = child.join('/')
      if (entry.isDirectory()) {
        entries.set(rel + '/', '')
        if (dest) mkdirSync(join(dest, ...child), {mode: 0o700})
        await walk(child)
      } else {
        const {bytes, mode} = boundBytes(root, child, Math.min(16 * 1024 * 1024, maxBytes - total), anchor.dev)
        total += bytes.length
        const hash = digest(bytes)
        entries.set(rel, hash + ':' + mode)
        if (dest) writeFileSync(join(dest, ...child), bytes, {flag: 'wx', mode: 0o400})
      }
    }
    if (!sameFile(stat, verifyChain(root, parts, unsafe, {leafDirectory: true}).stat)) throw problem(unsafe)
  }
  await walk([])
  if (!sameFile(anchor, verifyFromFilesystemRoot(root, unsafe).stat)) throw problem(unsafe)
  return {entries, stamp: digest(JSON.stringify([...entries]))}
}

/** Only the named executable can run. Denying fork also rules out re-parenting and detached descendants. */
export function goalCheckProfile(binary: string, input: string, scratch: string) {
  // Avoid interpolating any SBPL escapes that don't round-trip as path literals.
  const literal = (path: string) => {
    if (/[\\"\x00-\x1f\x7f]/.test(path)) throw problem(unsafe)
    return JSON.stringify(path)
  }
  const libraries = '(subpath "/usr/lib") (subpath "/System/Library") (subpath "/System/Volumes/Preboot/Cryptexes/OS/System/Library")'
  return [
    '(version 1)', '(deny default)', '(deny network*)', '(deny process-fork)', '(deny file-link)',
    '(allow sysctl-read (sysctl-name "kern.osproductversion" "kern.iossupportversion" "kern.osvariant_status" "kern.osrelease" "hw.ephemeral_storage" "hw.pagesize" "hw.pagesize_compat" "hw.ncpu" "hw.activecpu" "hw.logicalcpu" "hw.memsize"))',
    `(allow process-exec (literal ${literal(binary)}))`,
    `(allow file-map-executable ${libraries} (literal ${literal(binary)}))`,
    `(allow file-read* ${libraries} (literal ${literal(binary)} "/" "/private" "/var") (subpath "/usr/share/icu") (subpath ${literal(input)}) (subpath ${literal(scratch)}))`,
    `(allow file-write* (subpath ${literal(scratch)}))`,
  ].join('\n')
}

function execute(binary: string, argv: string[], input: string, scratch: string, signal: AbortSignal, expires: number, live: () => boolean) {
  return new Promise<{code: number | null; summary: string; timedOut: boolean}>((resolve, reject) => {
    const child = spawn(sandbox, ['-p', goalCheckProfile(binary, input, scratch), binary, ...argv], {
      cwd: input, detached: true, windowsHide:true, stdio: ['ignore', 'pipe', 'pipe'],
      env: { HOME: scratch, TMPDIR: scratch, PATH: '', LANG: 'C', BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0' },
    })
    const chunks: Buffer[] = []
    let size = 0
    let overflow = false
    const collect = (chunk: Buffer) => {
      size += chunk.length
      if (size <= maxOutput) chunks.push(chunk)
      else overflow = true
    }
    child.stdout.on('data', collect)
    child.stderr.on('data', collect)
    let timedOut = false
    const kill = () => {
      timedOut ||= performance.now() >= expires
      if (!child.pid || child.exitCode !== null || child.signalCode !== null) return
      try { process.kill(-child.pid, 'SIGKILL') }
      catch { child.kill('SIGKILL') }
    }
    const timer = setTimeout(() => { timedOut = true; kill() }, Math.max(0, expires - performance.now()))
    // Re-arm only while this child is admitted; revocation stops the probe.
    const probeGate = () => {
      if (!live()) { kill(); return }
      gate = setTimeout(probeGate, 250)
    }
    let gate = setTimeout(probeGate, 250)
    let startFailed = false
    signal.addEventListener('abort', kill, {once:true})
    if (signal.aborted) kill()
    child.once('error', () => { startFailed = true })
    child.once('close', (code, exitSignal) => {
      clearTimeout(timer)
      clearTimeout(gate)
      signal.removeEventListener('abort', kill)
      if (startFailed) { reject(problem(unavailable)); return }
      const output = overflow ? '' : Buffer.concat(chunks).toString('utf8').replace(/\x1b\[[0-9;]*m/g, '')
      const kind = credentialKind(output)
      const summary = timedOut ? checkTimeout : signal.aborted ? '检查已取消，进程已退出。'
        : overflow ? '检查输出超过上限，已省略。' : kind ? `检查输出含有${kind}，已省略。`
          : exitSignal ? '检查进程异常退出。' : output
      resolve({code, summary, timedOut})
    })
  })
}

export async function runGoalCheck(o: {
  command: string; approved?: string; bun: string; root: string; scope?: string[]; binding: string
  allowPath?(path: string): boolean; live(): boolean; signal: AbortSignal; expires: number; verifyWorktree(): Promise<void>
}) {
  const command = parseGoalCheck(o.command)
  if (process.platform !== 'darwin' || !command || !isAbsolute(o.bun)) throw problem(unavailable)
  const live = () => !o.signal.aborted && performance.now() < o.expires && o.live()
  const parts = o.scope ?? []
  if (!parts.every(goalPathPart)) throw problem(unsafe)
  const area = realpathSync.native(mkdtempSync(join(tmpdir(), 'cc-goal-check-')))
  try {
    const {path: root} = verifyChain(o.root, parts, unsafe, {leafDirectory:true})
    if (realpathSync.native(root) !== root) throw problem(unsafe)
    const allowPath = o.allowPath
    if (allowPath && (!allowPath(o.root) || parts.some((_, index) => !allowPath(join(o.root, ...parts.slice(0,index+1)))))) throw ruleDenied()
    const input = join(area, 'input')
    const scratch = join(area, 'tmp')
    const binary = join(area, 'bun')
    mkdirSync(input, {mode:0o700})
    mkdirSync(scratch, {mode:0o700})
    const source = realpathSync.native(o.bun)
    const dir = dirname(source)
    const runtime = boundBytes(dir, [basename(source)], maxBytes, verifyFromFilesystemRoot(dir, unsafe).stat.dev)
    const runtimeHash = digest(runtime.bytes)
    const frozen = await manifest(root, live, {dest:input,allowPath})
    const files = command.paths.map(path => {
      const entry = frozen.entries.get(path)
      const collection = [...frozen.entries].filter(([key]) => key.startsWith(path + '/'))
      if (!entry && (!command.test || !collection.length)) throw problem('检查引用的文件或目录读不到。')
      return {path, sha256: entry?.split(':')[0] ?? digest(JSON.stringify(collection))}
    })
    const proposal: GoalCheckProposal = {
      command: o.command, files, inputSha256: frozen.stamp, runtimeSha256: runtimeHash,
      fingerprint: digest(JSON.stringify(['seatbelt-v1', release(), o.binding, o.command, command.argv, source, runtimeHash, frozen.stamp])),
    }
    if ((await manifest(root, live, {allowPath})).stamp !== frozen.stamp) throw problem(unsafe)
    await o.verifyWorktree()
    if (!live()) throw problem('检查已停止或到时。')
    if (proposal.fingerprint !== o.approved) return {proposal}
    const copied = await manifest(input, live, {includePrivate:true})
    writeFileSync(binary, runtime.bytes, {flag: 'wx', mode: 0o500})
    if (!live()) throw problem('检查已停止或到时。')
    const result = await execute(binary, command.argv, input, scratch, o.signal, o.expires, live)
    if (result.timedOut) return {proposal, result}
    if (!live()) throw new GoalBlocked('stopped','检查已停止，进程已退出。')
    // Confirm the input and original worktree within the remaining round budget.
    if ((await manifest(input, live, {includePrivate:true})).stamp !== copied.stamp || (await manifest(root, live, {allowPath})).stamp !== frozen.stamp) throw problem(unsafe)
    await o.verifyWorktree()
    if (!live()) throw new GoalBlocked('stopped','检查已停止，进程已退出。')
    return {proposal, result}
  } catch (error) {
    if (error instanceof GoalBlocked) throw error
    throw problem(unsafe)
  } finally {
    rmSync(area, {recursive:true, force:true})
  }
}
