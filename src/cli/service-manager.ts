import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, platform, userInfo } from 'node:os'
import { dirname, join, posix } from 'node:path'
import { spawnSync } from 'node:child_process'
import { findOnPath } from '../lib/util'
import { launchAgentPath } from './service-state'
import { SUPERVISED_ENV } from '../domain/supervised-env'

export type ServicePlatform = 'darwin' | 'win32' | 'linux'
export type ServiceKind = 'launchagent' | 'scheduled-task' | 'systemd-user'

export interface ServicePlanInput {
  platform?: NodeJS.Platform
  homeDir?: string
  stateDir?: string
  handOnly?: boolean
  cwd: string
  bunPath?: string
  // Path to a self-contained wechat-cc binary (produced by `bun build
  // --compile`). When set, the plist/unit/task uses ExecStart=<binaryPath>
  // run [--dangerously] directly — no bun on PATH required. When omitted,
  // falls back to legacy `bunPath cli.ts run [--dangerously]` for
  // source-checkout users.
  binaryPath?: string
  /**
   * macOS 打包版:app 主二进制(…/Contents/MacOS/wechat-cc)。有它时 LaunchAgent
   * 指向它 + `--daemon`,而不是 sidecar —— 责任进程 = 签名的 app,TCC 授权才
   * 稳、才显示成「wechat-cc」。见 runtime-info.appMainBinaryPath 的注释。
   */
  appBinaryPath?: string
  // Pass through to plist/unit `ProgramArguments` so the daemon starts with
  // `cli.ts run --dangerously`. Defaults true: wizard-installed daemons must
  // bypass permission prompts since no human will be there to answer them.
  dangerouslySkipPermissions?: boolean
  // When true (default), the unit registers for auto-start at login/boot:
  // macOS plist sets RunAtLoad=true, systemd is `enable --now`, schtasks
  // uses an active ONLOGON trigger. When false, the daemon is installed +
  // started ONCE this session but won't come back after reboot.
  autoStart?: boolean
  // macOS-only: override the uid used in the launchctl `gui/<uid>` domain.
  // Tests on non-macOS platforms inject a fixed uid so assertions are
  // deterministic; production reads `process.getuid()`.
  uid?: number
  // Windows-only: SAM account name (e.g. "natewanzi") used for the
  // scheduled-task <UserId> element + /RU flag. Tests on non-Windows
  // platforms inject a fixed value; production reads
  // os.userInfo().username.
  windowsUser?: string
}

export interface ServicePlan {
  kind: ServiceKind
  serviceName: string
  serviceFile: string | null
  fileContent: string | null
  installCommands: string[][]
  startCommands: string[][]
  stopCommands: string[][]
  uninstallCommands: string[][]
}

