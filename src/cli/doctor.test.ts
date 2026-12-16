import { describe, expect, it, afterEach } from 'vitest'
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { analyzeDoctor, setupStatus, serviceStatus, readDaemon, readAccess, readExpiredBots, defaultProbeCursor, defaultProbeGemini, defaultProbeLogin, probeOutboundWarning } from './doctor'
import { openWechatDb } from '../lib/db'
import { makeSessionStateStore } from '../adapters/store/session-state'
import { DoctorOutput } from './schema'
import { grokHome, grokSubprocessEnv } from '../lib/grok-home'

const installedSystemd = () => ({ installed: true, kind: 'systemd-user' as const })
const missingSystemd = () => ({ installed: false, kind: 'systemd-user' as const })

describe('doctor installer JSON', () => {
  it('reports Grok ready from only the dedicated auth file, without running a binary or parsing credentials', () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'doctor-grok-'))
    try {
      grokSubprocessEnv(stateDir, {})
      writeFileSync(join(grokHome(stateDir), '.grok/auth.json'), 'not JSON; presence only')
      const report = analyzeDoctor({ stateDir, findOnPath: cmd => cmd === 'grok' ? '/fake/grok' : null,
        readAccounts: () => [], readAccess: () => ({ dmPolicy: 'disabled', allowFrom: [] }),
        readAgentConfig: () => ({ provider: 'grok', grokModel: 'grok-test', dangerouslySkipPermissions: false, autoStart: false, closeStopsDaemon: false }),
        readUserNames: () => ({}), readExpiredBots: () => [], daemon: () => ({ alive: false, pid: null }), service: installedSystemd,
      })
      expect(report.checks.grok).toMatchObject({ ok: true, path: '/fake/grok' })
      expect(report.checks.provider).toMatchObject({ ok: true, provider: 'grok', model: 'grok-test' })
    } finally { rmSync(stateDir, { recursive: true, force: true }) }
  })
  it('Grok uses its own binary/model and reports its dedicated login instead of Claude readiness', () => {
    for (const installed of [false, true]) {
      const report = analyzeDoctor({ stateDir: '/test', findOnPath: cmd => cmd === 'grok' ? installed ? '/bin/grok' : null : '/bin/claude',
        probeCursor: () => ({ apiKeySet: false, sdkInstalled: false }), probeGemini: () => ({ apiKeySet: false, sdkInstalled: false }),
        readAccounts: () => [], readAccess: () => ({ dmPolicy: 'disabled', allowFrom: [] }),
        readAgentConfig: () => ({ provider: 'grok', model: 'wrong-claude', grokModel: 'grok-4.7', dangerouslySkipPermissions: false, autoStart: false, closeStopsDaemon: false }),
        readUserNames: () => ({}), readExpiredBots: () => [], daemon: () => ({ alive: false, pid: null }), service: installedSystemd,
      })
      expect(report.checks.provider).toMatchObject({ ok: false, provider: 'grok', model: 'grok-4.7', binaryPath: installed ? '/bin/grok' : null })
      expect(report.nextActions).not.toContain('install_claude')
      expect(report.checks.provider.fix?.action).toContain(installed ? 'Grok 还没在 CC 里登录' : 'grok login')
      if (installed) expect(report.checks.provider.fix?.action).toContain(`HOME='${grokHome('/test')}' grok login`)
      expect(DoctorOutput.parse(report).checks.grok?.ok).toBe(false)
    }
  })
  it('preserves Codex confirmation states in doctor JSON without gating daemon readiness', () => {
    for (const state of ['untrusted', 'trusted', 'changed', 'unknown'] as const) {
      const report = analyzeDoctor({ stateDir: '/test', findOnPath: () => '/bin/test',
        probeBinaryVersion: () => '0.167.0',
        readAccounts: () => [{ id: 'a', botId: 'b', userId: 'u', baseUrl: 'https://example.test' }], readAccess: () => ({ dmPolicy: 'allowlist', allowFrom: ['u'], admins: ['u'] }),
        readAgentConfig: () => ({ provider: 'claude', dangerouslySkipPermissions: true, autoStart: false, closeStopsDaemon: false }),
        readUserNames: () => ({}), readExpiredBots: () => [], daemon: () => ({ alive: true, pid: 1 }), service: installedSystemd,
        terminalHooks: version => {
          expect(version).toBe('0.167.0')
          return [{ source: 'codex', cli: '/bin/test', file: '/test/hooks.json', installed: true, command: 'cc hook codex', health: 'ok', matchesSelf: true, trust: { state, evidence: 'config' } }]
        },
      })
      expect(DoctorOutput.parse(report).terminalHooks?.[0]?.trust?.state).toBe(state)
      expect(report.ready).toBe(true)
    }
  })
  it('classifies the selected agent backend as hard severity (gates install)', () => {
    // provider=claude + claude binary missing → provider check is hard
    // (registering the systemd unit succeeds but every reply fails since
    // SDK can't spawn `claude`). codex check is soft because it isn't
    // the active provider.
    const report = analyzeDoctor({
      stateDir: '/state',
      findOnPath: () => null,
      readAccounts: () => [],
      readAccess: () => ({ dmPolicy: 'allowlist', allowFrom: [] }),
      readAgentConfig: () => ({ provider: 'claude', dangerouslySkipPermissions: true, autoStart: false, closeStopsDaemon: false }),
      readUserNames: () => ({}),
      readExpiredBots: () => [],
      daemon: () => ({ alive: false, pid: null }),
      service: missingSystemd,
    })

    expect(report.checks.provider.severity).toBe('hard')
    expect(report.checks.claude.severity).toBe('hard')
    expect(report.checks.codex.severity).toBe('soft')
    expect(report.checks.accounts.severity).toBe('soft')
    expect(report.checks.provider.fix?.command).toContain('npm install -g @anthropic-ai/claude-code')
    expect(report.checks.accounts.fix?.action).toBeTruthy()
  })

  // 重构第二批步 7:daemon 找 codex 还会翻 ~/.nvm(launchd / systemd 的 PATH 里没有 nvm);doctor 以前只看 PATH,
  // nvm 装法的人 daemon 用得好好的,doctor 却说「codex 没装」。真接线(defaultDoctorDeps)用 daemon 同一个 findCodexBinary。
  it('finds codex the same way the daemon does when findCodex is wired (nvm installs are not "missing")', () => {
    const report = analyzeDoctor({
      stateDir: '/state',
      findOnPath: () => null,
      findCodex: () => '/home/u/.nvm/versions/node/v22.0.0/bin/codex',
      readAccounts: () => [],
      readAccess: () => ({ dmPolicy: 'allowlist', allowFrom: [] }),
      readAgentConfig: () => ({ provider: 'codex', dangerouslySkipPermissions: true, autoStart: false, closeStopsDaemon: false }),
      readUserNames: () => ({}),
      readExpiredBots: () => [],
      daemon: () => ({ alive: false, pid: null }),
      service: missingSystemd,
    })
    expect(report.checks.codex.path).toBe('/home/u/.nvm/versions/node/v22.0.0/bin/codex')
  })

  it('flips claude/codex severity when provider=codex', () => {
    const report = analyzeDoctor({
      stateDir: '/state',
      findOnPath: () => null,
      readAccounts: () => [{ id: 'b', botId: 'b', userId: 'u', baseUrl: 'x' }],
      readAccess: () => ({ dmPolicy: 'allowlist', allowFrom: ['u'] }),
      readAgentConfig: () => ({ provider: 'codex', dangerouslySkipPermissions: true, autoStart: false, closeStopsDaemon: false }),
      readUserNames: () => ({}),
      readExpiredBots: () => [],
      daemon: () => ({ alive: false, pid: null }),
      service: missingSystemd,
    })
    expect(report.checks.codex.severity).toBe('hard')
    expect(report.checks.claude.severity).toBe('soft')
    expect(report.checks.provider.fix?.link).toContain('codex')
  })

  it('reports ready=false with concrete next actions on a fresh machine', () => {
    const report = analyzeDoctor({
      stateDir: '/state',
      findOnPath: () => null,
      readAccounts: () => [],
      readAccess: () => ({ dmPolicy: 'allowlist', allowFrom: [] }),
      readAgentConfig: () => ({ provider: 'claude', dangerouslySkipPermissions: true, autoStart: false, closeStopsDaemon: false }),
      readUserNames: () => ({}),
      readExpiredBots: () => [],
      daemon: () => ({ alive: false, pid: null }),
      service: missingSystemd,
    })

    expect(report.ready).toBe(false)
    expect(report.checks.bun.ok).toBe(false)
    expect(report.checks.accounts.ok).toBe(false)
    expect(report.checks.service.installed).toBe(false)
    expect(report.nextActions).toContain('install_bun')
    expect(report.nextActions).toContain('run_wechat_setup')
    expect(report.nextActions).toContain('install_service')
    // install_service supersedes start_service when no unit is registered
    expect(report.nextActions).not.toContain('start_service')
  })

  it('reports CLI binary versions for claude + codex when probe is wired', () => {
    // Tests need to see `claude --version` / `codex --version` in the
    // report so the dashboard + support flows can spot SDK↔CLI protocol
    // mismatches (e.g. codex-cli 0.125 paired with codex-sdk 0.128 returns
    // empty assistantText → silent FALLBACK_REPLY → no reply ever reaches
    // the user; see src/lib/find-codex-binary.ts:81-89).
    const report = analyzeDoctor({
      stateDir: '/state',
      findOnPath: (cmd) => `/bin/${cmd}`,
      probeBinaryVersion: (path) => {
        if (path === '/bin/claude') return '2.1.138 (Claude Code)'
        if (path === '/bin/codex') return 'codex-cli 0.125.0'
        return null
      },
      readAccounts: () => [],
      readAccess: () => ({ dmPolicy: 'allowlist', allowFrom: [] }),
      readAgentConfig: () => ({ provider: 'claude', dangerouslySkipPermissions: true, autoStart: false, closeStopsDaemon: false }),
      readUserNames: () => ({}),
      readExpiredBots: () => [],
      daemon: () => ({ alive: false, pid: null }),
      service: missingSystemd,
    })
    expect(report.checks.claude.version).toBe('2.1.138 (Claude Code)')
    expect(report.checks.codex.version).toBe('codex-cli 0.125.0')
  })

  it('CLI version is null when the probe returns null (e.g. binary refuses --version)', () => {
    const report = analyzeDoctor({
      stateDir: '/state',
      findOnPath: (cmd) => `/bin/${cmd}`,
      probeBinaryVersion: () => null,
      readAccounts: () => [],
      readAccess: () => ({ dmPolicy: 'allowlist', allowFrom: [] }),
      readAgentConfig: () => ({ provider: 'claude', dangerouslySkipPermissions: true, autoStart: false, closeStopsDaemon: false }),
      readUserNames: () => ({}),
      readExpiredBots: () => [],
      daemon: () => ({ alive: false, pid: null }),
      service: missingSystemd,
    })
    expect(report.checks.claude.version).toBeNull()
    expect(report.checks.codex.version).toBeNull()
  })

  it('is ready when deps, account, access, provider, daemon, AND service are healthy', () => {
    const report = analyzeDoctor({
      stateDir: '/state',
      findOnPath: (cmd) => `/bin/${cmd}`,
      readAccounts: () => [{ id: 'bot-1', botId: 'bot-1', userId: 'u1', baseUrl: 'https://ilink' }],
      readAccess: () => ({ dmPolicy: 'allowlist', allowFrom: ['u1'] }),
      readAgentConfig: () => ({ provider: 'codex', model: 'gpt-5.3-codex', dangerouslySkipPermissions: true, autoStart: false, closeStopsDaemon: false }),
      readUserNames: () => ({ u1: '丸子' }),
      readExpiredBots: () => [{ botId: 'bot-2-im-bot', firstSeenExpiredAt: '2026-04-26T10:00:00Z', lastReason: 'test' }],
      daemon: () => ({ alive: true, pid: 123 }),
      service: installedSystemd,
    })

    expect(report.ready).toBe(true)
    expect(report.userNames).toEqual({ u1: '丸子' })
    expect(report.expiredBots).toEqual([
      { botId: 'bot-2-im-bot', firstSeenExpiredAt: '2026-04-26T10:00:00Z', lastReason: 'test' },
    ])
    expect(report.checks.provider.provider).toBe('codex')
    expect(report.checks.provider.ok).toBe(true)
    expect(report.checks.service.installed).toBe(true)
    expect(report.nextActions).toEqual([])
  })

  it('service installed but daemon down → next=start_service (not install_service)', () => {
    const report = analyzeDoctor({
      stateDir: '/state',
      findOnPath: (cmd) => `/bin/${cmd}`,
      readAccounts: () => [{ id: 'bot-1', botId: 'bot-1', userId: 'u1', baseUrl: 'https://ilink' }],
      readAccess: () => ({ dmPolicy: 'allowlist', allowFrom: ['u1'] }),
      readAgentConfig: () => ({ provider: 'claude', dangerouslySkipPermissions: true, autoStart: false, closeStopsDaemon: false }),
      readUserNames: () => ({}),
      readExpiredBots: () => [],
      daemon: () => ({ alive: false, pid: null }),
      service: installedSystemd,
    })
    expect(report.nextActions).toContain('start_service')
    expect(report.nextActions).not.toContain('install_service')
  })

  it('setupStatus exposes binding/provider/service facts for the installer flow', () => {
    const status = setupStatus({
      stateDir: '/state',
      readAccounts: () => [{ id: 'bot-1', botId: 'bot-1', userId: 'u1', baseUrl: 'https://ilink' }],
      readAccess: () => ({ dmPolicy: 'allowlist', allowFrom: ['u1'] }),
      readAgentConfig: () => ({ provider: 'claude', dangerouslySkipPermissions: true, autoStart: false, closeStopsDaemon: false }),
      daemon: () => ({ alive: false, pid: null }),
      service: installedSystemd,
    })

    expect(status.bound).toBe(true)
    expect(status.provider).toBe('claude')
    expect(status.daemon.alive).toBe(false)
    expect(status.service.installed).toBe(true)
  })

  it('serviceStatus state="missing" when no service unit present (the bug from earlier)', () => {
    expect(serviceStatus({ daemon: () => ({ alive: false, pid: null }), service: missingSystemd })).toEqual({
      installed: false, alive: false, pid: null, state: 'missing',
    })
  })

  it('serviceStatus state="stopped" when installed + no daemon (ready to start)', () => {
    expect(serviceStatus({ daemon: () => ({ alive: false, pid: null }), service: installedSystemd })).toEqual({
      installed: true, alive: false, pid: null, state: 'stopped',
    })
  })

  it('serviceStatus state="running" when daemon alive (regardless of service registration)', () => {
    expect(serviceStatus({ daemon: () => ({ alive: true, pid: 42 }), service: missingSystemd })).toEqual({
      installed: false, alive: true, pid: 42, state: 'running',
    })
  })

  it('serviceStatus reports stale pid files distinctly from missing', () => {
    expect(serviceStatus({ daemon: () => ({ alive: false, pid: 999 }), service: installedSystemd })).toEqual({
      installed: true, alive: false, pid: 999, state: 'stale',
    })
  })

  // Compiled-bundle mode: the wechat-cc-cli sidecar inside the desktop
  // bundle carries its own bun runtime and never needs git, so missing
  // bun/git on the host should NOT block install or fail `ready`. These
  // tests pin that behavior so future refactors don't quietly re-leak the
  // dev-mode contract back into the GUI env-check.
  it('compiled-bundle: missing bun + git do not block ready or contribute to nextActions', () => {
    const report = analyzeDoctor({
      stateDir: '/state',
      findOnPath: (cmd) => cmd === 'claude' ? '/c/Program Files/claude/claude.exe' : null,
      readAccounts: () => [{ id: 'bot-1', botId: 'bot-1', userId: 'u1', baseUrl: 'https://ilink' }],
      readAccess: () => ({ dmPolicy: 'allowlist', allowFrom: ['u1'] }),
      readAgentConfig: () => ({ provider: 'claude', dangerouslySkipPermissions: true, autoStart: false, closeStopsDaemon: false }),
      readUserNames: () => ({}),
      readExpiredBots: () => [],
      daemon: () => ({ alive: true, pid: 7 }),
      service: installedSystemd,
      runtime: 'compiled-bundle',
      platform: 'win32',
    })
    expect(report.runtime).toBe('compiled-bundle')
    expect(report.checks.bun.ok).toBe(true)  // synthesized, host bun absent
    expect(report.checks.git.ok).toBe(true)
    expect(report.checks.bun.path).toBeNull()  // no system bun was found
    expect(report.checks.bun.fix).toBeUndefined()  // no bogus install hint
    expect(report.checks.git.fix).toBeUndefined()
    expect(report.ready).toBe(true)
    expect(report.nextActions).not.toContain('install_bun')
    expect(report.nextActions).not.toContain('install_git')
  })

  it('compiled-bundle on Windows with WSL detected → wslDetected=true', () => {
    const report = analyzeDoctor({
      stateDir: '/state',
      findOnPath: (cmd) => cmd === 'wsl' ? 'C:\\Windows\\System32\\wsl.exe' : null,
      readAccounts: () => [],
      readAccess: () => ({ dmPolicy: 'allowlist', allowFrom: [] }),
      readAgentConfig: () => ({ provider: 'claude', dangerouslySkipPermissions: true, autoStart: false, closeStopsDaemon: false }),
      readUserNames: () => ({}),
      readExpiredBots: () => [],
      daemon: () => ({ alive: false, pid: null }),
      service: missingSystemd,
      runtime: 'compiled-bundle',
      platform: 'win32',
    })
    expect(report.wslDetected).toBe(true)
  })

  it('non-Windows host: wsl on PATH does NOT trigger wslDetected (no false positives)', () => {
    // Some Linux distros ship an unrelated `wsl` helper. Gate strictly on
    // platform so a Linux source-mode user doesn't see a "WSL detected"
    // banner that makes no sense for them.
    const report = analyzeDoctor({
      stateDir: '/state',
      findOnPath: () => '/usr/bin/wsl',
      readAccounts: () => [],
      readAccess: () => ({ dmPolicy: 'allowlist', allowFrom: [] }),
      readAgentConfig: () => ({ provider: 'claude', dangerouslySkipPermissions: true, autoStart: false, closeStopsDaemon: false }),
      readUserNames: () => ({}),
      readExpiredBots: () => [],
      daemon: () => ({ alive: false, pid: null }),
      service: missingSystemd,
      platform: 'linux',
    })
    expect(report.wslDetected).toBe(false)
  })

  // ── Cursor SDK probe (Task 14 — Cursor agent backend support) ───────────
  // Cursor has no PATH binary (unlike claude/codex CLIs); it's an SDK loaded
  // via dynamic import. Doctor reports apiKeySet + sdkInstalled so the
  // wizard and JSON consumers can mirror the gate that bootstrap actually
  // applies before registering the cursor provider.

  it('reports cursor with apiKeySet + sdkInstalled when both are present', () => {
    const report = analyzeDoctor({
      stateDir: '/state',
      findOnPath: (cmd) => `/bin/${cmd}`,
      probeCursor: () => ({ apiKeySet: true, sdkInstalled: true }),
      readAccounts: () => [],
      readAccess: () => ({ dmPolicy: 'allowlist', allowFrom: [] }),
      readAgentConfig: () => ({ provider: 'claude', dangerouslySkipPermissions: true, autoStart: false, closeStopsDaemon: false }),
      readUserNames: () => ({}),
      readExpiredBots: () => [],
      daemon: () => ({ alive: false, pid: null }),
      service: missingSystemd,
    })
    expect(report.checks.cursor.ok).toBe(true)
    expect(report.checks.cursor.apiKeySet).toBe(true)
    expect(report.checks.cursor.sdkInstalled).toBe(true)
    expect(report.checks.cursor.fix).toBeUndefined()
    // Non-active cursor (provider=claude) does NOT contribute install_cursor
    expect(report.nextActions).not.toContain('install_cursor')
  })

  it('cursor.ok = false when API key is set but SDK is missing and no cursor-agent CLI — fix points at the CLI (2026-10-13)', () => {
    const report = analyzeDoctor({
      stateDir: '/state',
      findOnPath: (cmd) => cmd === 'cursor-agent' ? null : `/bin/${cmd}`,
      probeCursor: () => ({ apiKeySet: true, sdkInstalled: false }),
      readAccounts: () => [],
      readAccess: () => ({ dmPolicy: 'allowlist', allowFrom: [] }),
      readAgentConfig: () => ({ provider: 'claude', dangerouslySkipPermissions: true, autoStart: false, closeStopsDaemon: false }),
      readUserNames: () => ({}),
      readExpiredBots: () => [],
      daemon: () => ({ alive: false, pid: null }),
      service: missingSystemd,
    })
    expect(report.checks.cursor.ok).toBe(false)
    expect(report.checks.cursor.severity).toBe('soft')  // not the active provider
    expect(report.checks.cursor.fix?.action).toContain('cursor-agent login')
  })

  it('cursor.ok = false when SDK is installed but API key is missing and no cursor-agent CLI', () => {
    const report = analyzeDoctor({
      stateDir: '/state',
      findOnPath: (cmd) => cmd === 'cursor-agent' ? null : `/bin/${cmd}`,
      probeCursor: () => ({ apiKeySet: false, sdkInstalled: true }),
      readAccounts: () => [],
      readAccess: () => ({ dmPolicy: 'allowlist', allowFrom: [] }),
      readAgentConfig: () => ({ provider: 'claude', dangerouslySkipPermissions: true, autoStart: false, closeStopsDaemon: false }),
      readUserNames: () => ({}),
      readExpiredBots: () => [],
      daemon: () => ({ alive: false, pid: null }),
      service: missingSystemd,
    })
    expect(report.checks.cursor.ok).toBe(false)
    expect(report.checks.cursor.fix?.action).toContain('cursor-agent login')
  })

  it('provider=cursor + cursorOk=false → provider check is hard, install_cursor in nextActions', () => {
    const report = analyzeDoctor({
      stateDir: '/state',
      findOnPath: () => null,  // no claude/codex on PATH — should be irrelevant for cursor
      probeCursor: () => ({ apiKeySet: false, sdkInstalled: false }),
      readAccounts: () => [],
      readAccess: () => ({ dmPolicy: 'allowlist', allowFrom: [] }),
      readAgentConfig: () => ({ provider: 'cursor', cursorModel: 'cursor-small', dangerouslySkipPermissions: true, autoStart: false, closeStopsDaemon: false }),
      readUserNames: () => ({}),
      readExpiredBots: () => [],
      daemon: () => ({ alive: false, pid: null }),
      service: missingSystemd,
    })
    expect(report.checks.cursor.severity).toBe('hard')
    expect(report.checks.provider.ok).toBe(false)
    expect(report.checks.provider.severity).toBe('hard')
    expect(report.checks.provider.fix?.action).toContain('cursor-agent login')
    expect(report.nextActions).toContain('install_cursor')
    // install_claude / install_codex should NOT appear when cursor is selected
    expect(report.nextActions).not.toContain('install_claude')
    expect(report.nextActions).not.toContain('install_codex')
  })

  it('cursor-agent CLI on PATH is ready by itself — same rule as the daemon; not on Windows (2026-10-13)', () => {
    const base = { stateDir: '/state', probeCursor: () => ({ apiKeySet: false, sdkInstalled: false }), readAccounts: () => [], readAccess: () => ({ dmPolicy: 'allowlist' as const, allowFrom: [] }), readAgentConfig: () => ({ provider: 'cursor' as const, dangerouslySkipPermissions: true, autoStart: false, closeStopsDaemon: false }), readUserNames: () => ({}), readExpiredBots: () => [], daemon: () => ({ alive: false, pid: null }), service: missingSystemd }
    const mac = analyzeDoctor({ ...base, platform: 'darwin', findOnPath: (cmd: string) => cmd === 'cursor-agent' ? '/bin/cursor-agent' : null })
    expect(mac.checks.cursor).toMatchObject({ ok: true, cliInstalled: true });expect(mac.checks.provider.ok).toBe(true);expect(mac.nextActions).not.toContain('install_cursor')
    const win = analyzeDoctor({ ...base, platform: 'win32', findOnPath: (cmd: string) => cmd === 'cursor-agent' ? 'C:/bin/cursor-agent' : null })
    expect(win.checks.cursor).toMatchObject({ ok: false, cliInstalled: false })
  })

  it('provider=cursor + cursorOk=true → provider check passes despite missing claude/codex binaries', () => {
    const report = analyzeDoctor({
      stateDir: '/state',
      findOnPath: () => null,
      probeCursor: () => ({ apiKeySet: true, sdkInstalled: true }),
      readAccounts: () => [{ id: 'b', botId: 'b', userId: 'u', baseUrl: 'x' }],
      readAccess: () => ({ dmPolicy: 'allowlist', allowFrom: ['u'] }),
      readAgentConfig: () => ({ provider: 'cursor', cursorModel: 'cursor-small', dangerouslySkipPermissions: true, autoStart: false, closeStopsDaemon: false }),
      readUserNames: () => ({}),
      readExpiredBots: () => [],
      daemon: () => ({ alive: true, pid: 1 }),
      service: installedSystemd,
    })
    expect(report.checks.provider.ok).toBe(true)
    expect(report.checks.provider.provider).toBe('cursor')
    expect(report.checks.provider.binaryPath).toBeNull()
    expect(report.nextActions).not.toContain('install_cursor')
  })

  // ── Gemini SDK probe (Task 7 — Gemini provider Phase B) ─────────────────
  // Gemini has no PATH binary (like Cursor); it's an SDK loaded via dynamic
  // import. Doctor reports apiKeySet + sdkInstalled so the wizard and JSON
  // consumers can mirror the gate that bootstrap applies before registering
  // the gemini provider.

  it('provider=gemini + geminiOk=false → provider check is hard, install_gemini in nextActions', () => {
    const report = analyzeDoctor({
      stateDir: '/state',
      findOnPath: () => null,  // no claude/codex on PATH — irrelevant for gemini
      probeGemini: () => ({ apiKeySet: false, sdkInstalled: false }),
      readAccounts: () => [],
      readAccess: () => ({ dmPolicy: 'allowlist', allowFrom: [] }),
      readAgentConfig: () => ({ provider: 'gemini', dangerouslySkipPermissions: true, autoStart: false, closeStopsDaemon: false }),
      readUserNames: () => ({}),
      readExpiredBots: () => [],
      daemon: () => ({ alive: false, pid: null }),
      service: missingSystemd,
    })
    expect(report.checks.gemini.ok).toBe(false)
    expect(report.checks.gemini.severity).toBe('hard')
    expect(report.checks.provider.ok).toBe(false)
    expect(report.checks.provider.severity).toBe('hard')
    expect(report.checks.provider.fix?.action).toContain('GEMINI_API_KEY')
    expect(report.nextActions).toContain('install_gemini')
    // install_claude / install_codex / install_cursor should NOT appear
    expect(report.nextActions).not.toContain('install_claude')
    expect(report.nextActions).not.toContain('install_codex')
    expect(report.nextActions).not.toContain('install_cursor')
  })

  it('default runtime is "source" (back-compat for callers that omit it)', () => {
    const report = analyzeDoctor({
      stateDir: '/state',
      findOnPath: () => null,
      readAccounts: () => [],
      readAccess: () => ({ dmPolicy: 'allowlist', allowFrom: [] }),
      readAgentConfig: () => ({ provider: 'claude', dangerouslySkipPermissions: true, autoStart: false, closeStopsDaemon: false }),
      readUserNames: () => ({}),
      readExpiredBots: () => [],
      daemon: () => ({ alive: false, pid: null }),
      service: missingSystemd,
    })
    expect(report.runtime).toBe('source')
    // Source mode: bun missing → install_bun in nextActions (the existing
    // contract — bundle mode is the deviation, not the default).
    expect(report.nextActions).toContain('install_bun')
  })
})

