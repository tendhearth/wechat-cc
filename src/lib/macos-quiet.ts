/**
 * macos-quiet.ts — 「静音后台手」(macOS Silent Background Hand,Wave 4A-1)。
 *
 * WHY:一台共享的 Mac mini 当「手」跑委派来的构建时,三件事会打扰坐在它前面的人:
 *   1. 构建里某个进程崩了 ⇒ CrashReporter 弹「[忽略 / 报告…]」对话框,还抢焦点;
 *   2. git / ssh / 凭据助手想要密码 ⇒ 弹钥匙串 / askpass 窗口,而且一直挂着等人;
 *   3. 编译把前台的 CPU 吃满。
 * 对应的四件保护(`hand quiet-macos` 会逐条列出):
 *   - `defaults write com.apple.CrashReporter DialogType none`(崩溃不弹窗,照样写崩溃报告);
 *   - `taskpolicy -b -p <pid>` 把 daemon 降到后台 QoS(子进程继承),前台应用优先;
 *   - {@link QUIET_SUBPROCESS_ENV}:委派子进程的非交互环境(要密码 ⇒ 立刻失败,不弹窗);
 *   - 测试服务器只绑 127.0.0.1(不触发「允许传入连接?」的防火墙弹窗)—— 这条是约定,不是代码。
 *
 * 只在 darwin 上做事;别的平台每个函数都是无害的 ok。所有外部命令都走可注入的 `run`,测试绝不碰真的
 * `defaults write`。
 */
import { spawnSync } from './runtime/process'

/** 委派子进程的非交互环境:任何要人输入的东西都立刻失败,而不是弹窗挂着等人。 */
export const QUIET_SUBPROCESS_ENV: Readonly<Record<string, string>> = Object.freeze({
  CI: '1',
  GIT_TERMINAL_PROMPT: '0',
  GCM_INTERACTIVE: 'never',
  SSH_ASKPASS: '/usr/bin/false',
  SSH_ASKPASS_REQUIRE: 'force',
  HOMEBREW_NO_AUTO_UPDATE: '1',
  HOMEBREW_NO_INSTALL_CLEANUP: '1',
  NEXT_TELEMETRY_DISABLED: '1',
})

export type MacosQuietRunResult = { exitCode: number; stdout: string; stderr: string }

export type MacosQuietDeps = {
  /** 缺省 process.platform。 */
  platform?: NodeJS.Platform
  /** 跑一条外部命令。缺省经 runtime/process 的 spawnSync;测试注入假的。 */
  run?: (cmd: string[]) => MacosQuietRunResult
}

export interface MacosQuietState {
  /** 这台是 macOS(只有它有这些开关)。 */
  supported: boolean
  /** 崩溃对话框已经压住(DialogType = none / server)。不支持的平台算 true —— 没有要压的。 */
  crashDialogSuppressed: boolean
  /** `defaults read` 读到的原值;没设过 / 读不出 ⇒ null。 */
  dialogType: string | null
}

const CRASH_REPORTER_DOMAIN = 'com.apple.CrashReporter'
const TASKPOLICY = '/usr/sbin/taskpolicy'

/** 真的跑:找不到命令(Bun 会抛)也收成一个非零退出码,调用方只看结果。 */
function spawnRunner(cmd: string[]): MacosQuietRunResult {
  try {
    const r = spawnSync(cmd)
    return { exitCode: r.exitCode ?? 1, stdout: r.stdout.toString('utf8'), stderr: r.stderr.toString('utf8') }
  } catch (err) {
    return { exitCode: 127, stdout: '', stderr: err instanceof Error ? err.message : String(err) }
  }
}

function resolveDeps(deps?: MacosQuietDeps): { platform: NodeJS.Platform; run: (cmd: string[]) => MacosQuietRunResult } {
  return { platform: deps?.platform ?? process.platform, run: deps?.run ?? spawnRunner }
}