export function buildServicePlan(input: ServicePlanInput): ServicePlan {
  const pf = input.platform ?? platform()
  const homeDir = input.homeDir ?? homedir()
  const bunPath = input.bunPath ?? findOnPath('bun') ?? 'bun'
  const binaryPath = input.binaryPath
  const serviceName = 'wechat-cc'
  const dangerously = input.dangerouslySkipPermissions ?? true
  const autoStart = input.autoStart ?? true
  const runArgs = dangerously ? ['run', '--dangerously'] : ['run']
  // Baked into the service definition so the launchd/systemd-started daemon
  // (which does NOT go through Tauri) can still discover bundled plugins. At
  // install time this CLI runs via Tauri's run_sidecar, which sets this env.
  const bundledPluginsDir = process.env.WECHAT_CC_BUNDLED_PLUGINS_DIR || undefined

  if (pf === 'darwin') {
    // posix.join so plan builds the correct path even when invoked from a
    // Windows test harness (CI cross-platform sweep). The darwin plist path
    // is consumed by launchctl on macOS and must be POSIX regardless of where
    // buildServicePlan() runs.
    if (input.handOnly) runArgs.push('--hand-only')
    const serviceFile = launchAgentPath(homeDir)
    const logDir = input.stateDir ?? posix.join(homeDir, '.claude', 'channels', 'wechat')
    const gui = `gui/${input.uid ?? (typeof process.getuid === 'function' ? process.getuid() : 501)}`
    // autoStart=false: bootstrap+enable+kickstart still runs the daemon now
    // (user clicked "install AND start"), but plist omits RunAtLoad+KeepAlive
    // so it won't auto-start at next login or auto-restart on crash.
    return {
      kind: 'launchagent',
      serviceName,
      serviceFile,
      fileContent: launchAgentPlist({ bunPath, binaryPath, appBinaryPath: input.appBinaryPath, cwd: input.cwd, runArgs, runAtLoad: autoStart, logDir, stateDir: input.stateDir, bundledPluginsDir }),
      installCommands: [['launchctl', 'bootstrap', gui, serviceFile], ['launchctl', 'enable', `${gui}/com.wechat-cc.daemon`], ['launchctl', 'kickstart', '-k', `${gui}/com.wechat-cc.daemon`]],
      startCommands: [['launchctl', 'kickstart', '-k', `${gui}/com.wechat-cc.daemon`]],
      stopCommands: [['launchctl', 'bootout', gui, serviceFile]],
      uninstallCommands: [['launchctl', 'bootout', gui, serviceFile]],
    }
  }

  if (pf === 'win32') {
    // PowerShell `*-ScheduledTask` cmdlets via -EncodedCommand. Why not
    // schtasks.exe /Create /XML?
    //
    // schtasks /Create /XML went through a 3-attempt saga in v0.5.0 — all
    // hit user-blocking failures on Win11 24H2+ (build 26100+):
    //   1. /RU user /F                       → password prompt → hang
    //   2. /RU user /IT /F                   → "file not found / access denied"
    //   3. /RU user /F + LogonType=S4U       → password prompt again (S4U
    //      command-line behavior is independent of XML; also S4U requires
    //      SeBatchLogonRight which most users lack on Win11)
    //
    // Root cause: schtasks.exe uses the legacy LogonUser API which doesn't
    // play well with Microsoft Account / Azure AD logins (the default on
    // Win11 24H2+). PowerShell's *-ScheduledTask cmdlets use the modern
    // Task Scheduler COM API which does.
    //
    // Trade-off: requires PowerShell 5.1+ to be available (it is, on every
    // Windows 7+ install). Each cmdlet invocation spawns a PS interpreter
    // (~1s overhead vs schtasks's ~50ms), so installing takes ~3-4s instead
    // of ~1s. Worth the 2s for "actually works on every Win11 build".
    const winUser = input.windowsUser ?? userInfo().username
    const command = binaryPath ?? bunPath
    const cmdArgs = binaryPath
      ? runArgs.join(' ')
      : `"${join(input.cwd, 'cli.ts')}" ${runArgs.join(' ')}`
    return {
      kind: 'scheduled-task',
      serviceName,
      // No XML file — PowerShell builds the task definition in-memory.
      serviceFile: null,
      fileContent: null,
      installCommands: powershellInstallCommands({ taskName: serviceName, execPath: command, execArgs: cmdArgs, userName: winUser, autoStart }),
      startCommands: [psCmd(`Start-ScheduledTask -TaskName '${psQuote(serviceName)}'`)],
      stopCommands: [psCmd(buildWindowsStopScript(serviceName))],
      uninstallCommands: [psCmd(`Unregister-ScheduledTask -TaskName '${psQuote(serviceName)}' -Confirm:$false`)],
    }
  }

  // posix.join — same rationale as darwin branch above. systemd consumes
  // a POSIX path on Linux regardless of the host where the plan was built.
  const serviceFile = posix.join(homeDir, '.config', 'systemd', 'user', 'wechat-cc.service')
  // autoStart=true → enable --now (boot-time + start now). autoStart=false
  // → just start (no `enable`, won't come back after reboot). Restart=always
  // is in the unit either way, so crash recovery within a session works
  // regardless of the toggle.
  const installCommands: string[][] = [['systemctl', '--user', 'daemon-reload']]
  if (autoStart) installCommands.push(['systemctl', '--user', 'enable', '--now', 'wechat-cc.service'])
  else installCommands.push(['systemctl', '--user', 'start', 'wechat-cc.service'])
  const uninstallCommands: string[][] = autoStart
    ? [['systemctl', '--user', 'disable', '--now', 'wechat-cc.service'], ['systemctl', '--user', 'daemon-reload']]
    : [['systemctl', '--user', 'stop', 'wechat-cc.service'], ['systemctl', '--user', 'daemon-reload']]
  return {
    kind: 'systemd-user',
    serviceName,
    serviceFile,
    fileContent: systemdUnit({ bunPath, binaryPath, cwd: input.cwd, runArgs, bundledPluginsDir }),
    installCommands,
    startCommands: [['systemctl', '--user', 'start', 'wechat-cc.service']],
    stopCommands: [['systemctl', '--user', 'stop', 'wechat-cc.service']],
    uninstallCommands,
  }
}

