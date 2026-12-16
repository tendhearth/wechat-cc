import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { homedir, platform as osPlatform } from 'node:os'
import { createRequire } from 'node:module'
import { spawnSync } from 'node:child_process'
import { STATE_DIR } from '../lib/config'
import { findOnPath, probeBinaryVersion } from '../lib/util'
import { findCodexBinary } from '../lib/find-codex-binary'
import { cursorSdkFallback, executorBinary, executorCredential, executorMissingConfig } from '../lib/executor-detect'
import { activeModel, isConfiguredHand, loadAgentConfig, type AgentConfig } from '../lib/agent-config'
import { buildServicePlan, isServiceInstalled, type ServiceKind } from './service-manager'
import { appMainBinaryPath, compiledBinaryPath, compiledRepoRoot, isCompiledBundle } from '../lib/runtime-info'
import { probeFsAccess, describeFsAccess } from '../lib/fs-access'
import { openWechatDb } from '../lib/db'
import { makeConversationStore } from '../adapters/store/conversation-store'
import { makeSessionStateStore } from '../adapters/store/session-state'
import { makeHeartbeatStore } from '../adapters/store/connection-heartbeat'
import { scanSatelliteRepos, type SatelliteRepo } from './satellite-repos'
import { readJsonFile } from '../lib/read-json-file'
import { defaultTerminalHooksDeps, readTerminalHooks, type HookSourceState } from './terminal-hooks'
import { codexTrustMessage } from '../domain/codex-hook-trust'
import { EXECUTOR_FACTS } from '../lib/executor-facts'
import { grokHomeProblem, grokLoginCommand } from '../lib/grok-home'

export interface BoundAccount {
  id: string
  botId: string
  userId: string
  baseUrl: string
}

export interface AccessSnapshot {
  dmPolicy: 'allowlist' | 'disabled'
  allowFrom: string[]
  admins?: string[]
}

export interface DaemonSnapshot {
  alive: boolean
  pid: number | null
  /** Present only when daemon is alive and internal-api-info.json is readable. */
  internal_api?: { port: number; token_file_path: string }
}

export interface ExpiredBotEntry {
  botId: string
  firstSeenExpiredAt: string
  lastReason?: string
}

export interface ServiceSnapshot {
  installed: boolean
  kind: ServiceKind
}

export type Runtime = 'compiled-bundle' | 'source'

export interface DoctorDeps {
  terminalHooks?: (codexVersion: string | null) => HookSourceState[]
  stateDir: string
  findOnPath: (cmd: string) => string | null
  /** 找 codex:真接线用 daemon 同一个 findCodexBinary(PATH + ~/.nvm);缺省只看 PATH(测试注入 findOnPath 时不碰真机)。 */
  findCodex?: () => string | null
  /**
   * 扫 `plugins/*` 指向的卫星仓库有没有未推的提交(见 satellite-repos.ts 的
   * 事故说明)。纯开发期检查:缺省不接线,打包版用户根本没有这些仓库。
   */
  scanSatellites?: () => SatelliteRepo[]
  /**
   * Sync probe of `<path> --version` — used to surface CLI versions for
   * claude/codex in the doctor report. Returns the first non-empty stdout
   * line, or null on timeout/error/binary refuses. Optional so existing
   * callers without the probe wired continue to typecheck; defaults to a
   * null-returning stub, which leaves `version` fields as `null`. Real
   * implementation in `defaultDoctorDeps` uses `spawnSync` with a 3 s cap.
   */
  probeBinaryVersion?: (path: string) => string | null
  /**
   * 装了的 claude / codex 登录过没有(2026-10-13,上手门槛:以前装了就叫「已就绪」,没登录也一样,
   * 向导走完第一句微信才失败)。只在本机看凭据**在不在**,不读内容、不联网(无人值守不外呼的红线)。
   * true = 看到了登录;false = 哪种登录方式都没看到;null = 判断不了。缺省接线见 defaultProbeLogin。
   */
  probeLogin?: (cli: 'claude' | 'codex') => boolean | null
  /**
   * Probe for the Cursor agent backend — Cursor has no PATH binary (unlike
   * claude/codex CLI), it's a Node SDK. Reports whether CURSOR_API_KEY is
   * set in the environment and whether `@cursor/sdk` resolves from
   * node_modules. Both must be true for the daemon to register the cursor
   * provider at boot (mirrors the gate in src/daemon/bootstrap/index.ts).
   * Optional so test callers can inject deterministic states; defaults to
   * a real env+resolve check in defaultDoctorDeps.
   */
  probeCursor?: () => { apiKeySet: boolean; sdkInstalled: boolean }
  probeGemini?: () => { apiKeySet: boolean; sdkInstalled: boolean }
  readAccounts: () => BoundAccount[]
  readAccess: () => AccessSnapshot
  readAgentConfig: () => AgentConfig
  readUserNames: () => Record<string, string>
  readExpiredBots: () => ExpiredBotEntry[]
  /**
   * Returns the last successful getUpdates timestamp for each bound account,
   * keyed by account.id. Null for accounts that have never had a successful poll.
   */
  readHeartbeats?: () => Record<string, string | null>
  daemon: () => DaemonSnapshot
  service: () => ServiceSnapshot
  // 'compiled-bundle' = the bun-compiled wechat-cc-cli sidecar inside the
  // Tauri desktop bundle. In that mode the CLI carries its own bun runtime
  // and never touches the source tree — so a missing system `bun` or `git`
  // doesn't actually block anything end-user-facing. 'source' = `bun cli.ts`
  // ran from a cloned repo, where bun + git ARE real preconditions.
  // Defaults to 'source' when omitted (back-compat with existing callers
  // and tests).
  runtime?: Runtime
  // True on Windows when the `wsl` binary is on PATH. Used by the GUI to
  // surface a "we detected WSL but currently only support Windows-native
  // Claude" hint — preempts the support question from users who run
  // Claude Code in WSL.
  platform?: NodeJS.Platform
}