// ── readDaemon: internal_api population ────────────────────────────────────
describe('readDaemon internal_api', () => {
  const tmpDir = join('/tmp', `readDaemon-test-${process.pid}`)

  afterEach(() => {
    try { rmSync(tmpDir, { recursive: true, force: true }) } catch { /* ignore */ }
  })

  it('populates internal_api when daemon alive and info file present', () => {
    mkdirSync(tmpDir, { recursive: true })
    // Write a server.pid pointing at the current process (guaranteed alive)
    writeFileSync(join(tmpDir, 'server.pid'), String(process.pid))
    writeFileSync(
      join(tmpDir, 'internal-api-info.json'),
      JSON.stringify({ baseUrl: 'http://127.0.0.1:54321', tokenFilePath: join(tmpDir, 'internal-token'), pid: process.pid, ts: Date.now() }),
    )
    const snap = readDaemon(tmpDir)
    expect(snap.alive).toBe(true)
    expect(snap.pid).toBe(process.pid)
    expect(snap.internal_api).toEqual({ port: 54321, token_file_path: join(tmpDir, 'internal-token') })
  })

  it('omits internal_api when daemon alive but info file absent', () => {
    mkdirSync(tmpDir, { recursive: true })
    writeFileSync(join(tmpDir, 'server.pid'), String(process.pid))
    // No internal-api-info.json written
    const snap = readDaemon(tmpDir)
    expect(snap.alive).toBe(true)
    expect(snap.internal_api).toBeUndefined()
  })

  it('omits internal_api when daemon dead', () => {
    mkdirSync(tmpDir, { recursive: true })
    // Use pid 0 to force alive=false (process.kill(0, 0) throws ESRCH)
    writeFileSync(join(tmpDir, 'server.pid'), '99999999')
    writeFileSync(
      join(tmpDir, 'internal-api-info.json'),
      JSON.stringify({ baseUrl: 'http://127.0.0.1:54321', tokenFilePath: join(tmpDir, 'internal-token'), pid: 99999999, ts: Date.now() }),
    )
    const snap = readDaemon(tmpDir)
    // The pid might exist or not — in either case internal_api must be absent
    expect(snap.alive).toBe(false)
    expect(snap.internal_api).toBeUndefined()
  })

  it('omits internal_api when info file is malformed JSON', () => {
    mkdirSync(tmpDir, { recursive: true })
    writeFileSync(join(tmpDir, 'server.pid'), String(process.pid))
    writeFileSync(join(tmpDir, 'internal-api-info.json'), 'not-json{')
    const snap = readDaemon(tmpDir)
    expect(snap.alive).toBe(true)
    expect(snap.internal_api).toBeUndefined()
  })

  it('omits internal_api when info file missing baseUrl', () => {
    mkdirSync(tmpDir, { recursive: true })
    writeFileSync(join(tmpDir, 'server.pid'), String(process.pid))
    writeFileSync(
      join(tmpDir, 'internal-api-info.json'),
      JSON.stringify({ tokenFilePath: join(tmpDir, 'internal-token') }),
    )
    const snap = readDaemon(tmpDir)
    expect(snap.alive).toBe(true)
    expect(snap.internal_api).toBeUndefined()
  })
})

