/**
 * 屏幕录制权限的查 / 要,一律在**子进程**里做(设计稿 2026-12-07 §0):
 *
 *   - daemon 的主线程绝不碰会弹框的接口(2026-12-07 主脑卡在权限框上整台停摆);
 *   - 子进程是 daemon 自己的可执行文件(打包版:`…/Tendhearth CC.app/Contents/MacOS/tendhearth-cc-cli`;
 *     源码版:`bun cli.ts`),继承 daemon 的责任进程 —— 框上、系统设置的列表里写的都是 Tendhearth CC;
 *   - 授权一般只对新进程生效,所以「现在有没有」也要新起一个进程查。
 *
 * 跑的是隐藏子命令 `permissions _probe-screen`(只查不问)/ `_request-screen`(会弹框),它们往标准输出打一行
 * `{"screen":"granted"|"not_granted"|"unsupported"|"unknown"}`。全程异步 spawn、限时,超时杀掉记 unknown。
 */
import { spawn as nodeSpawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isCompiledBundle } from '../../lib/runtime-info'
import { SCREEN_CAPTURE_STATES, type ScreenCaptureState } from '../../lib/screen-access'
import { resolveSelfCli, type SelfCliResolution } from '../self-change-spawn'

export type ScreenChildKind = 'probe' | 'request'
export type ScreenChildRunner = (kind: ScreenChildKind) => Promise<ScreenCaptureState>

const SUBCOMMAND: Record<ScreenChildKind, string> = { probe: '_probe-screen', request: '_request-screen' }
export const SCREEN_CHILD_TIMEOUT_MS = 20_000

export type ScreenChildSpawn = typeof nodeSpawn
export const defaultScreenChildSpawn: ScreenChildSpawn = nodeSpawn

/** 子进程最后一行 JSON 里的 screen;认不出来 ⇒ unknown。 */
export function parseScreenChildOutput(stdout: string): ScreenCaptureState {
  const lines = stdout.split('\n').map(l => l.trim()).filter(Boolean)
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const v = (JSON.parse(lines[i]!) as { screen?: unknown }).screen
      if (typeof v === 'string' && (SCREEN_CAPTURE_STATES as readonly string[]).includes(v)) return v as ScreenCaptureState
    } catch { /* 不是 JSON 的行(日志之类)跳过 */ }
  }
  return 'unknown'
}

/** daemon 自己的命令行:打包版是 sidecar 本身,源码版是正在跑 daemon 的 bun + 仓库里的 cli.ts。 */
export function selfCliForDaemon(): SelfCliResolution {
  const compiled = isCompiledBundle()
  return resolveSelfCli({
    compiled,
    execPath: process.execPath,
    repoRoot: join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..'),
    bunPath: compiled ? null : process.execPath,
    exists: existsSync,
  })
}

export function makeScreenChildRunner(deps: {
  resolve?: () => SelfCliResolution
  spawn?: ScreenChildSpawn
  timeoutMs?: number
  env?: NodeJS.ProcessEnv
  log?: (tag: string, line: string) => void
} = {}): ScreenChildRunner {
  const spawn = deps.spawn ?? defaultScreenChildSpawn
  const resolve = deps.resolve ?? selfCliForDaemon
  const timeoutMs = deps.timeoutMs ?? SCREEN_CHILD_TIMEOUT_MS
  return (kind) => new Promise<ScreenCaptureState>((done) => {
    const cli = resolve()
    if ('error' in cli) { deps.log?.('PERMS', `screen ${kind}: ${cli.error}`); done('unknown'); return }
    let out = ''
    let settled = false
    const finish = (s: ScreenCaptureState) => { if (!settled) { settled = true; clearTimeout(timer); done(s) } }
    let child: ReturnType<ScreenChildSpawn>
    try {
      child = spawn(cli.cmd, [...cli.args, 'permissions', SUBCOMMAND[kind]], {
        stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, env: deps.env ?? process.env,
      })
    } catch (err) {
      deps.log?.('PERMS', `screen ${kind}: spawn failed: ${err instanceof Error ? err.message : String(err)}`)
      done('unknown'); return
    }
    const timer = setTimeout(() => {
      deps.log?.('PERMS', `screen ${kind}: no answer in ${timeoutMs}ms, killed`)
      try { child.kill('SIGKILL') } catch { /* 已经走了 */ }
      finish('unknown')
    }, timeoutMs)
    ;(timer as { unref?: () => void }).unref?.()
    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (d: string) => { if (out.length < 64_000) out += d })
    child.on('error', (err) => { deps.log?.('PERMS', `screen ${kind}: ${err.message}`); finish('unknown') })
    child.on('close', () => finish(parseScreenChildOutput(out)))
  })
}