export type FixHint = { command?: string; action?: string; link?: string }
export type Severity = 'hard' | 'soft'
export interface DoctorCheckBase {
  ok: boolean
  // When !ok: 'hard' = system can't function (e.g. selected agent backend
  // missing → daemon starts but every reply fails); 'soft' = degraded but
  // not catastrophic (e.g. no bound accounts → daemon idle, recoverable).
  // When ok, severity is omitted.
  severity?: Severity
  // One-line concrete fix. UI renders ONE of: command (with copy btn) /
  // action (text) / link (external). Keep copy short — no paragraphs.
  fix?: FixHint
}

export interface DoctorReport {
  hand?: { brain?: string }
  terminalHooks?: HookSourceState[]
  ready: boolean
  stateDir: string
  // Source vs compiled-bundle. The GUI uses this to drop bun/git rows from
  // the env-check list and skip parking at the doctor step purely on bun/git
  // misses — those are source-mode developer concerns, not end-user ones.
  runtime: Runtime
  // True iff platform=win32 AND a `wsl` binary is on PATH. Drives the
  // wizard's "WSL detected" hint. We don't probe inside WSL — finding the
  // binary is enough signal to soften user expectations.
  wslDetected: boolean
  checks: {
    bun: DoctorCheckBase & { path: string | null }
    git: DoctorCheckBase & { path: string | null }
    // `version`: first line of `<binary> --version`; null when the binary
    // isn't on disk, when --version timed out, or when no probe is wired.
    // Surfaced so support flows can spot SDK↔CLI protocol mismatches
    // (see src/lib/find-codex-binary.ts for the codex 0.125/0.128 trap).
    claude: DoctorCheckBase & { path: string | null; version: string | null; loggedIn?: boolean | null }
    codex: DoctorCheckBase & { path: string | null; version: string | null; loggedIn?: boolean | null }
    // Cursor has no PATH binary — it's a Node SDK loaded via dynamic import
    // by the daemon's bootstrap. Both apiKeySet AND sdkInstalled must be true
    // for cursor to register (see src/daemon/bootstrap/index.ts ~L514). The
    // derived `ok` mirrors that AND so doctor's gating aligns with what the
    // boot path will actually do.
    cursor: DoctorCheckBase & { apiKeySet: boolean; sdkInstalled: boolean }
    // Gemini also has no PATH binary — GEMINI_API_KEY (or GOOGLE_API_KEY) +
    // @google/genai SDK are the two install signals. Both must be present for
    // bootstrap to register the gemini provider.
    gemini: DoctorCheckBase & { apiKeySet: boolean; sdkInstalled: boolean }
    agy?: DoctorCheckBase & { path: string | null }
    grok?: DoctorCheckBase & { path: string | null }
    accounts: DoctorCheckBase & { count: number; items: BoundAccount[] }
    access: DoctorCheckBase & { dmPolicy: string; allowFromCount: number; admins?: string[] }
    // A1 (spec §A1): allowFrom non-empty + admins empty/missing means the
    // owner will resolve to the guest tier (resolveTier has no allowFrom
    // fallback — see user-tier.ts) and every Bash/Edit/companion_enable
    // call gets denied. setup-flow.ts now writes admins on first bind, but
    // pre-existing installs from before that fix won't have it; doctor
    // surfaces it here rather than auto-migrating (editing access.json is a
    // permission change, it needs a human to confirm). Deliberately NOT
    // folded into `ready`/`checks.access.ok` — see doctor.test.ts for the
    // existing installs whose `ready=true` this must not disturb.
    adminsBootstrap: DoctorCheckBase
    provider: DoctorCheckBase & { provider: AgentConfig['provider']; model?: string; binaryPath: string | null }
    daemon: DaemonSnapshot
    service: ServiceSnapshot
  }
  userNames: Record<string, string>
  expiredBots: ExpiredBotEntry[]
  /**
   * Last successful ilink getUpdates timestamp per account, keyed by account.id.
   * Null for accounts that have never had a successful poll since the daemon started
   * recording (requires daemon restart after v14 migration for first data).
   * Used by the dashboard to show "上次活动 X 前" on the connected card.
   */
  heartbeats: Record<string, string | null>
  nextActions: string[]
  /**
   * 卫星仓库里未推的提交。源码模式才有;**刻意不参与 `ready`** —— 忘推一个
   * 插件仓库不该拦住任何东西,它只是一句提醒(同 adminsBootstrap 的姿态)。
   */
  satelliteRepos?: SatelliteRepo[]
}