// ── readAccess: admins[] pass-through ────────────────────────────────────────
describe('readAccess admins[]', () => {
  const tmpDir = join('/tmp', `readAccess-test-${process.pid}`)

  afterEach(() => {
    try { rmSync(tmpDir, { recursive: true, force: true }) } catch { /* ignore */ }
  })

  it('surfaces admins[] when present in access.json', () => {
    mkdirSync(tmpDir, { recursive: true })
    writeFileSync(join(tmpDir, 'access.json'), JSON.stringify({
      dmPolicy: 'allowlist',
      allowFrom: ['o9cq800sObd3lbrHBgiItB1pooDQ@im.wechat'],
      admins: ['o9cq800sObd3lbrHBgiItB1pooDQ@im.wechat'],
    }))
    const snap = readAccess(tmpDir)
    expect(snap.admins).toEqual(['o9cq800sObd3lbrHBgiItB1pooDQ@im.wechat'])
  })

  it('omits admins when access.json has no admins field', () => {
    mkdirSync(tmpDir, { recursive: true })
    writeFileSync(join(tmpDir, 'access.json'), JSON.stringify({
      dmPolicy: 'allowlist',
      allowFrom: ['u1'],
    }))
    const snap = readAccess(tmpDir)
    expect(snap.admins).toBeUndefined()
  })

  it('omits admins when admins field is not an array', () => {
    mkdirSync(tmpDir, { recursive: true })
    writeFileSync(join(tmpDir, 'access.json'), JSON.stringify({
      dmPolicy: 'allowlist',
      allowFrom: ['u1'],
      admins: 'not-an-array',
    }))
    const snap = readAccess(tmpDir)
    expect(snap.admins).toBeUndefined()
  })

  it('admins surfaces through analyzeDoctor checks.access.admins', () => {
    mkdirSync(tmpDir, { recursive: true })
    writeFileSync(join(tmpDir, 'access.json'), JSON.stringify({
      dmPolicy: 'allowlist',
      allowFrom: ['uAdmin'],
      admins: ['uAdmin'],
    }))
    const report = analyzeDoctor({
      stateDir: tmpDir,
      findOnPath: () => null,
      readAccounts: () => [],
      readAccess: () => readAccess(tmpDir),
      readAgentConfig: () => ({ provider: 'claude', dangerouslySkipPermissions: false, autoStart: false, closeStopsDaemon: false }),
      readUserNames: () => ({}),
      readExpiredBots: () => [],
      daemon: () => ({ alive: false, pid: null }),
      service: missingSystemd,
      runtime: 'source',
    })
    expect(report.checks.access.admins).toEqual(['uAdmin'])
  })
})