// dryRun=true makes install/uninstall/start/stop pure: no plist on disk, no
// launchctl. The plan is still computed and returned to the caller. Set via
// WECHAT_CC_DRY_RUN=1 (read in cli.ts service handler) so e2e/CI runs against
// the real cli.ts without touching ~/Library/LaunchAgents or launchd.
//
// onProgress is fired BEFORE each step (file write + each install command)
// so a UI driver can display "(M/N) <label>". The wizard wires this via
// install-progress.json so the dashboard can poll real progress instead of
// guessing — install is 5-10s and "卡在哪" is the diagnostic question.
export interface ServiceProgressEvent {
  step: number
  total: number
  label: string
}
export interface ServiceSideEffectOpts {
  dryRun?: boolean
  onProgress?: (e: ServiceProgressEvent) => void
}

/** Human label for a single install command (Chinese — matches existing wizard UX). */
function labelForCommand(cmd: readonly string[]): string {
  const head = cmd[0] ?? ''
  if (head === 'systemctl') {
    if (cmd.includes('daemon-reload')) return 'systemctl daemon-reload'
    if (cmd.includes('enable')) return 'systemctl enable'
    if (cmd.includes('start')) return '启动 systemd 服务'
  }
  if (head === 'launchctl') {
    if (cmd.includes('bootout')) return 'launchctl bootout (清理旧实例)'
    if (cmd.includes('bootstrap')) return 'launchctl bootstrap'
    if (cmd.includes('enable')) return 'launchctl enable'
    if (cmd.includes('kickstart')) return '启动 launchd 服务'
  }
  if (head === 'schtasks') {
    if (cmd.includes('/Create')) return '注册 ScheduledTask'
    if (cmd.includes('/Run')) return '启动 ScheduledTask'
    if (cmd.includes('/Delete')) return '删除旧 ScheduledTask'
  }
  if (head === 'powershell.exe' || head === 'powershell' || head === 'pwsh') {
    // -EncodedCommand argv: ['powershell.exe', '-NoProfile', '-NonInteractive',
    // '-EncodedCommand', '<base64>']. Decode the base64 (UTF-16 LE) so we can
    // identify the cmdlet by name for the user-visible label.
    const idx = cmd.indexOf('-EncodedCommand')
    if (idx >= 0 && cmd[idx + 1]) {
      try {
        const decoded = Buffer.from(cmd[idx + 1]!, 'base64').toString('utf16le')
        if (decoded.includes('Register-ScheduledTask')) return '注册 ScheduledTask'
        if (decoded.includes('Disable-ScheduledTask')) return '禁用自启 (autoStart=off)'
        if (decoded.includes('Start-ScheduledTask')) return '启动 ScheduledTask'
        if (decoded.includes('Stop-ScheduledTask')) return '停止 ScheduledTask'
        if (decoded.includes('Unregister-ScheduledTask')) return '删除 ScheduledTask'
      } catch { /* fall through */ }
    }
    return 'PowerShell ScheduledTask cmdlet'
  }
  return `${head} ${cmd.slice(1, 3).join(' ')}`
}