export function analyzeDoctor(deps: DoctorDeps): DoctorReport {
  const runtime: Runtime = deps.runtime ?? 'source'
  const isBundle = runtime === 'compiled-bundle'
  const bun = deps.findOnPath('bun')
  const git = deps.findOnPath('git')
  const claude = deps.findOnPath('claude')
  const codex = deps.findCodex ? deps.findCodex() : deps.findOnPath('codex')
  const probe = deps.probeBinaryVersion ?? (() => null)
  const claudeVersion = claude ? probe(claude) : null
  const codexVersion = codex ? probe(codex) : null
  const login = deps.probeLogin ?? (() => null)
  const cursorProbe = (deps.probeCursor ?? defaultProbeCursor)()
  const geminiProbe = (deps.probeGemini ?? defaultProbeGemini)()
  const accounts = deps.readAccounts()
  const access = deps.readAccess()
  const agent = deps.readAgentConfig()
  const daemon = deps.daemon()
  const service = deps.service()
  // Cursor and Gemini have no PATH binary — providerBinary stays null for
  // them and the provider check below treats SDK+key presence as the
  // "binary" equivalent.
  // agy 有自己的二进制(与 daemon 同一条:agent-config 的 agyBin,否则 PATH 上的 agy);openai 是 API,没有二进制。
  // 2026-10-13 以前除 codex / cursor / gemini 外一律当 claude —— 只装了 agy 的人被叫去装 Claude。
  const agyPath = executorBinary('agy', agent, deps.findOnPath)
  const grokPath = executorBinary('grok', agent, deps.findOnPath)
  const grokReason = grokHomeProblem(deps.stateDir)
  const grokOk = !!grokPath && !grokReason
  const selectedModel = activeModel(agent)
  const providerBinary = agent.provider === 'codex'
    ? codex
    : agent.provider === 'grok'
      ? grokPath
    : agent.provider === 'agy'
      ? agyPath
      : (agent.provider === 'cursor' || agent.provider === 'gemini' || agent.provider === 'openai')
        ? null
        : claude
  // openai 的 key 只在 daemon 的环境里(WECHAT_OPENAI_API_KEY),这里看不到 —— 配了地址和模型就不拦。
  const openaiOk = executorMissingConfig('openai', agent).length === 0
  const claudeIsActive = agent.provider === 'claude'
  const codexIsActive = agent.provider === 'codex'
  const cursorIsActive = agent.provider === 'cursor'
  const geminiIsActive = agent.provider === 'gemini'
  // 与 daemon 注册同一条(bootstrap/providers.ts,2026-10-13):首选 cursor-agent CLI(订阅登录 `cursor-agent login`),
  // Windows 上 ACP 那条没验过不注册;API key + @cursor/sdk 只是兜底。以前只看兜底 ⇒ 装好 CLI 的人也被说成「缺少 CURSOR_API_KEY」。
  const cursorCli = (deps.platform ?? osPlatform()) !== 'win32' && !!executorBinary('cursor', agent, deps.findOnPath)
  const cursorOk = cursorCli || (cursorProbe.apiKeySet && cursorProbe.sdkInstalled)
  const geminiOk = geminiProbe.apiKeySet && geminiProbe.sdkInstalled
  // WSL is a Windows-only concept; checking findOnPath('wsl') on non-win32
  // would risk false positives (some Linux distros ship `wsl` as an unrelated
  // helper). Gate strictly on platform.
  const wslDetected = (deps.platform ?? 'linux') === 'win32' && !!deps.findOnPath('wsl')

  const nextActions: string[] = []
  // Source-mode users (running `bun cli.ts ...` from a clone) genuinely need
  // bun + git on PATH. Compiled-bundle users get them from inside the
  // sidecar — surfacing "install bun" to a .msi user is a leak of dev-mode
  // contract.
  if (!isBundle && !bun) nextActions.push('install_bun')
  if (!isBundle && !git) nextActions.push('install_git')
  // For cursor, "missing backend" = SDK/api-key absent. Existing JSON
  // consumers don't know about `install_cursor`, so reuse the same hook
  // name ('install_cursor') only when cursor is selected; claude/codex
  // continue to emit their existing action strings unchanged.
  if (!providerBinary && agent.provider !== 'cursor' && agent.provider !== 'gemini' && agent.provider !== 'openai') {
    nextActions.push(agent.provider === 'codex' ? 'install_codex' : agent.provider === 'agy' ? 'install_agy' : agent.provider === 'grok' ? 'install_grok' : 'install_claude')
  } else if (agent.provider === 'cursor' && !cursorOk) {
    nextActions.push('install_cursor')
  } else if (agent.provider === 'gemini' && !geminiOk) {
    nextActions.push('install_gemini')
  }
  if (accounts.length === 0) nextActions.push('run_wechat_setup')
  if (accounts.length > 0 && access.allowFrom.length === 0) nextActions.push('fix_access_allowlist')
  if (!service.installed) nextActions.push('install_service')
  else if (!daemon.alive) nextActions.push('start_service')

  // Severity rules:
  //   - selected agent backend missing → hard (daemon starts but every
  //     reply fails — the "fake success" trap)
  //   - non-selected backend missing → soft (you'd only use it after
  //     `wechat-cc provider set`, currently irrelevant)
  //   - bun/git missing in source mode → soft (CLI source needs them)
  //   - bun/git missing in compiled-bundle → ok=true, the GUI hides them
  //     entirely (sidecar carries its own bun runtime, no git operations
  //     possible against a bundle anyway)
  //   - accounts/access missing → soft (daemon runs idle, fixable any
  //     time via setup)
  const checks = {
    bun: {
      // Bundle mode: report ok=true regardless of system bun, since the
      // sidecar doesn't depend on it. The GUI also filters this row by
      // `report.runtime`, so end-users never see it; ok=true is the safe
      // value if the row ever leaks through (e.g. JSON consumers).
      ok: isBundle ? true : !!bun,
      path: bun,
      ...(isBundle || bun ? {} : { severity: 'soft' as const, fix: { command: 'curl -fsSL https://bun.sh/install | bash' } }),
    },
    git: {
      ok: isBundle ? true : !!git,
      path: git,
      ...(isBundle || git ? {} : { severity: 'soft' as const }),
    },
    claude: {
      ok: !!claude, path: claude, version: claudeVersion, ...(claude ? { loggedIn: login('claude') } : {}),
      ...(claude ? {} : {
        severity: (claudeIsActive ? 'hard' : 'soft') as Severity,
        fix: { command: 'npm install -g @anthropic-ai/claude-code', link: 'https://docs.claude.com/en/docs/claude-code/install' },
      }),
    },
    codex: {
      ok: !!codex, path: codex, version: codexVersion, ...(codex ? { loggedIn: login('codex') } : {}),
      ...(codex ? {} : {
        severity: (codexIsActive ? 'hard' : 'soft') as Severity,
        fix: { link: 'https://github.com/openai/codex#installation' },
      }),
    },
    cursor: {
      ok: cursorOk,
      cliInstalled: cursorCli,
      apiKeySet: cursorProbe.apiKeySet,
      sdkInstalled: cursorProbe.sdkInstalled,
      ...(cursorOk ? {} : {
        severity: (cursorIsActive ? 'hard' : 'soft') as Severity,
        // 修法指向首选那条:装 Cursor CLI 再登录(订阅)。GUI 用户没法 export 环境变量、也没法往打包的 sidecar 里 bun add。
        fix: { action: '安装 Cursor CLI(cursor-agent),在终端里运行 cursor-agent login 登录', link: 'https://cursor.com/cli' },
      }),
    },
    grok: { ok: grokOk, path: grokPath, ...(grokOk ? {} : { severity: (agent.provider === 'grok' ? 'hard' : 'soft') as Severity,
      fix: { action: grokPath ? grokReason : EXECUTOR_FACTS.grok.setupHint, ...(grokPath ? { command: grokLoginCommand(deps.stateDir) } : {}) } }) },
    // agy:订阅版 Gemini(Antigravity CLI)。2026-10-13 起向导也列它;能用 = 二进制在(与 daemon 注册同一条)。
    agy: {
      ok: !!agyPath, path: agyPath,
      ...(agyPath ? {} : { severity: (agent.provider === 'agy' ? 'hard' : 'soft') as Severity, fix: { action: '安装 Antigravity CLI(agy)并在终端里登录一次' } }),
    },
    gemini: {
      ok: geminiOk,
      apiKeySet: geminiProbe.apiKeySet,
      sdkInstalled: geminiProbe.sdkInstalled,
      ...(geminiOk ? {} : {
        severity: (geminiIsActive ? 'hard' : 'soft') as Severity,
        // Fix hint picks the missing leg — env var or SDK install. When both
        // are missing we surface the env var first (operators reading the
        // doctor output left-to-right will fix that, then re-run to see
        // the SDK leg).
        fix: !geminiProbe.apiKeySet
          ? { action: 'export GEMINI_API_KEY=<your-key>  (or GOOGLE_API_KEY)' }
          : { command: 'bun add @google/genai' },
      }),
    },
    accounts: {
      ok: accounts.length > 0,
      count: accounts.length,
      items: accounts,
      ...(accounts.length > 0 ? {} : {
        severity: 'soft' as const,
        fix: { action: '点上方「绑定微信」扫码' },
      }),
    },
    access: {
      ok: access.dmPolicy === 'allowlist' && access.allowFrom.length > 0,
      dmPolicy: access.dmPolicy,
      allowFromCount: access.allowFrom.length,
      ...(Array.isArray(access.admins) ? { admins: access.admins } : {}),
      ...(access.dmPolicy === 'allowlist' && access.allowFrom.length > 0 ? {} : {
        severity: 'soft' as const,
        fix: { action: '扫码绑定后会自动加入' },
      }),
    },
    adminsBootstrap: (() => {
      const adminsMissing = access.allowFrom.length > 0 && (!access.admins || access.admins.length === 0)
      if (!adminsMissing) return { ok: true }
      return {
        ok: false,
        severity: 'soft' as const,
        fix: {
          action: `⚠️ access.json 有 allowFrom 但 admins 为空——owner 会落到 guest 档(工具全被拒)。把你的 user_id 加进 admins: ["${access.allowFrom[0]}"]`,
        },
      }
    })(),
    provider: {
      // Cursor and Gemini's "backend ready" check is SDK+key, not a PATH
      // binary — fall through to their respective Ok when the active provider
      // is cursor/gemini so the gate aligns with what bootstrap will register.
      ok: agent.provider === 'grok' ? grokOk : cursorIsActive ? cursorOk : geminiIsActive ? geminiOk : agent.provider === 'openai' ? openaiOk : !!providerBinary,
      provider: agent.provider,
      ...(selectedModel ? { model: selectedModel } : {}),
      binaryPath: providerBinary,
      ...((agent.provider === 'grok' ? grokOk : cursorIsActive ? cursorOk : geminiIsActive ? geminiOk : agent.provider === 'openai' ? openaiOk : !!providerBinary) ? {} : {
        severity: 'hard' as const,
        fix: agent.provider === 'grok'
          ? { action: grokPath ? grokReason : EXECUTOR_FACTS.grok.setupHint }
          : agent.provider === 'codex'
          ? { link: 'https://github.com/openai/codex#installation' }
          : agent.provider === 'agy'
            ? { action: '安装 Antigravity CLI(agy)并在终端里登录一次' }
          : agent.provider === 'openai'
            ? { action: '在设置的「模型与后端」里填好接口地址和模型' }
          : agent.provider === 'cursor'
            ? { action: '安装 Cursor CLI(cursor-agent),在终端里运行 cursor-agent login 登录', link: 'https://cursor.com/cli' }
            : agent.provider === 'gemini'
              ? (!geminiProbe.apiKeySet
                  ? { action: 'export GEMINI_API_KEY=<your-key>  (or GOOGLE_API_KEY)' }
                  : { command: 'bun add @google/genai' })
              : { command: 'npm install -g @anthropic-ai/claude-code', link: 'https://docs.claude.com/en/docs/claude-code/install' },
      }),
    },
    daemon,
    service,
  }

  // ready formula: same shape source/bundle, but bun/git slots auto-eval
  // to true in bundle mode (see checks construction above), so this stays
  // the single expression of "all green."
  return {
    ready: checks.bun.ok
      && checks.git.ok
      && checks.accounts.ok
      && checks.access.ok
      && checks.provider.ok
      && daemon.alive,
    stateDir: deps.stateDir,
    // 桌面只用它判断这台是不是手。直连时没有主脑 ID，也不把地址和密钥带出去。
    ...(isConfiguredHand(agent) ? { hand: agent.yi_brain?.relay ? { brain: agent.yi_brain.relay.hubDaemonId } : {} } : {}),
    runtime,
    wslDetected,
    checks,
    userNames: deps.readUserNames(),
    expiredBots: deps.readExpiredBots(),
    heartbeats: deps.readHeartbeats ? deps.readHeartbeats() : {},
    nextActions,
    ...(deps.terminalHooks ? { terminalHooks: deps.terminalHooks(codexVersion) } : {}),
    // 开发期检查:打包版用户没有这些仓库,连扫都不该扫。
    ...(!isBundle && deps.scanSatellites ? { satelliteRepos: deps.scanSatellites() } : {}),
  }
}