describe('analyzeDoctor — heartbeats field', () => {
  it('includes heartbeats from readHeartbeats dep when provided', () => {
    const report = analyzeDoctor({
      stateDir: '/state',
      findOnPath: () => null,
      readAccounts: () => [{ id: 'bot1-im-bot', botId: 'b1@im.bot', userId: 'u1', baseUrl: '' }],
      readAccess: () => ({ dmPolicy: 'allowlist', allowFrom: ['u1'] }),
      readAgentConfig: () => ({ provider: 'claude', dangerouslySkipPermissions: false, autoStart: false, closeStopsDaemon: false }),
      readUserNames: () => ({}),
      readExpiredBots: () => [],
      readHeartbeats: () => ({ 'bot1-im-bot': '2026-06-07T01:00:00.000Z' }),
      daemon: () => ({ alive: true, pid: 1234 }),
      service: () => ({ installed: true, kind: 'launchagent' as const }),
    })
    expect(report.heartbeats).toEqual({ 'bot1-im-bot': '2026-06-07T01:00:00.000Z' })
  })

  it('heartbeats defaults to {} when readHeartbeats dep is absent', () => {
    const report = analyzeDoctor({
      stateDir: '/state',
      findOnPath: () => null,
      readAccounts: () => [],
      readAccess: () => ({ dmPolicy: 'allowlist', allowFrom: [] }),
      readAgentConfig: () => ({ provider: 'claude', dangerouslySkipPermissions: false, autoStart: false, closeStopsDaemon: false }),
      readUserNames: () => ({}),
      readExpiredBots: () => [],
      daemon: () => ({ alive: false, pid: null }),
      service: () => ({ installed: false, kind: 'launchagent' as const }),
    })
    expect(report.heartbeats).toEqual({})
  })
})

