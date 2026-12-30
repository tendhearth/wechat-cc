// 从 cli.ts 逐字搬出(2026-09-27 cli 拆分,spec 2026-09-27-cli-split-design);行为、参数、文案不变。
import { writeFileAtomic as atomicWrite } from '../../lib/json-file'
import { defineCommand } from 'citty'
import { dirname, join, posix } from 'node:path'
import { mkdirSync, rmSync, readFileSync, existsSync } from 'node:fs'
import { homedir, platform, userInfo } from 'node:os'
import { SOURCE_REPO_ROOT } from '../repo-root'
import { STATE_DIR } from '../../lib/config'
import { loadAgentConfig, saveAgentConfig } from '../../lib/agent-config'
import { checkStartup } from '../../lib/startup-check'
import { appMainBinaryPath, compiledBinaryPath, compiledRepoRoot } from '../../lib/runtime-info'
import { defaultDoctorDeps, serviceStatus } from '../doctor'
import { buildServicePlan, installService, reloadService, startService, stopService, uninstallService } from '../service-manager'
import { plistStateDir, printServiceStateHint, readServicePlist, serviceStateHint } from '../service-state'
import { parseBoolValue } from '../flags'
import { ServiceStatusOutput, ServiceInstallOutput, ServiceStartOutput, ServiceStopOutput, ServiceUninstallOutput, ServiceRepairOutput } from '../schema'
import { runServiceRepair } from '../service-repair'
import { claudeSettingsPath, codexHooksPath, cursorHooksPath, hookCommandLine, hookStatus, installHooks, extendClaudePermissionTimeout } from '../hook'

// 重装会先卸载旧服务。趁文件还在，分别保留目录和只当手的约束，别把后台装回旧主脑。
function installOptions(dir: string | undefined, handOnly: boolean) {
  if (platform() !== 'darwin') {
    if (dir !== undefined || handOnly) throw new Error('这个系统暂不支持指定手的服务，只能在 macOS 上安装。')
    return {}
  }
  if (dir !== undefined) {
    if (!handOnly) throw new Error('--state-dir 必须和 --hand-only 一起用。')
    if (!posix.isAbsolute(dir)) throw new Error('--state-dir 要用绝对路径。')
    // 后台会去掉环境变量两头的空白。给这种目录补一个斜杠，保住名字里的空格。
    return { stateDir: /\s$/.test(dir) ? dir + '/' : dir, handOnly }
  }
  const xml = readServicePlist()
  const args = xml && /<key>\s*ProgramArguments\s*<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(xml)?.[1]
  return { stateDir: plistStateDir(xml), handOnly: handOnly || /<string>--hand-only<\/string>/.test(args ?? '') }
}