export function setupStatus(deps: Pick<DoctorDeps, 'stateDir' | 'readAccounts' | 'readAccess' | 'readAgentConfig' | 'daemon' | 'service'>) {
  const accounts = deps.readAccounts()
  const access = deps.readAccess()
  const agent = deps.readAgentConfig()
  return {
    stateDir: deps.stateDir,
    bound: accounts.length > 0,
    accounts,
    access,
    provider: agent.provider,
    ...(agent.model ? { model: agent.model } : {}),
    daemon: deps.daemon(),
    service: deps.service(),
  }
}

export interface ServiceStatusReport {
  installed: boolean
  alive: boolean
  pid: number | null
  state: 'missing' | 'running' | 'stale' | 'stopped'
}

// Cross 4 truth states based on (installed, alive, pid):
//   missing  — service unit/plist/task not registered (ALL platforms agree)
//   running  — daemon alive (regardless of whether registered as service —
//              foreground `bun cli.ts run` still reports running here)
//   stale    — pid file exists but process dead (crashed without cleanup)
//   stopped  — service installed, no pid (ready for `service start`)
export function serviceStatus(deps: { daemon: () => DaemonSnapshot; service: () => ServiceSnapshot }): ServiceStatusReport {
  const daemon = deps.daemon()
  const service = deps.service()
  let state: ServiceStatusReport['state']
  if (daemon.alive) state = 'running'
  else if (daemon.pid !== null) state = 'stale'
  else if (service.installed) state = 'stopped'
  else state = 'missing'
  return { installed: service.installed, alive: daemon.alive, pid: daemon.pid, state }
}