function safeRun(run: (cmd: string[]) => MacosQuietRunResult, cmd: string[]): MacosQuietRunResult {
  try { return run(cmd) } catch (err) {
    return { exitCode: 1, stdout: '', stderr: err instanceof Error ? err.message : String(err) }
  }
}

function failureText(cmd: string[], r: MacosQuietRunResult): string {
  const detail = (r.stderr || r.stdout).trim()
  return `${cmd.join(' ')} exited ${r.exitCode}${detail ? `: ${detail}` : ''}`
}

/** 读当前状态。非 darwin ⇒ { supported:false, crashDialogSuppressed:true, dialogType:null }。 */
export function inspectMacosQuietState(deps?: MacosQuietDeps): MacosQuietState {
  const { platform, run } = resolveDeps(deps)
  if (platform !== 'darwin') return { supported: false, crashDialogSuppressed: true, dialogType: null }
  const r = safeRun(run, ['defaults', 'read', CRASH_REPORTER_DOMAIN, 'DialogType'])
  if (r.exitCode !== 0) return { supported: true, crashDialogSuppressed: false, dialogType: null }
  const dialogType = r.stdout.trim() || null
  const lowered = dialogType?.toLowerCase()
  return { supported: true, crashDialogSuppressed: lowered === 'none' || lowered === 'server', dialogType }
}

/** 把崩溃对话框关掉(`DialogType none`),再读一遍确认。非 darwin ⇒ ok,什么都不做。 */
export function applyMacosQuietDefaults(deps?: MacosQuietDeps): { ok: boolean; state: MacosQuietState; error?: string } {
  const { platform, run } = resolveDeps(deps)
  if (platform !== 'darwin') return { ok: true, state: inspectMacosQuietState({ platform, run }) }
  const cmd = ['defaults', 'write', CRASH_REPORTER_DOMAIN, 'DialogType', 'none']
  const r = safeRun(run, cmd)
  const state = inspectMacosQuietState({ platform, run })
  if (r.exitCode !== 0) return { ok: false, state, error: failureText(cmd, r) }
  if (!state.crashDialogSuppressed) {
    return { ok: false, state, error: `wrote DialogType=none but read back ${state.dialogType ?? '(unset)'}` }
  }
  return { ok: true, state }
}

/**
 * 把进程 `pid` 放进 / 移出后台 QoS(`taskpolicy -b` / `-B`)。后台档会限 CPU / IO 优先级,子进程继承 ——
 * 构建再重也不抢前台。非 darwin ⇒ ok,什么都不做。
 */
export function setDarwinBackgroundQos(pid: number, enabled: boolean, deps?: MacosQuietDeps): { ok: boolean; error?: string } {
  const { platform, run } = resolveDeps(deps)
  if (platform !== 'darwin') return { ok: true }
  if (!Number.isSafeInteger(pid) || pid <= 0) return { ok: false, error: `invalid pid: ${String(pid)}` }
  const cmd = [TASKPOLICY, enabled ? '-b' : '-B', '-p', String(pid)]
  const r = safeRun(run, cmd)
  return r.exitCode === 0 ? { ok: true } : { ok: false, error: failureText(cmd, r) }
}

/** `hand quiet-macos` 列给人看的四件保护(顺序即展示顺序)。 */
export const MACOS_QUIET_PROTECTIONS: readonly string[] = Object.freeze([
  'CrashReporter DialogType=none — crashed build processes no longer pop the [Ignore / Report…] dialog (crash logs are still written)',
  'taskpolicy -b — the hand daemon (and every child it spawns) runs at background QoS, so the foreground user keeps the CPU',
  'QUIET_SUBPROCESS_ENV — delegated children get a non-interactive env (CI=1, GIT_TERMINAL_PROMPT=0, SSH_ASKPASS=/usr/bin/false …): credential prompts fail fast instead of popping up',
  'bind test servers to 127.0.0.1 — never 0.0.0.0, so macOS never asks "accept incoming network connections?"',
])