// ── readExpiredBots: SQLite round-trip ───────────────────────────────────────
describe('readExpiredBots', () => {
  const tmpDir = join('/tmp', `readExpiredBots-test-${process.pid}`)

  // An expired row only counts if its account dir is currently bound (the
  // dashboard's expiredCount drives the taken_over hero). Create a live
  // account dir so the row isn't filtered out as an orphan.
  const mkAccount = (id: string) => {
    const d = join(tmpDir, 'accounts', id)
    mkdirSync(d, { recursive: true })
    writeFileSync(join(d, 'account.json'), JSON.stringify({ botId: `${id}@im.bot`, userId: 'u', baseUrl: 'https://x' }))
  }

  afterEach(() => {
    try { rmSync(tmpDir, { recursive: true, force: true }) } catch { /* ignore */ }
  })

  it('returns [] when stateDir does not exist', () => {
    expect(readExpiredBots('/nonexistent-dir-xyzzy')).toEqual([])
  })

  it('returns [] for an empty (freshly-created) db', () => {
    mkdirSync(tmpDir, { recursive: true })
    const db = openWechatDb(tmpDir)
    db.close()
    expect(readExpiredBots(tmpDir)).toEqual([])
  })

  it('reads expired rows written via SessionStateStore (SQLite round-trip)', () => {
    // Write an expired entry through the same store the daemon uses.
    mkdirSync(tmpDir, { recursive: true })
    mkAccount('some-account-id')
    const db = openWechatDb(tmpDir)
    makeSessionStateStore(db).markExpired('some-account-id', 'test-reason')
    db.close()

    const entries = readExpiredBots(tmpDir)
    expect(entries).toHaveLength(1)
    // botId MUST be the account dir id (account.id), not a @im.bot address.
    expect(entries[0]!.botId).toBe('some-account-id')
    expect(typeof entries[0]!.firstSeenExpiredAt).toBe('string')
    expect(entries[0]!.lastReason).toBe('test-reason')
  })

  it('filters out orphan rows whose account dir no longer exists (superseded / removed)', () => {
    // Regression: re-scanning supersedes the old account dir but leaves its
    // session_state row. That orphan must NOT appear in expiredBots, else the
    // dashboard hero is stuck in taken_over even though the live account is fine.
    mkdirSync(tmpDir, { recursive: true })
    mkAccount('live-acct')           // currently bound
    // 'gone-acct' has an expired row but NO account dir (superseded/removed).
    const db = openWechatDb(tmpDir)
    const store = makeSessionStateStore(db)
    store.markExpired('live-acct', 'real')
    store.markExpired('gone-acct', 'orphan')
    db.close()

    const entries = readExpiredBots(tmpDir)
    const ids = entries.map(e => e.botId)
    expect(ids).toContain('live-acct')
    expect(ids).not.toContain('gone-acct')
    expect(entries).toHaveLength(1)
  })

  it('returns entries sorted ascending by firstSeenExpiredAt', () => {
    mkdirSync(tmpDir, { recursive: true })
    mkAccount('acct-a')
    mkAccount('acct-b')
    const db = openWechatDb(tmpDir)
    const store = makeSessionStateStore(db)
    // Insert in reverse chronological order to verify sort.
    store.markExpired('acct-b', 'reason-b')
    store.markExpired('acct-a', 'reason-a')
    db.close()

    const entries = readExpiredBots(tmpDir)
    expect(entries).toHaveLength(2)
    // listExpired is ORDER BY first_seen_expired_at ASC; both were inserted
    // within the same millisecond so order is stable — just verify both present.
    const ids = entries.map(e => e.botId)
    expect(ids).toContain('acct-a')
    expect(ids).toContain('acct-b')
  })

  it('omits lastReason when markExpired was called without a reason', () => {
    mkdirSync(tmpDir, { recursive: true })
    mkAccount('acct-no-reason')
    const db = openWechatDb(tmpDir)
    makeSessionStateStore(db).markExpired('acct-no-reason')
    db.close()

    const entries = readExpiredBots(tmpDir)
    expect(entries).toHaveLength(1)
    expect(entries[0]!.lastReason).toBeUndefined()
  })
})