export function installService(plan: ServicePlan, opts: ServiceSideEffectOpts = {}): void {
  if (opts.dryRun) return
  const hasFile = !!(plan.serviceFile && plan.fileContent)
  const total = (hasFile ? 1 : 0) + plan.installCommands.length
  let step = 0
  const emit = (label: string) => opts.onProgress?.({ step: ++step, total, label })

  if (hasFile) {
    emit('写入服务定义文件')
    mkdirSync(dirname(plan.serviceFile!), { recursive: true, mode: 0o700 })
    // Windows used to need UTF-16 LE + BOM here (schtasks /XML quirk on
    // non-en-US locales). Since v0.5.0+ Windows uses PowerShell cmdlets
    // with no on-disk file, so this branch only runs for systemd / launchd
    // unit files (plain UTF-8).
    writeFileSync(plan.serviceFile!, plan.fileContent!, { mode: 0o600 })
  }
  for (const cmd of plan.installCommands) {
    emit(labelForCommand(cmd))
    runCommands([cmd])
  }
}

export function startService(plan: ServicePlan, opts: ServiceSideEffectOpts = {}): void {
  if (opts.dryRun) return
  const r = tryRunCommands(plan.startCommands)
  if (r.ok) return
  // launchctl kickstart fails (exit 113 on darwin) when the service isn't
  // currently registered in the user's GUI domain — typical right after
  // `service stop` (which boots out the plist) or after launchd dropped the
  // service for any reason. Re-run the full bootstrap+enable+kickstart from
  // installCommands so a "stop → start" round-trip self-heals instead of
  // dead-ending with "Could not find service" until the user reinstalls.
  if (plan.kind === 'launchagent') {
    runCommands(plan.installCommands)
    return
  }
  throw new Error(`${r.command[0]} ${r.command.slice(1).join(' ')} failed with exit ${r.exitCode}`)
}

export function stopService(plan: ServicePlan, opts: ServiceSideEffectOpts = {}): void {
  if (opts.dryRun) return
  runCommands(plan.stopCommands)
}

export function uninstallService(plan: ServicePlan, opts: ServiceSideEffectOpts = {}): void {
  if (opts.dryRun) return
  // 卸载步骤(launchctl bootout / systemctl disable --now / Unregister-ScheduledTask)在服务
  // 本来就没加载时非零退出 —— 典型是 `service stop` 之后再 uninstall。以前在这里就抛了,
  // 服务文件(RunAtLoad=true)留在盘上 ⇒ 下次登录 daemon 又起来,用户却被告知卸载了。
  // 每条都跑(不在第一条失败处停),文件一律删;命令自己的报错已经 inherit 到终端了。
  for (const command of plan.uninstallCommands) tryRunCommands([command])
  if (plan.serviceFile) rmSync(plan.serviceFile, { force: true })
}

/**
 * 让 launchd 重新读盘上**已有的**服务定义文件:bootout(没加载也照样往下)+ installCommands,
 * 不重写文件、不删文件 —— uninstallService 会 rm 掉 plist,installService 会用当前进程的
 * 环境重新生成一份;`service repair` 只想让它改过的那份生效(service-repair.ts)。
 */
export function reloadService(plan: ServicePlan, opts: ServiceSideEffectOpts = {}): void {
  if (opts.dryRun) return
  tryRunCommands(plan.uninstallCommands)
  runCommands(plan.installCommands)
}

// Probe whether the service unit/plist/scheduled-task this plan targets is
// currently registered. Decoupled from "is the daemon process alive": a
// service can be installed but stopped, and a daemon can run outside any
// service (foreground `bun cli.ts run`). The GUI restart button + update
// flow both rely on this distinction to render correct prompts.
//
// linux/macOS — file existence at the unit/plist path. The service-manager
// owns that file (writes it during install, removes it during uninstall),
// so file presence is authoritative.
// windows — Get-ScheduledTask via PowerShell exits 0 iff the named task exists.
export function isServiceInstalled(plan: ServicePlan): boolean {
  if (plan.serviceFile) return existsSync(plan.serviceFile)
  if (plan.kind === 'scheduled-task') {
    const cmd = psCmd(`if (Get-ScheduledTask -TaskName '${psQuote(plan.serviceName)}' -ErrorAction SilentlyContinue) { exit 0 } else { exit 1 }`)
    // windowsHide: a subsystem=2 (GUI) parent spawning a subsystem=3 console
    // child gets a fresh console window allocated unless this flag is set
    // (Node sets STARTF_USESHOWWINDOW + SW_HIDE). Without it, the dashboard's
    // 5-second doctor poll flashes a powershell window every 5s. Verified
    // in v0.5.3 testing: 5+ flickering windows per tick. See
    // docs/releases/2026-05-05-v0.5.4.md.
    const r = spawnSync(cmd[0]!, cmd.slice(1), { encoding: 'utf8', windowsHide: true })
    return (r.status ?? 1) === 0
  }
  return false
}