/**
 * Real-environment cursor probe used by `defaultDoctorDeps`. Reports whether
 * CURSOR_API_KEY is exported and whether `@cursor/sdk` resolves from
 * node_modules — the two conditions bootstrap checks before registering the
 * cursor provider. Uses `createRequire` so resolution works both under
 * `bun cli.ts` (ESM) and the compiled-bundle sidecar.
 */
/**
 * 本机看 claude / codex 有没有登录过 —— 只看凭据在不在(不读内容、不带 -w、不联网)。任一种登录方式都算:
 *   claude:环境变量里的 key / token、Bedrock / Vertex、`~/.claude/.credentials.json`、settings 里的 apiKeyHelper、
 *           macOS 钥匙串条目「Claude Code-credentials」(只查条目在不在,不取密码,不会弹授权框);
 *   codex:OPENAI_API_KEY / CODEX_API_KEY、`$CODEX_HOME/auth.json`(缺省 ~/.codex)。
 * 出错 ⇒ null(判断不了),向导照常放行,只是不提示。
 */
export function defaultProbeLogin(cli: 'claude' | 'codex', env: NodeJS.ProcessEnv = process.env, home = homedir(), platform = osPlatform(),
  keychainHas: (service: string) => boolean = service => spawnSync('security', ['find-generic-password', '-s', service], { stdio: 'ignore', timeout: 3000, windowsHide: true }).status === 0): boolean | null {
  try {
    const set = (k: string) => !!env[k]?.trim()
    if (cli === 'codex') {
      if (set('OPENAI_API_KEY') || set('CODEX_API_KEY')) return true
      return existsSync(join(env.CODEX_HOME?.trim() || join(home, '.codex'), 'auth.json'))
    }
    if (['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX'].some(set)) return true
    const dir = env.CLAUDE_CONFIG_DIR?.trim() || join(home, '.claude')
    if (existsSync(join(dir, '.credentials.json'))) return true
    try { if (typeof readJsonFile<{ apiKeyHelper?: unknown }>(join(dir, 'settings.json'))?.apiKeyHelper === 'string') return true } catch { /* 没有 / 坏了:不算 */ }
    if (platform === 'darwin' && keychainHas('Claude Code-credentials')) return true
    return false
  } catch { return null }
}

export function defaultProbeCursor(): { apiKeySet: boolean; sdkInstalled: boolean } {
  const apiKeySet = !!cursorSdkFallback({}, process.env).key
  let sdkInstalled = false
  try {
    createRequire(import.meta.url).resolve('@cursor/sdk')
    sdkInstalled = true
  } catch { /* @cursor/sdk not installed — operators can `bun add @cursor/sdk` */ }
  return { apiKeySet, sdkInstalled }
}

/**
 * Real-environment gemini probe used by `defaultDoctorDeps`. Reports whether
 * GEMINI_API_KEY (or GOOGLE_API_KEY) is exported and whether `@google/genai`
 * resolves from node_modules — the two conditions bootstrap checks before
 * registering the gemini provider. Uses `createRequire` so resolution works
 * both under `bun cli.ts` (ESM) and the compiled-bundle sidecar.
 */
export function defaultProbeGemini(): { apiKeySet: boolean; sdkInstalled: boolean } {
  const apiKeySet = !!executorCredential('gemini', process.env)
  let sdkInstalled = false
  try {
    createRequire(import.meta.url).resolve('@google/genai')
    sdkInstalled = true
  } catch { /* @google/genai not installed — operators can `bun add @google/genai` */ }
  return { apiKeySet, sdkInstalled }
}