export const serviceCmd = defineCommand({
  meta: {
    name: 'service',
    description: 'Daemon service management — register / start / stop / uninstall a launchd / systemd / ScheduledTask entry',
  },
  args: {
    action: {
      type: 'positional',
      required: true,
      description: 'status | install | start | stop | uninstall | repair',
      valueHint: 'status|install|start|stop|uninstall|repair',
    },
    json: { type: 'boolean', description: 'JSON envelope' },
    'state-dir': { type: 'string', description: '安装时指定手的状态目录，限 macOS 绝对路径，须同时给 --hand-only' },
    'hand-only': { type: 'boolean', description: '安装时限定后台只当手，不接管微信' },
    // Tri-state strings (parseBoolValue inside run): true / false / undefined.
    // Citty's boolean type can't distinguish "absent" from "explicit false",
    // and service install treats omission as "leave existing config alone".
    unattended: { type: 'string', description: 'true | false | yes | no | on | off — persist into agent-config (omit to leave unchanged)' },
    'auto-start': { type: 'string', description: 'true | false | yes | no | on | off — register for boot/login auto-start' },
    'no-reload': { type: 'boolean', description: 'repair: rewrite the LaunchAgent file but do not bootout/bootstrap it' },
    // 设置时一次要完系统权限(设计稿 2026-12-07 §3.1):macOS 的 Tendhearth CC、有人在终端前时,装好后接着请求。
    permissions: { type: 'boolean', default: true, description: 'install (macOS app): ask for screen recording / folder access right after the service is up; --no-permissions skips it' },
  },
  async run({ args }) {
    const validActions = ['status', 'install', 'start', 'stop', 'uninstall', 'repair'] as const
    type ServiceAction = typeof validActions[number]
    const action = args.action as ServiceAction
    if (!validActions.includes(action)) {
      console.error(`service action must be one of ${validActions.join(' | ')} (got: ${args.action})`)
      process.exit(2)
    }
    const json = Boolean(args.json)
    const install = action === 'install' ? installOptions(args['state-dir'], !!args['hand-only'])
      : action === 'repair' ? installOptions(undefined, false) : {}
    // 修复沿用原服务的目录。写配置和卸载旧服务之前，先确认命令行和后台用的是同一份状态。
    if ((action === 'install' || action === 'repair') && platform() === 'darwin') {
      const dir = install.stateDir ?? join(homedir(), '.claude', 'channels', 'wechat')
      try {
        // 只在服务另选了目录时核对。服务用默认目录的照旧：桌面的测试替身就是拿临时目录空跑安装的。
        const hint = install.stateDir
          && serviceStateHint(STATE_DIR, dir, action === 'install' && args['state-dir'] ? '--state-dir 指定的' : undefined)
        if (hint) throw new Error(hint)
        if (action === 'install' && install.handOnly) checkStartup(dir, true)
      } catch (err) {
        const error = err instanceof Error ? err.message : String(err)
        if (json) console.log(JSON.stringify({ ok: false, error }))
        else console.error(error)
        process.exitCode = 1
        return
      }
    }
    const unattended = parseBoolValue(args.unattended)
    const autoStart = parseBoolValue(args['auto-start'])
    // If the caller passed --unattended or --auto-start, persist them into
    // agent-config first so it's the source of truth (re-installs from the
    // GUI re-pick the same values).
    if (unattended !== undefined || autoStart !== undefined) {
      const existing = loadAgentConfig(STATE_DIR)
      saveAgentConfig(STATE_DIR, {
        ...existing,
        ...(unattended !== undefined ? { dangerouslySkipPermissions: unattended } : {}),
        ...(autoStart !== undefined ? { autoStart } : {}),
      })
    }
    const config = loadAgentConfig(STATE_DIR)
    // Compiled-bundle mode: launch the daemon via the same self-contained
    // binary (no external bun + cli.ts source). Source mode: legacy
    // `bunPath cli.ts run` ExecStart. compiledBinaryPath/compiledRepoRoot
    // both return non-null only in compiled mode — see runtime-info.ts.
    const binaryPath = compiledBinaryPath() ?? undefined
    const appBinaryPath = appMainBinaryPath() ?? undefined
    // 原来是 dirname(fileURLToPath(import.meta.url))(= 仓库根,cli.ts 住那);搬家后改从 repo-root 取。
    const planCwd = compiledRepoRoot() ?? SOURCE_REPO_ROOT
    const plan = buildServicePlan({
      cwd: planCwd,
      ...install,
      dangerouslySkipPermissions: config.dangerouslySkipPermissions,
      autoStart: config.autoStart,
      ...(binaryPath ? { binaryPath } : {}),
      ...(appBinaryPath ? { appBinaryPath } : {}),
    })
    if (action === 'status') {
      const status = serviceStatus(defaultDoctorDeps())
      if (json) console.log(JSON.stringify(ServiceStatusOutput.parse({ ...status, plan, agentConfig: config }), null, 2))
      else {
        console.log(`service: ${status.state}${status.installed ? ' [installed]' : ''}${status.pid ? ` pid=${status.pid}` : ''}`)
        printServiceStateHint(STATE_DIR)
      }
      return
    }
    // WECHAT_CC_DRY_RUN=1 makes install/uninstall/start/stop a no-op (still
    // returns the plan in JSON). Used by the apps/desktop e2e shim so tests
    // exercise real cli.ts without touching ~/Library/LaunchAgents/launchd.
    const dryRun = process.env.WECHAT_CC_DRY_RUN === '1'
    const sideOpts = { dryRun }
    if (action === 'repair') {
      // app 换了位置 / 换了二进制名(1.7.5 改名迁移)之后,把 LaunchAgent / 终端 hook /
      // 转发脚本改到自己身上。判定与边界见 service-repair.ts / app-relocation.ts。
      const home = homedir()
      const self = { mainBinary: appBinaryPath ?? null, sidecar: binaryPath ?? null }
      const readFile = (p: string): string | null => { try { return readFileSync(p, 'utf8') } catch { return null } }
      const result = runServiceRepair({
        platform: process.platform,
        self,
        plistPath: plan.serviceFile ?? '',
        forwarderPath: join(home, '.local', 'bin', 'wechat-cc'),
        hookFiles: [
          { source: 'claude', file: claudeSettingsPath(home) },
          { source: 'codex', file: codexHooksPath(home, process.env) },
          { source: 'cursor', file: cursorHooksPath(home) },
        ],
        readFile,
        exists: existsSync,
        writeFileAtomic: (p, content, mode) => { atomicWrite(p, content, mode !== undefined ? { mode } : {}) },
        hookStatus,
        installHook: (file, source, sidecar) => { installHooks(file, source, hookCommandLine({ execPath: sidecar, compiled: true, cliEntry: '', source })) },
        extendPermissionWait: extendClaudePermissionTimeout,
        reloadLaunchAgent: () => {
          // launchctl 的 gui/<uid> 域只有一个:HOME 被改过(测试 / 临时目录演练)时,bootout 照样会
          // 打到这个用户**真的** com.wechat-cc.daemon 上 —— 2026-10-04 写这段时就这样把主人的 daemon
          // 换成了临时目录里的构建。HOME 跟账户的真家目录对不上 ⇒ 只改文件,绝不碰 launchd。
          if (homedir() !== userInfo().homedir) return 'HOME is overridden — refusing to touch the real launchd domain'
          try { reloadService(plan, { dryRun }); return null } catch (e) { return e instanceof Error ? e.message : String(e) }
        },
        dryRun,
        // citty/mri 把 `--no-reload` 变成 `reload:false`(声明的 'no-reload' 键是 undefined)——
        // 与 self deploy 的 `--no-rollback` 同一个坑,两种拼法都认。
        reload: !((args as Record<string, unknown>)['no-reload'] === true || (args as Record<string, unknown>).reload === false),
      })
      if (json) console.log(JSON.stringify(ServiceRepairOutput.parse({ ok: true, action: 'repair', dryRun, ...result }), null, 2))
      else {
        const la = result.launchAgent
        console.log(la.action === 'rewrite' ? `LaunchAgent: ${la.from} → ${la.to}${la.reloaded ? ' (reloaded)' : ''}${la.reloadError ? ` (reload failed: ${la.reloadError})` : ''}` : `LaunchAgent: ${la.reason}`)
        if (result.permissionWaitExtended) console.log('hook claude: 等你批准的时限加长到 12 小时')
        for (const h of result.hooks) console.log(`hook ${h.source}: ${h.from} → ${h.to}`)
        console.log(`forwarder ${result.forwarder.path}: ${result.forwarder.action}`)
      }
      return
    }
    if (action === 'install') {
      // Idempotent: best-effort tear down any previous install so we can
      // re-write the plist (e.g. unattended toggle changed). Swallow errors
      // — a partial/stale state (plist missing, launchd doesn't have it)
      // would otherwise block the fresh install.
      try { uninstallService(plan, sideOpts) } catch { /* tolerate */ }
      // Wire onProgress → install-progress.json so the GUI wizard can poll
      // real step state ("(2/4) systemctl daemon-reload") instead of showing
      // an opaque "安装中…" forever. Cleared at start + end so a stale file
      // from a previous crashed install doesn't haunt the next one.
      const progressPath = join(STATE_DIR, 'install-progress.json')
      try { rmSync(progressPath, { force: true }) } catch { /* tolerate */ }
      installService(plan, {
        ...sideOpts,
        onProgress: (e) => {
          try {
            mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 })
            atomicWrite(progressPath, JSON.stringify({ ...e, ts: Date.now() }))
          } catch { /* progress is best-effort — never break install */ }
        },
      })
      try { rmSync(progressPath, { force: true }) } catch { /* tolerate */ }
    } else if (action === 'start') startService(plan, sideOpts)
    else if (action === 'stop') stopService(plan, sideOpts)
    else if (action === 'uninstall') uninstallService(plan, sideOpts)
    const out = { ok: true as const, action, plan, agentConfig: config, dryRun }
    const serviceActionSchema = action === 'install' ? ServiceInstallOutput
      : action === 'start' ? ServiceStartOutput
      : action === 'stop' ? ServiceStopOutput
      : ServiceUninstallOutput
    if (json) console.log(JSON.stringify(serviceActionSchema.parse(out), null, 2))
    else console.log(`service ${action}: ok${dryRun ? ' (dry-run)' : ''}`)
    if (action === 'install') {
      const optOut = (args as Record<string, unknown>).permissions === false || (args as Record<string, unknown>)['no-permissions'] === true
      await offerPermissionStep({ appMode: Boolean(appBinaryPath), json, dryRun, optOut })
    }
  },
})