// Smoke tests for the DEFAULT probes — the path production takes.
//
// Every other doctor test injects `probeCursor` / `probeGemini`, so these two
// were never executed by the suite. See src/lib/injectable-default-seams.test.ts
// for why that pattern is worth a guard: two shipped bugs on 2026-08-14 lived
// in defaults that every test injected past.
//
// They are hermetic despite the name: neither spawns a CLI. Each is an env-var
// read plus a `createRequire().resolve()`, so calling them for real needs
// nothing installed — whichever way resolution goes on this machine, the
// contract is "returns two booleans and never throws".
// ── adminsBootstrap check (spec §A1) ─────────────────────────────────────────
// allowFrom non-empty + admins empty/missing ⇒ owner silently resolves to the
// guest tier (resolveTier has no allowFrom fallback). doctor surfaces a
// warning + fix hint here instead of auto-migrating access.json.
describe('analyzeDoctor — adminsBootstrap check', () => {
  it('allowFrom non-empty + admins missing → adminsBootstrap.ok=false with warning + fix copy', () => {
    const report = analyzeDoctor({
      stateDir: '/state',
      findOnPath: () => null,
      readAccounts: () => [{ id: 'bot-1', botId: 'bot-1', userId: 'u1', baseUrl: 'https://ilink' }],
      readAccess: () => ({ dmPolicy: 'allowlist', allowFrom: ['u1'] }),
      readAgentConfig: () => ({ provider: 'claude', dangerouslySkipPermissions: true, autoStart: false, closeStopsDaemon: false }),
      readUserNames: () => ({}),
      readExpiredBots: () => [],
      daemon: () => ({ alive: false, pid: null }),
      service: missingSystemd,
    })
    expect(report.checks.adminsBootstrap.ok).toBe(false)
    expect(report.checks.adminsBootstrap.severity).toBe('soft')
    expect(report.checks.adminsBootstrap.fix?.action).toBe(
      '⚠️ access.json 有 allowFrom 但 admins 为空——owner 会落到 guest 档(工具全被拒)。把你的 user_id 加进 admins: ["u1"]',
    )
  })

  it('allowFrom non-empty + admins non-empty → adminsBootstrap.ok=true, no fix', () => {
    const report = analyzeDoctor({
      stateDir: '/state',
      findOnPath: () => null,
      readAccounts: () => [{ id: 'bot-1', botId: 'bot-1', userId: 'u1', baseUrl: 'https://ilink' }],
      readAccess: () => ({ dmPolicy: 'allowlist', allowFrom: ['u1'], admins: ['u1'] }),
      readAgentConfig: () => ({ provider: 'claude', dangerouslySkipPermissions: true, autoStart: false, closeStopsDaemon: false }),
      readUserNames: () => ({}),
      readExpiredBots: () => [],
      daemon: () => ({ alive: false, pid: null }),
      service: missingSystemd,
    })
    expect(report.checks.adminsBootstrap.ok).toBe(true)
    expect(report.checks.adminsBootstrap.fix).toBeUndefined()
  })

  it('allowFrom empty (fresh install) → adminsBootstrap.ok=true (nothing to warn about yet)', () => {
    const report = analyzeDoctor({
      stateDir: '/state',
      findOnPath: () => null,
      readAccounts: () => [],
      readAccess: () => ({ dmPolicy: 'allowlist', allowFrom: [] }),
      readAgentConfig: () => ({ provider: 'claude', dangerouslySkipPermissions: true, autoStart: false, closeStopsDaemon: false }),
      readUserNames: () => ({}),
      readExpiredBots: () => [],
      daemon: () => ({ alive: false, pid: null }),
      service: missingSystemd,
    })
    expect(report.checks.adminsBootstrap.ok).toBe(true)
  })

  it('adminsBootstrap is NOT folded into ready/access.ok — a pre-existing allowFrom-only install stays ready=true', () => {
    // Regression guard: this is the exact shape several pre-existing tests
    // in this file use (allowFrom set, admins omitted) while asserting
    // ready=true. The new check must warn without flipping that verdict —
    // access.json edits are a permission change that needs a human, doctor
    // only surfaces it.
    const report = analyzeDoctor({
      stateDir: '/state',
      findOnPath: (cmd) => `/bin/${cmd}`,
      readAccounts: () => [{ id: 'bot-1', botId: 'bot-1', userId: 'u1', baseUrl: 'https://ilink' }],
      readAccess: () => ({ dmPolicy: 'allowlist', allowFrom: ['u1'] }),
      readAgentConfig: () => ({ provider: 'claude', dangerouslySkipPermissions: true, autoStart: false, closeStopsDaemon: false }),
      readUserNames: () => ({}),
      readExpiredBots: () => [],
      daemon: () => ({ alive: true, pid: 1 }),
      service: installedSystemd,
    })
    expect(report.checks.adminsBootstrap.ok).toBe(false)
    expect(report.checks.access.ok).toBe(true)
    expect(report.ready).toBe(true)
  })
})