/**
 * 真实的卫星仓库扫描 —— `plugins/` 相对仓库根定位,git 用 spawnSync 短超时跑。
 * 从不 fetch(见 satellite-repos.ts 的取舍说明),所以离线也是秒回。
 */
export function defaultScanSatellites(): SatelliteRepo[] {
  const repoRoot = compiledRepoRoot() ?? join(dirname(fileURLToPath(import.meta.url)), '..', '..')
  return scanSatelliteRepos({
    pluginsDir: join(repoRoot, 'plugins'),
    readdir: (dir) => readdirSync(dir),
    realpath: (p) => { try { return realpathSync(p) } catch { return null } },
    git: (cwd, args) => {
      try {
        const r = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 3000, windowsHide: true })
        if (r.status !== 0 || typeof r.stdout !== 'string') return null
        const out = r.stdout.trim()
        return out === '' ? null : out
      } catch { return null }
    },
  })
}

export function defaultDoctorDeps(stateDir = STATE_DIR): DoctorDeps {
  return {
    stateDir,
    terminalHooks: version => readTerminalHooks({ ...defaultTerminalHooksDeps(), codexVersion: () => version, evidenceFile: join(stateDir, 'codex-hook-evidence.json') }),
    findOnPath,
    findCodex: () => findCodexBinary(),
    probeBinaryVersion,
    probeLogin: cli => defaultProbeLogin(cli),
    probeCursor: defaultProbeCursor,
    probeGemini: defaultProbeGemini,
    readAccounts: () => readAccounts(stateDir),
    readAccess: () => readAccess(stateDir),
    readAgentConfig: () => loadAgentConfig(stateDir),
    readUserNames: () => readUserNames(stateDir),
    readExpiredBots: () => readExpiredBots(stateDir),
    readHeartbeats: () => readHeartbeats(stateDir),
    daemon: () => readDaemon(stateDir),
    service: () => defaultServiceSnapshot(stateDir),
    runtime: isCompiledBundle() ? 'compiled-bundle' : 'source',
    platform: osPlatform(),
    scanSatellites: defaultScanSatellites,
  }
}

// Resolve the service plan the way cli.ts service handler does — reusing
// the compiled-mode detection so the GUI doctor agrees with what the
// install path would write. Compiled binaries: ExecStart points at the
// bundle's wechat-cc-cli, cwd = its directory. Source mode: cwd = the
// repo root containing cli.ts.
export function defaultServiceSnapshot(stateDir: string): ServiceSnapshot {
  const repoRoot = compiledRepoRoot() ?? dirname(fileURLToPath(import.meta.url))
  const binaryPath = compiledBinaryPath() ?? undefined
  const appBinaryPath = appMainBinaryPath() ?? undefined
  const config = loadAgentConfig(stateDir)
  const plan = buildServicePlan({
    cwd: repoRoot,
    dangerouslySkipPermissions: config.dangerouslySkipPermissions,
    autoStart: config.autoStart,
    ...(binaryPath ? { binaryPath } : {}),
    ...(appBinaryPath ? { appBinaryPath } : {}),
  })
  return { installed: isServiceInstalled(plan), kind: plan.kind }
}

export function readExpiredBots(stateDir: string): ExpiredBotEntry[] {
  // PR7 migrated session state from session-state.json to the SQLite
  // session_state table (the JSON is now session-state.json.migrated).
  // Read from SQLite via SessionStateStore — the same store the passive
  // poll loop (transport.ts errcode=-14) and the connection probe write to.
  let db: ReturnType<typeof openWechatDb> | undefined
  try {
    // Only report expiry for currently-bound accounts. Re-scanning supersedes
    // the old account dir (renamed `.superseded.`) but leaves its session_state
    // row behind — an orphan. Likewise `account remove` may race the cleanup.
    // An orphan must NOT inflate the dashboard's expiredCount, or the hero
    // stays `taken_over` even though the live account is connected. Mirrors
    // readAccounts/readHeartbeats, which already skip superseded dirs.
    const liveIds = new Set(readAccounts(stateDir).map(a => a.id))
    db = openWechatDb(stateDir)
    const rows = makeSessionStateStore(db).listExpired()
    return rows.filter(r => liveIds.has(r.id)).map(r => ({
      // r.id is the account dir id (account.id) — the dashboard's
      // expiredById lookup uses item.id (=account.id) as the key, so
      // botId MUST carry account.id here (not the @im.bot botId field).
      botId: r.id,
      firstSeenExpiredAt: r.first_seen_expired_at,
      ...(r.last_reason ? { lastReason: r.last_reason } : {}),
    }))
    // listExpired() already returns rows ORDER BY first_seen_expired_at ASC
  } catch {
    return []
  } finally {
    try { db?.close() } catch { /* best-effort */ }
  }
}

export function readUserNames(stateDir: string): Record<string, string> {
  // PR5 (Task 22): user_names.json was deprecated in favor of the
  // conversations table's last_user_name column (Task 21 renamed the
  // legacy file to .migrated). Source the dashboard's name lookup from
  // the same SQLite table the daemon writes to so freshly-installed
  // installations populate as soon as the first inbound message lands.
  let db: ReturnType<typeof openWechatDb> | undefined
  try {
    db = openWechatDb(stateDir)
    const store = makeConversationStore(db)
    const out: Record<string, string> = {}
    for (const chatId of Object.keys(store.all())) {
      const id = store.getIdentity(chatId)
      if (id?.last_user_name) out[chatId] = id.last_user_name
    }
    return out
  } catch {
    return {}
  } finally {
    try { db?.close() } catch { /* best-effort */ }
  }
}