/**
 * `service install` 收尾:服务起来后由 daemon(Tendhearth CC 本体)弹系统授权框,人在屏幕前点「允许」。
 * 只在 macOS 的 Tendhearth CC、有人在终端前时做;源码版只提示;服务没起来就说怎么补。从不让 install 失败。
 */
async function offerPermissionStep(o: { appMode: boolean; json: boolean; dryRun: boolean; optOut: boolean }): Promise<void> {
  const sp = await import('../setup-permissions')
  const decision = sp.shouldOfferPermissionStep({
    platform: process.platform, appMode: o.appMode, json: o.json, dryRun: o.dryRun, optOut: o.optOut,
    interactive: Boolean(process.stdin.isTTY && process.stdout.isTTY),
  })
  if (decision === 'skip') return
  if (decision === 'source') { console.log(sp.SOURCE_MODE_SKIP); return }
  const { readApiInfo } = await import('../../lib/api-info')
  const up = await sp.waitForDaemon({
    ready: async () => {
      const api = readApiInfo(STATE_DIR)
      if (!api) return false
      const res = await fetch(`${api.baseUrl}/v1/health`, { headers: { authorization: `Bearer ${api.token}` }, signal: AbortSignal.timeout(3_000) })
      return res.ok
    },
    sleep: ms => new Promise(r => setTimeout(r, ms)),
    now: Date.now,
  })
  if (!up) { console.log(sp.DAEMON_NOT_UP); return }
  try {
    const { permissionsCliDeps } = await import('./permissions')
    await sp.runPermissionsRequest(permissionsCliDeps)
  } catch (err) {
    console.log(`${sp.DAEMON_NOT_UP}(${err instanceof Error ? err.message : String(err)})`)
  }
}