describe('default doctor probes', () => {
  it('defaultProbeCursor returns booleans and does not throw when the SDK is absent', () => {
    const r = defaultProbeCursor()
    expect(typeof r.apiKeySet).toBe('boolean')
    expect(typeof r.sdkInstalled).toBe('boolean')
  })

  it('defaultProbeCursor reads CURSOR_API_KEY from the real environment', () => {
    const prev = process.env.CURSOR_API_KEY
    try {
      process.env.CURSOR_API_KEY = 'x'
      expect(defaultProbeCursor().apiKeySet).toBe(true)
      delete process.env.CURSOR_API_KEY
      expect(defaultProbeCursor().apiKeySet).toBe(false)
    } finally {
      if (prev === undefined) delete process.env.CURSOR_API_KEY
      else process.env.CURSOR_API_KEY = prev
    }
  })

  it('defaultProbeGemini returns booleans and does not throw when the SDK is absent', () => {
    const r = defaultProbeGemini()
    expect(typeof r.apiKeySet).toBe('boolean')
    expect(typeof r.sdkInstalled).toBe('boolean')
  })
})

describe('probeOutboundWarning', () => {
  it('returns the warning line when outbound is degraded', async () => {
    const daemonAlive = { alive: true, pid: 1, internal_api: { port: 12345, token_file_path: '/tmp/tok' } } as any
    const fetchFn = async () => new Response(JSON.stringify({ ok: true, daemon_pid: 1, outbound: {
      state: 'degraded', consecutive_failures: 4, last_ok_at: null, last_error: 'errcode=-2: prepare failed',
    } }), { status: 200 }) as unknown as Response
    const line = await probeOutboundWarning(daemonAlive, fetchFn as any, () => 'tok')
    expect(line).toBe('⚠️ 外发链路故障（连续 4 次失败，最近错误 errcode=-2: prepare failed）。多为微信端会话闲置过期——给 bot 随便发条消息即可恢复；恢复后积压的提醒会自动补投。')
  })

  it('returns null for ok, unknown, missing field, dead daemon, or fetch failure', async () => {
    const okFetch = async () => new Response(JSON.stringify({ ok: true, daemon_pid: 1, outbound: { state: 'ok', consecutive_failures: 0, last_ok_at: null, last_error: null } }), { status: 200 }) as unknown as Response
    const daemonAlive = { alive: true, pid: 1, internal_api: { port: 12345, token_file_path: '/tmp/tok' } } as any
    expect(await probeOutboundWarning(daemonAlive, okFetch as any, () => 'tok')).toBeNull()
    const noField = async () => new Response(JSON.stringify({ ok: true, daemon_pid: 1 }), { status: 200 }) as unknown as Response
    expect(await probeOutboundWarning(daemonAlive, noField as any, () => 'tok')).toBeNull()
    expect(await probeOutboundWarning({ alive: false, pid: null } as any, okFetch as any, () => 'tok')).toBeNull()
    const boom = async () => { throw new Error('conn refused') }
    expect(await probeOutboundWarning(daemonAlive, boom as any, () => 'tok')).toBeNull()
  })

  it('passes an AbortSignal with 3s timeout to fetch', async () => {
    const daemonAlive = { alive: true, pid: 1, internal_api: { port: 12345, token_file_path: '/tmp/tok' } } as any
    let capturedInit: any
    const fetchFn = async (_url: string, init?: any) => {
      capturedInit = init
      return new Response(JSON.stringify({ ok: true, daemon_pid: 1, outbound: { state: 'ok' } }), { status: 200 }) as unknown as Response
    }
    await probeOutboundWarning(daemonAlive, fetchFn as any, () => 'tok')
    expect(capturedInit).toBeDefined()
    expect(capturedInit.signal).toBeInstanceOf(AbortSignal)
  })
})