/**
 * Escape a string for safe inclusion inside PowerShell single quotes.
 * Single quotes inside single-quoted strings are escaped by doubling: `'` → `''`.
 * Used for task names, paths, and usernames before interpolation into PS scripts.
 */
function psQuote(s: string): string {
  return s.replace(/'/g, "''")
}

/**
 * Wrap a PowerShell one-liner into a `powershell.exe -EncodedCommand <b64>`
 * argv array. -EncodedCommand takes UTF-16 LE base64; this sidesteps every
 * Windows arg-quoting subtlety (cmd.exe pre-parses, PowerShell re-parses,
 * and any embedded quote/backtick can derail one or the other).
 */
function psCmd(script: string): string[] {
  const utf16 = Buffer.from(script, 'utf16le')
  const b64 = utf16.toString('base64')
  return ['powershell.exe', '-NoProfile', '-NonInteractive', '-EncodedCommand', b64]
}

/**
 * Build the install-time PowerShell commands. Returns 2 commands:
 *   1. Register-ScheduledTask — defines + registers the task. The
 *      LogonTrigger's Enabled is set to $autoStart (true → fires at user
 *      logon; false → trigger inert, but task itself is fully enabled).
 *   2. Start-ScheduledTask    — kicks off the daemon immediately. Matches
 *      Linux/macOS semantics: install always starts the daemon now;
 *      autoStart=false just opts out of the "fire on next user logon"
 *      trigger, NOT out of the current run.
 *
 * Why not Disable-ScheduledTask when autoStart=false?
 *   Disable-ScheduledTask sets the WHOLE task's State=Disabled — Start
 *   then fails with "The task is disabled." We want only the trigger
 *   off, so manual starts (this Start, plus any future dashboard
 *   "start service" click) keep working.
 *
 * Each command is its own PS invocation so the install-progress.json
 * trail shows distinct phases ("(2/2) 启动 ScheduledTask" etc).
 */
function buildWindowsStopScript(taskName: string): string {
  const tn = psQuote(taskName)
  return `
$task = '${tn}'
Stop-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue

# Match daemon by command-line because Win11 reparents schtasks-spawned
# processes under svchost — PID / parent-PID chains break, command-line
# is the reliable signal. See PR3 #19 / docs/plans/2026-05-04-v0.6-five-pr-bundle.md
$procs = Get-CimInstance Win32_Process -Filter "Name = 'bun.exe' OR Name = 'node.exe'" |
  Where-Object { $_.CommandLine -match 'wechat-cc' }
foreach ($p in $procs) {
  try {
    $h = Get-Process -Id $p.ProcessId -ErrorAction Stop
    if (-not $h.WaitForExit(5000)) {
      Stop-Process -Id $p.ProcessId -Force
      $h.WaitForExit(3000) | Out-Null
    }
  } catch { }
}

# Poll until Task Scheduler flips back to Ready before the next Start.
# Without this, Start-ScheduledTask races the Running→Ready transition
# and emits "The task is currently running" for several seconds.
$deadline = (Get-Date).AddSeconds(5)
while ((Get-Date) -lt $deadline -and (Get-ScheduledTask -TaskName $task).State -eq 'Running') {
  Start-Sleep -Milliseconds 200
}
`.trim()
}

function powershellInstallCommands(opts: { taskName: string; execPath: string; execArgs: string; userName: string; autoStart: boolean }): string[][] {
  const tn = psQuote(opts.taskName)
  const exe = psQuote(opts.execPath)
  const args = psQuote(opts.execArgs)
  const usr = psQuote(opts.userName)
  const triggerEnabled = opts.autoStart ? '$true' : '$false'
  // AllowHardTerminate is set by property assignment after the cmdlet
  // returns, NOT as a cmdlet parameter. v0.5.1 shipped
  // `-AllowHardTerminate $true` here, which throws at runtime —
  // `New-ScheduledTaskSettingsSet` has no such parameter (its inverse
  // switch is `-DisallowHardTerminate`, default $false). The MSFT_TaskSettings3
  // CIM object the cmdlet returns DOES expose AllowHardTerminate as a
  // writable bool, so we set it post-hoc. v0.5.2 + powershell-validator.ts
  // pin this with a real PowerShell parameter-binding check, so the next
  // bogus-parameter regression fails CI on windows-latest instead of a
  // user's machine.
  const register = `
$action    = New-ScheduledTaskAction    -Execute '${exe}' -Argument '${args}'
$trigger   = New-ScheduledTaskTrigger   -AtLogOn -User '${usr}'
$trigger.Enabled = ${triggerEnabled}
$principal = New-ScheduledTaskPrincipal -UserId '${usr}' -LogonType Interactive -RunLevel Limited
$settings  = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero)
$settings.AllowHardTerminate = $true
Register-ScheduledTask -TaskName '${tn}' -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
`.trim()
  return [
    psCmd(register),
    psCmd(`Start-ScheduledTask -TaskName '${tn}'`),
  ]
}

function runCommands(commands: string[][]): void {
  for (const command of commands) {
    const [cmd, ...args] = command
    if (!cmd) continue
    const r = spawnSync(cmd, args, { stdio: 'inherit', windowsHide: true })
    if ((r.status ?? 1) !== 0) throw new Error(`${cmd} ${args.join(' ')} failed with exit ${r.status ?? 1}`)
  }
}

// Variant that returns failure instead of throwing — startService uses this
// to detect a launchctl-not-loaded state and retry via installCommands.
function tryRunCommands(commands: string[][]): { ok: true } | { ok: false; exitCode: number; command: string[] } {
  for (const command of commands) {
    const [cmd, ...args] = command
    if (!cmd) continue
    const r = spawnSync(cmd, args, { stdio: 'inherit', windowsHide: true })
    const code = r.status ?? 1
    if (code !== 0) return { ok: false, exitCode: code, command }
  }
  return { ok: true }
}

/**
 * 桌面 app 的 bundle id(apps/desktop/src-tauri/tauri.conf.json `identifier`)。写进 LaunchAgent 的
 * AssociatedBundleIdentifiers,系统设置 › 通用 › 登录项(后台项目)与「已添加后台项目」通知就显示
 * app 的显示名(Tendhearth CC)和图标,而不是 Label / 可执行文件名。只是归属声明:Label、plist
 * 路径都是技术标识,不动(2026-10-04,docs/reference/product-naming.md)。
 */
export const DESKTOP_APP_BUNDLE_ID = 'com.tendhearth.wechat-cc'

function launchAgentPlist(opts: { bunPath: string; binaryPath?: string; appBinaryPath?: string; cwd: string; runArgs: string[]; runAtLoad: boolean; logDir: string; stateDir?: string; bundledPluginsDir?: string }): string {
  // 优先级:app 主二进制(--daemon)> sidecar > bun + cli.ts(开发模式)。
  const argv = opts.appBinaryPath
    ? [opts.appBinaryPath, '--daemon', ...opts.runArgs]
    : opts.binaryPath
      ? [opts.binaryPath, ...opts.runArgs]
      : [opts.bunPath, join(opts.cwd, 'cli.ts'), ...opts.runArgs]
  const argsXml = argv
    .map(arg => `    <string>${escapeXml(arg)}</string>`)
    .join('\n')
  // KeepAlive is always true: a crashed daemon should be auto-respawned. It
  // used to be a user-facing toggle but no one wanted it off — power users
  // can edit the plist by hand if they really need crash-stays-dead semantics.
  //
  // ThrottleInterval caps respawn frequency: a daemon that crashes on boot
  // (bad config, a stale lock it can't steal) would otherwise relaunch in a
  // tight loop. 10s matches launchd's implicit floor and systemd's RestartSec,
  // pinned explicitly so the behaviour survives a launchd default change.
  const autoLines =
    `  <key>RunAtLoad</key><${opts.runAtLoad ? 'true' : 'false'}/>\n` +
    `  <key>KeepAlive</key><true/>\n` +
    `  <key>ThrottleInterval</key><integer>10</integer>`
  // Persist the bundled-plugins dir into the plist: launchd starts the daemon
  // directly (not via Tauri), so unless it's baked in here the daemon can't
  // find first-party bundled plugins (e.g. wxvault) — see bundledPluginsDir().
  // WECHAT_CC_SUPERVISED marks "something will restart me if I exit" — the
  // daemon's idle self-restart (spec 2026-08-03) refuses to run without it.
  // launchd's KeepAlive above IS that something. Set here rather than sniffed
  // at runtime because the failure mode of guessing wrong is the worst one
  // available: a daemon that exits cleanly with no supervisor stays dead, and
  // by design says nothing about it.
  const envEntries = [
    ...(opts.stateDir ? [`<key>WECHAT_STATE_DIR</key><string>${escapeXml(opts.stateDir)}</string>`] : []),
    `<key>${SUPERVISED_ENV}</key><string>1</string>`,
    // launchd does not inherit the interactive shell PATH. The compiled
    // daemon's Codex provider still spawns the platform `node` executable,
    // so preserve the standard Homebrew + system locations in every plist.
    `<key>PATH</key><string>${escapeXml(['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'].join(':'))}</string>`,
    ...(process.env.NODE_PATH ? [`<key>NODE_PATH</key><string>${escapeXml(process.env.NODE_PATH)}</string>`] : []),
    ...(process.env.CODEX_HOME ? [`<key>CODEX_HOME</key><string>${escapeXml(process.env.CODEX_HOME)}</string>`] : []),
    ...(opts.bundledPluginsDir
      ? [`<key>WECHAT_CC_BUNDLED_PLUGINS_DIR</key><string>${escapeXml(opts.bundledPluginsDir)}</string>`]
      : []),
  ]
  const envDict = `  <key>EnvironmentVariables</key><dict>${envEntries.join('')}</dict>\n`
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.wechat-cc.daemon</string>
  <key>AssociatedBundleIdentifiers</key><array><string>${DESKTOP_APP_BUNDLE_ID}</string></array>
  <key>ProgramArguments</key><array>
${argsXml}
  </array>
${envDict}  <key>WorkingDirectory</key><string>${escapeXml(opts.cwd)}</string>
  <key>StandardOutPath</key><string>${escapeXml(posix.join(opts.logDir, 'launchd.out.log'))}</string>
  <key>StandardErrorPath</key><string>${escapeXml(posix.join(opts.logDir, 'launchd.err.log'))}</string>
${autoLines}
</dict></plist>
`
}

function systemdUnit(opts: { bunPath: string; binaryPath?: string; cwd: string; runArgs: string[]; bundledPluginsDir?: string }): string {
  const execStart = opts.binaryPath
    ? `${opts.binaryPath} ${opts.runArgs.join(' ')}`
    : `${opts.bunPath} ${join(opts.cwd, 'cli.ts')} ${opts.runArgs.join(' ')}`
  // Restart=always is unconditional now (used to be tied to a keepAlive
  // toggle). Crash-respawn is always-on; power users edit the unit by hand
  // if they really want crash-stays-dead semantics.
  //
  // Environment= clears (2026-05-08): systemd inherits the user session
  // env unfiltered, so any *_MODEL / *_API_KEY / *_AGENT_PROVIDER set in
  // the user's shell rc bleeds into the daemon. Explicitly unset the
  // ones the daemon reads so agent-config.json stays the single source
  // of truth — cf. the .claude.json `opus[1m]` 404 incident (e6f40f5).
  // Other secrets (ANTHROPIC_API_KEY etc.) are intentionally inherited;
  // we don't have a way to source them from agent-config.
  return `[Unit]
Description=wechat-cc daemon

[Service]
Type=simple
WorkingDirectory=${opts.cwd}
Environment="CODEX_MODEL="
Environment="WECHAT_AGENT_PROVIDER="
Environment="${SUPERVISED_ENV}=1"
${opts.bundledPluginsDir ? `Environment="WECHAT_CC_BUNDLED_PLUGINS_DIR=${opts.bundledPluginsDir}"\n` : ''}ExecStart=${execStart}
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
`
}

function escapeXml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}