/**
 * Read the last successful getUpdates timestamp for each bound account from
 * the SQLite db. Opens and CLOSES the db (Windows EBUSY: daemon is the writer,
 * CLI path must close immediately after reading). Returns {} on any error.
 */
export function readHeartbeats(stateDir: string): Record<string, string | null> {
  let db: ReturnType<typeof openWechatDb> | undefined
  try {
    const accounts = readAccounts(stateDir)
    if (accounts.length === 0) return {}
    db = openWechatDb(stateDir)
    const store = makeHeartbeatStore(db)
    const out: Record<string, string | null> = {}
    for (const account of accounts) {
      out[account.id] = store.lastOk(account.id)
    }
    return out
  } catch {
    return {}
  } finally {
    try { db?.close() } catch { /* best-effort */ }
  }
}

export function readAccounts(stateDir: string): BoundAccount[] {
  const dir = join(stateDir, 'accounts')
  if (!existsSync(dir)) return []
  const out: BoundAccount[] = []
  for (const id of safeReaddir(dir)) {
    // v0.5.6 — skip dedupe-archived dirs (`<botId>.superseded.<iso>`).
    // The dashboard reads doctor output for the bound-accounts table,
    // so excluding here is what makes superseded bots disappear from
    // the user's view without losing the audit trail on disk.
    if (id.includes('.superseded.')) continue
    try {
      const account = readJsonFile(join(dir, id, 'account.json')) as {
        botId?: string
        userId?: string
        baseUrl?: string
      }
      out.push({
        id,
        botId: account.botId ?? id,
        userId: account.userId ?? '',
        baseUrl: account.baseUrl ?? '',
      })
    } catch {}
  }
  return out
}

export function readAccess(stateDir: string): AccessSnapshot {
  try {
    const parsed = readJsonFile(join(stateDir, 'access.json')) as Partial<AccessSnapshot>
    return {
      dmPolicy: parsed.dmPolicy === 'disabled' ? 'disabled' : 'allowlist',
      allowFrom: Array.isArray(parsed.allowFrom) ? parsed.allowFrom : [],
      ...(Array.isArray(parsed.admins) ? { admins: parsed.admins } : {}),
    }
  } catch {
    return { dmPolicy: 'allowlist', allowFrom: [] }
  }
}

export function readDaemon(stateDir: string): DaemonSnapshot {
  try {
    const pid = Number(readFileSync(join(stateDir, 'server.pid'), 'utf8').trim())
    if (!Number.isFinite(pid) || pid <= 0) return { alive: false, pid: null }
    try {
      process.kill(pid, 0)
      // Daemon is alive — try to read internal-api-info.json for health-probe
      const internal_api = readInternalApiInfo(stateDir)
      return { alive: true, pid, ...(internal_api ? { internal_api } : {}) }
    } catch {
      return { alive: false, pid }
    }
  } catch {
    return { alive: false, pid: null }
  }
}

/**
 * Read `<stateDir>/internal-api-info.json` and extract the port + token-file
 * path. Returns null if the file is absent, malformed, or missing required
 * fields — callers treat null as "info not available".
 */
function readInternalApiInfo(stateDir: string): { port: number; token_file_path: string } | null {
  try {
    const raw = readFileSync(join(stateDir, 'internal-api-info.json'), 'utf8')
    const info = JSON.parse(raw) as { baseUrl?: string; tokenFilePath?: string }
    if (typeof info.baseUrl !== 'string' || typeof info.tokenFilePath !== 'string') return null
    const match = /\:(\d+)$/.exec(info.baseUrl.replace(/\/$/, ''))
    if (!match) return null
    const port = Number(match[1])
    if (!Number.isFinite(port) || port <= 0 || port > 65535) return null
    return { port, token_file_path: info.tokenFilePath }
  } catch {
    return null
  }
}

/**
 * Probe the running daemon's /v1/health for outbound link state and return
 * the human warning line for `doctor` output — or null when there is
 * nothing to warn about (ok/unknown/unreachable: doctor only speaks on
 * anomalies). Never throws; a dead daemon or fetch error is null.
 */
export async function probeOutboundWarning(
  daemon: DaemonSnapshot,
  fetchFn: typeof fetch = fetch,
  readToken: (path: string) => string | null = (p) => { try { return readFileSync(p, 'utf8').trim() } catch { return null } },
): Promise<string | null> {
  if (!daemon.alive || !daemon.internal_api) return null
  const token = readToken(daemon.internal_api.token_file_path)
  if (!token) return null
  try {
    const res = await fetchFn(`http://127.0.0.1:${daemon.internal_api.port}/v1/health`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(3000),
    })
    if (!res.ok) return null
    const body = await res.json() as { outbound?: { state?: string; consecutive_failures?: number; last_error?: string | null } }
    const ob = body.outbound
    if (!ob || ob.state !== 'degraded') return null
    return `⚠️ 外发链路故障（连续 ${ob.consecutive_failures ?? '?'} 次失败，最近错误 ${ob.last_error ?? '未知'}）。多为微信端会话闲置过期——给 bot 随便发条消息即可恢复；恢复后积压的提醒会自动补投。`
  } catch {
    return null
  }
}

/** /v1/health 的 screen_access(2026-12-08,设置时权限):daemon 只读缓存给的,从不弹框。 */
export interface ScreenAccessWire { state?: string; runtime?: string; settings_url?: string; hint?: string }

/**
 * 屏幕录制那几行:没允许 ⇒ 一句白话 + 系统设置的链接;源码版 ⇒ 提示权限会记在 bun 上。允许了 / 非 macOS ⇒ 不说话。
 */