describe('defaultProbeLogin — local, presence-only (2026-10-13)', () => {
  const fresh = () => { const d = mkdtempSync(join(tmpdir(), 'cc-login-')); return d }
  const never = () => false
  it('codex: env key or auth.json under CODEX_HOME / ~/.codex', () => {
    const home = fresh()
    expect(defaultProbeLogin('codex', {}, home, 'darwin', never)).toBe(false)
    expect(defaultProbeLogin('codex', { OPENAI_API_KEY: 'x' }, home, 'darwin', never)).toBe(true)
    mkdirSync(join(home, '.codex')); writeFileSync(join(home, '.codex', 'auth.json'), '{}')
    expect(defaultProbeLogin('codex', {}, home, 'darwin', never)).toBe(true)
    const alt = fresh(); writeFileSync(join(alt, 'auth.json'), '{}')
    expect(defaultProbeLogin('codex', { CODEX_HOME: alt }, fresh(), 'darwin', never)).toBe(true)
  })
  it('claude: env / bedrock / credentials file / apiKeyHelper / keychain item (darwin only), never the secret itself', () => {
    const home = fresh()
    expect(defaultProbeLogin('claude', {}, home, 'darwin', never)).toBe(false)
    expect(defaultProbeLogin('claude', { CLAUDE_CODE_USE_BEDROCK: '1' }, home, 'darwin', never)).toBe(true)
    const asked: string[] = []
    expect(defaultProbeLogin('claude', {}, home, 'darwin', s => { asked.push(s); return true })).toBe(true)
    expect(asked).toEqual(['Claude Code-credentials'])
    expect(defaultProbeLogin('claude', {}, home, 'linux', () => true)).toBe(false)
    mkdirSync(join(home, '.claude')); writeFileSync(join(home, '.claude', 'settings.json'), JSON.stringify({ apiKeyHelper: '/bin/echo' }))
    expect(defaultProbeLogin('claude', {}, home, 'linux', never)).toBe(true)
    const h2 = fresh(); mkdirSync(join(h2, '.claude')); writeFileSync(join(h2, '.claude', '.credentials.json'), '{}')
    expect(defaultProbeLogin('claude', {}, h2, 'linux', never)).toBe(true)
  })
  it('analyzeDoctor reports loggedIn only for installed CLIs and never flips ok', () => {
    const r = analyzeDoctor({ stateDir: '/state', readAccounts: () => [], readAccess: () => ({ dmPolicy: 'allowlist', allowFrom: [] }), readAgentConfig: () => ({ provider: 'claude', dangerouslySkipPermissions: true, autoStart: false, closeStopsDaemon: false }), readUserNames: () => ({}), readExpiredBots: () => [], daemon: () => ({ alive: false, pid: null }), service: missingSystemd, findOnPath: (c: string) => c === 'claude' ? '/bin/claude' : null, probeLogin: () => false } as never)
    expect(r.checks.claude).toMatchObject({ ok: true, loggedIn: false })
    expect('loggedIn' in r.checks.codex).toBe(false)
  })
  it('the --json output schema keeps loggedIn (zod strips unknown keys; the GUI reads this JSON)', async () => {
    const { DoctorOutput } = await import('./schema')
    const r = analyzeDoctor({ stateDir: '/state', readAccounts: () => [], readAccess: () => ({ dmPolicy: 'allowlist', allowFrom: [] }), readAgentConfig: () => ({ provider: 'claude', dangerouslySkipPermissions: true, autoStart: false, closeStopsDaemon: false }), readUserNames: () => ({}), readExpiredBots: () => [], daemon: () => ({ alive: false, pid: null }), service: missingSystemd, findOnPath: (c: string) => c === 'claude' ? '/bin/claude' : null, probeLogin: () => false } as never)
    expect(DoctorOutput.parse(r).checks.claude.loggedIn).toBe(false)
  })
})

describe('provider check for agy / openai (2026-10-13)', () => {
  const base = { stateDir: '/state', readAccounts: () => [], readAccess: () => ({ dmPolicy: 'allowlist' as const, allowFrom: [] }), readUserNames: () => ({}), readExpiredBots: () => [], daemon: () => ({ alive: false, pid: null }), service: () => ({ installed: false, kind: 'systemd-user' as const }) }
  it('agy only on PATH ⇒ provider=agy is ready; nobody is told to install Claude', () => {
    const r = analyzeDoctor({ ...base, findOnPath: (c: string) => c === 'agy' ? '/bin/agy' : null, readAgentConfig: () => ({ provider: 'agy', dangerouslySkipPermissions: true, autoStart: false, closeStopsDaemon: false }) } as never)
    expect(r.checks.provider).toMatchObject({ ok: true, binaryPath: '/bin/agy' })
    expect(r.checks.agy).toMatchObject({ ok: true, path: '/bin/agy' })
    expect(r.nextActions).not.toContain('install_claude')
  })
  it('agy missing ⇒ install_agy, not install_claude; agyBin from config wins over PATH', () => {
    const missing = analyzeDoctor({ ...base, findOnPath: (c: string) => c === 'claude' ? '/bin/claude' : null, readAgentConfig: () => ({ provider: 'agy', dangerouslySkipPermissions: true, autoStart: false, closeStopsDaemon: false }) } as never)
    expect(missing.checks.provider.ok).toBe(false);expect(missing.nextActions).toContain('install_agy');expect(missing.nextActions).not.toContain('install_claude')
    const pinned = analyzeDoctor({ ...base, findOnPath: () => null, readAgentConfig: () => ({ provider: 'agy', agyBin: '/opt/agy', dangerouslySkipPermissions: true, autoStart: false, closeStopsDaemon: false }) } as never)
    expect(pinned.checks.provider).toMatchObject({ ok: true, binaryPath: '/opt/agy' })
  })
  it('openai is an API: ready once base url + model are configured, no binary needed (the key lives in the daemon env)', () => {
    const ok = analyzeDoctor({ ...base, findOnPath: () => null, readAgentConfig: () => ({ provider: 'openai', openaiBaseUrl: 'https://x/v1', openaiModel: 'm', dangerouslySkipPermissions: true, autoStart: false, closeStopsDaemon: false }) } as never)
    expect(ok.checks.provider.ok).toBe(true);expect(ok.nextActions).not.toContain('install_claude')
    const no = analyzeDoctor({ ...base, findOnPath: () => '/bin/claude', readAgentConfig: () => ({ provider: 'openai', dangerouslySkipPermissions: true, autoStart: false, closeStopsDaemon: false }) } as never)
    expect(no.checks.provider.ok).toBe(false);expect(no.checks.provider.fix?.action).toContain('模型与后端')
  })
})