export function screenAccessLines(sa: ScreenAccessWire | undefined): string[] {
  if (!sa || !sa.hint) return []
  if (sa.runtime === 'source') return [`ℹ️ ${sa.hint}`]
  if (sa.state === 'pending' || sa.state === 'denied') {
    return [`⚠️ ${sa.hint}${sa.settings_url ? `\n   打开设置:open "${sa.settings_url}"` : ''}\n   或者在这台电脑屏幕前运行 wechat-cc permissions request`]
  }
  return []
}

/**
 * 文件访问(macOS TCC,2026-09-04)。问的是 **daemon 进程**的视角 —— 权限记在
 * 责任进程上,终端里的 CLI 能读不代表 daemon 能读;daemon 没跑就在本进程探一次,
 * 并标明这只是 CLI 的视角。只在有问题时开口,和 outbound 一样。
 */
export async function probeFsAccessWarning(
  daemon: DaemonSnapshot,
  fetchFn: typeof fetch = fetch,
  readToken: (path: string) => string | null = (p) => { try { return readFileSync(p, 'utf8').trim() } catch { return null } },
  localProbe: () => { anyDenied: boolean; hint: string } = () => { const r = probeFsAccess(); return { anyDenied: r.anyDenied, hint: describeFsAccess(r) } },
): Promise<string | null> {
  if (daemon.alive && daemon.internal_api) {
    const token = readToken(daemon.internal_api.token_file_path)
    if (token) {
      try {
        const res = await fetchFn(`http://127.0.0.1:${daemon.internal_api.port}/v1/health`, {
          headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(3000),
        })
        if (res.ok) {
          const body = await res.json() as { fs_access?: { any_denied?: boolean; hint?: string; full_disk_access?: boolean | null; fda_hint?: string }; screen_access?: ScreenAccessWire }
          if (body.fs_access) {
            const lines = [
              ...(body.fs_access.any_denied ? [`⚠️ ${body.fs_access.hint}`] : []),
              // 没有完全磁盘访问 ⇒ 后台微信记录同步暂停(否则每次重启都弹「访问其他 App 的数据」)。
              ...(body.fs_access.full_disk_access === false && body.fs_access.fda_hint ? [`⚠️ ${body.fs_access.fda_hint}`] : []),
              ...screenAccessLines(body.screen_access),
            ]
            return lines.length > 0 ? lines.join('\n') : null
          }
        }
      } catch { /* 落到本地探 */ }
    }
  }
  const local = localProbe()
  return local.anyDenied ? `⚠️ ${local.hint}(这是终端里 CLI 的视角;daemon 没在跑,它自己的权限要等它起来再看)` : null
}

function safeReaddir(path: string): string[] {
  try { return readdirSync(path) } catch { return [] }
}

export function printDoctor(report: DoctorReport): void {
  console.log(report.ready ? 'wechat-cc: ready' : 'wechat-cc: needs attention')
  console.log(`runtime: ${report.runtime}`)
  console.log(`state: ${report.stateDir}`)
  // Bundle mode owns its own bun runtime; printing "bun: ok (some path)"
  // would invite confusion ("which bun?"). Skip these two rows entirely.
  if (report.runtime === 'source') {
    console.log(`bun: ${fmt(report.checks.bun)}`)
    console.log(`git: ${fmt(report.checks.git)}`)
  }
  for (const r of report.satelliteRepos ?? []) {
    console.log(`卫星仓库 ${r.name} (${r.path}): ${r.branch} 有 ${r.ahead} 条未推提交 — 主仓库不会提醒你,记得 git -C ${r.path} push`)
  }
  console.log(`claude: ${fmtWithVersion(report.checks.claude)}`)
  console.log(`codex: ${fmtWithVersion(report.checks.codex)}`)
  const codexTrust = report.terminalHooks?.find(s => s.source === 'codex')?.trust
  if (codexTrust) console.log(codexTrustMessage(codexTrust))
  console.log(`cursor: ${fmtCursor(report.checks.cursor)}`)
  console.log(`gemini: ${fmtCursor(report.checks.gemini)}`)
  console.log(`provider: ${report.checks.provider.provider}${report.checks.provider.model ? ` (${report.checks.provider.model})` : ''}`)
  console.log(`accounts: ${report.checks.accounts.count}`)
  console.log(`access: ${report.checks.access.dmPolicy}, allowed=${report.checks.access.allowFromCount}`)
  if (!report.checks.adminsBootstrap.ok && report.checks.adminsBootstrap.fix?.action) {
    console.log(report.checks.adminsBootstrap.fix.action)
  }
  console.log(`service: ${report.checks.service.installed ? `installed (${report.checks.service.kind})` : 'missing'}`)
  console.log(`daemon: ${report.checks.daemon.alive ? `running pid=${report.checks.daemon.pid}` : report.checks.daemon.pid ? `stale pid=${report.checks.daemon.pid}` : 'stopped'}`)
  if (report.wslDetected) console.log('wsl: detected (Windows-native Claude only — WSL integration on roadmap)')
  if (report.nextActions.length) console.log(`next: ${report.nextActions.join(', ')}`)
}

function fmt(c: { ok: boolean; path: string | null }): string {
  return c.ok ? `ok (${c.path})` : 'missing'
}

function fmtWithVersion(c: { ok: boolean; path: string | null; version: string | null }): string {
  if (!c.ok) return 'missing'
  return c.version ? `ok (${c.path}, ${c.version})` : `ok (${c.path})`
}

// Cursor's status line shows which leg is missing so operators can spot
// "API key set but SDK not installed" without parsing JSON. The 4 states
// collapse to: ok / missing api key / missing sdk / missing api key + sdk.
function fmtCursor(c: { ok: boolean; apiKeySet: boolean; sdkInstalled: boolean }): string {
  if (c.ok) return 'ok'
  const missing: string[] = []
  if (!c.apiKeySet) missing.push('api key')
  if (!c.sdkInstalled) missing.push('sdk')
  return `missing ${missing.join(' + ')}`
}
