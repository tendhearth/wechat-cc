import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildServicePlan, installService, uninstallService, DESKTOP_APP_BUNDLE_ID, type ServicePlan } from './service-manager'
import { validatePowerShellScript } from './powershell-validator'
import { SUPERVISED_ENV } from '../domain/supervised-env'

describe('service-manager', () => {
  it('builds a macOS LaunchAgent plan', () => {
    const plan = buildServicePlan({
      platform: 'darwin',
      homeDir: '/Users/alice',
      cwd: '/Users/alice/.wechat-cc',
      bunPath: '/opt/homebrew/bin/bun',
      uid: 501,
    })

    expect(plan.kind).toBe('launchagent')
    expect(plan.serviceFile).toBe('/Users/alice/Library/LaunchAgents/com.wechat-cc.daemon.plist')
    expect(plan.installCommands).toEqual([
      ['launchctl', 'enable', 'gui/501/com.wechat-cc.daemon'],
      ['launchctl', 'bootstrap', 'gui/501', plan.serviceFile],
      ['launchctl', 'kickstart', '-k', 'gui/501/com.wechat-cc.daemon'],
    ])
  })

  it('macOS 打包版:LaunchAgent 指向 app 主二进制 + --daemon,而不是 sidecar', () => {
    // TCC 把权限记在责任进程上:主二进制在签名 bundle 里、有用途说明;sidecar 是
    // 裸二进制且 ad-hoc 签名每次构建都变。见 runtime-info.appMainBinaryPath。
    const plan = buildServicePlan({
      platform: 'darwin', homeDir: '/Users/alice', cwd: '/Applications/wechat-cc.app/Contents/MacOS',
      bunPath: '/opt/homebrew/bin/bun', uid: 501,
      binaryPath: '/Applications/wechat-cc.app/Contents/MacOS/wechat-cc-cli',
      appBinaryPath: '/Applications/wechat-cc.app/Contents/MacOS/wechat-cc',
    })
    const pa = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(plan.fileContent!)![1]!
    const argv = [...pa.matchAll(/<string>([^<]*)<\/string>/g)].map(m => m[1])
    expect(argv.slice(0, 3)).toEqual(['/Applications/wechat-cc.app/Contents/MacOS/wechat-cc', '--daemon', 'run'])
    expect(pa).not.toContain('wechat-cc-cli')
  })

  it('只有 sidecar、没有 app 主二进制(非 macOS 或老布局)→ 仍指向 sidecar', () => {
    const plan = buildServicePlan({
      platform: 'darwin', homeDir: '/Users/alice', cwd: '/x', bunPath: '/opt/homebrew/bin/bun', uid: 501,
      binaryPath: '/x/wechat-cc-cli',
    })
    const pa = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(plan.fileContent!)![1]!
    const argv = [...pa.matchAll(/<string>([^<]*)<\/string>/g)].map(m => m[1])
    expect(argv.slice(0, 2)).toEqual(['/x/wechat-cc-cli', 'run'])
    expect(pa).not.toContain('--daemon')
  })

  it('builds a Windows Scheduled Task plan', () => {
    const plan = buildServicePlan({
      platform: 'win32',
      homeDir: 'C:\\Users\\alice',
      cwd: 'C:\\Users\\alice\\AppData\\Local\\wechat-cc',
      bunPath: 'C:\\Users\\alice\\.bun\\bin\\bun.exe',
      windowsUser: 'alice',
    })

    expect(plan.kind).toBe('scheduled-task')
    expect(plan.serviceName).toBe('wechat-cc')
    // Since v0.5.0 hotfix #3: Windows uses PowerShell *-ScheduledTask cmdlets
    // via -EncodedCommand. schtasks.exe was retired (had blocking failures
    // on Win11 24H2+ with MSA logins).
    expect(plan.installCommands[0]![0]).toBe('powershell.exe')
    expect(plan.installCommands[0]!).toContain('-EncodedCommand')
    // No on-disk XML — PowerShell builds the task definition in-memory
    expect(plan.serviceFile).toBeNull()
    expect(plan.fileContent).toBeNull()
  })

  // Decode a PowerShell -EncodedCommand argv into the underlying script
  // (used by Windows tests below that need to assert on cmdlet args).
  function decodePsScript(cmd: string[]): string {
    const idx = cmd.indexOf('-EncodedCommand')
    if (idx < 0 || !cmd[idx + 1]) return ''
    return Buffer.from(cmd[idx + 1]!, 'base64').toString('utf16le')
  }

  it('builds a Linux systemd user plan', () => {
    const plan = buildServicePlan({
      platform: 'linux',
      homeDir: '/home/alice',
      cwd: '/home/alice/.wechat-cc',
      bunPath: '/home/alice/.bun/bin/bun',
    })

    expect(plan.kind).toBe('systemd-user')
    expect(plan.serviceFile).toBe('/home/alice/.config/systemd/user/wechat-cc.service')
    expect(plan.installCommands).toContainEqual(['systemctl', '--user', 'enable', '--now', 'wechat-cc.service'])
  })

  it('macOS plist defaults to --dangerously (unattended) so daemon does not hang on permission prompts', () => {
    const plan = buildServicePlan({
      platform: 'darwin',
      homeDir: '/Users/alice',
      cwd: '/Users/alice/.wechat-cc',
      bunPath: '/opt/homebrew/bin/bun',
    })
    expect(plan.fileContent).toContain('<string>run</string>')
    expect(plan.fileContent).toContain('<string>--dangerously</string>')
  })

  it('macOS plist omits --dangerously when dangerouslySkipPermissions=false', () => {
    const plan = buildServicePlan({
      platform: 'darwin',
      homeDir: '/Users/alice',
      cwd: '/Users/alice/.wechat-cc',
      bunPath: '/opt/homebrew/bin/bun',
      dangerouslySkipPermissions: false,
    })
    expect(plan.fileContent).toContain('<string>run</string>')
    expect(plan.fileContent).not.toContain('--dangerously')
  })

  it('Windows ScheduledTask Action -Argument includes --dangerously when unattended', () => {
    const plan = buildServicePlan({
      platform: 'win32',
      homeDir: 'C:\\Users\\alice',
      cwd: 'C:\\Users\\alice\\AppData\\Local\\wechat-cc',
      bunPath: 'C:\\bun.exe',
      windowsUser: 'alice',
    })
    const register = plan.installCommands.find(c => decodePsScript(c).includes('Register-ScheduledTask'))!
    const script = decodePsScript(register)
    expect(script).toContain('-Argument')
    expect(script).toContain('run --dangerously')
  })

  it('Windows ScheduledTask passes execPath separately from args (-Execute / -Argument)', () => {
    const plan = buildServicePlan({
      platform: 'win32',
      homeDir: 'C:\\Users\\alice',
      cwd: 'C:\\Users\\alice\\AppData\\Local\\wechat-cc',
      bunPath: 'C:\\bun.exe',
      binaryPath: 'D:\\wechat-cc\\wechat-cc-cli.exe',
      windowsUser: 'alice',
    })
    const script = decodePsScript(plan.installCommands.find(c => decodePsScript(c).includes('Register-ScheduledTask'))!)
    // -Execute and -Argument are separate New-ScheduledTaskAction params
    expect(script).toContain("-Execute 'D:\\wechat-cc\\wechat-cc-cli.exe'")
    expect(script).toContain("-Argument 'run --dangerously'")
  })

  it('Linux systemd ExecStart includes --dangerously when unattended', () => {
    const plan = buildServicePlan({
      platform: 'linux',
      homeDir: '/home/alice',
      cwd: '/home/alice/.wechat-cc',
      bunPath: '/home/alice/.bun/bin/bun',
    })
    expect(plan.fileContent).toContain('cli.ts run --dangerously')
  })

  it('macOS plist 归属到桌面 app(登录项显示 Tendhearth CC),Label 不变', () => {
    const tauriConf = JSON.parse(readFileSync(join(__dirname, '../../apps/desktop/src-tauri/tauri.conf.json'), 'utf8'))
    expect(DESKTOP_APP_BUNDLE_ID).toBe(tauriConf.identifier)
    const plan = buildServicePlan({
      platform: 'darwin', homeDir: '/Users/alice', cwd: '/Users/alice/.wechat-cc', bunPath: '/opt/homebrew/bin/bun',
    })
    expect(plan.fileContent).toContain('<key>Label</key><string>com.wechat-cc.daemon</string>')
    expect(plan.fileContent).toMatch(
      /<key>AssociatedBundleIdentifiers<\/key><array><string>com\.tendhearth\.wechat-cc<\/string><\/array>/,
    )
  })

  it('macOS plist defaults to RunAtLoad=true (autoStart default true) + KeepAlive always true', () => {
    const plan = buildServicePlan({
      platform: 'darwin', homeDir: '/Users/alice', cwd: '/Users/alice/.wechat-cc', bunPath: '/opt/homebrew/bin/bun',
    })
    expect(plan.fileContent).toContain('<key>RunAtLoad</key><true/>')
    expect(plan.fileContent).toContain('<key>KeepAlive</key><true/>')
  })

  it('macOS plist with autoStart=false drops RunAtLoad but KeepAlive stays true (crash respawn always on)', () => {
    const plan = buildServicePlan({
      platform: 'darwin', homeDir: '/Users/alice', cwd: '/Users/alice/.wechat-cc', bunPath: '/opt/homebrew/bin/bun',
      autoStart: false,
    })
    expect(plan.fileContent).toContain('<key>RunAtLoad</key><false/>')
    expect(plan.fileContent).toContain('<key>KeepAlive</key><true/>')
  })

  it('macOS plist sets an explicit ThrottleInterval to cap KeepAlive respawn storms', () => {
    // KeepAlive=true means launchd respawns a crashed/wedged daemon. Without
    // a throttle, a daemon that crashes on boot (bad config, stale lock)
    // would respawn in a tight loop. launchd's implicit floor is 10s, but
    // pin it explicitly for parity with systemd's RestartSec and so the
    // behaviour survives any change to launchd's default.
    const plan = buildServicePlan({
      platform: 'darwin', homeDir: '/Users/alice', cwd: '/Users/alice/.wechat-cc', bunPath: '/opt/homebrew/bin/bun',
    })
    expect(plan.fileContent).toContain('<key>ThrottleInterval</key><integer>10</integer>')
  })

  // SUPERVISED_ENV's literal value must not change (code review #2 on
  // Task 6 of the 2026-08-11-daemon-busy-registry plan). `service install`
  // bakes this exact string into the plist/systemd unit at install time —
  // an ALREADY-INSTALLED machine's plist is not rewritten on daemon
  // upgrade. If a future edit changes SUPERVISED_ENV's value, both
  // `service-manager.ts` (writer) and `main.ts` (reader) would still agree
  // with each other and every test — including the `.toContain(SUPERVISED_ENV)`
  // assertions below — would still pass, because they'd both reference the
  // updated constant. The one thing that WOULDN'T update is the key already
  // written into an existing owner's plist/unit on disk: old key on disk +
  // new key in the reader's `process.env[SUPERVISED_ENV]` check = the
  // self-restart gate silently reads `undefined`, self-restart silently
  // stays permanently disabled, with nothing in any log to say why. Pinning
  // the literal value (not just "the constant is used consistently") is
  // what catches that class of change.
  it('SUPERVISED_ENV is pinned to "WECHAT_CC_SUPERVISED" — changing it silently breaks self-restart on already-installed machines', () => {
    expect(SUPERVISED_ENV).toBe('WECHAT_CC_SUPERVISED')
  })

  it('macOS plist writes the exact SUPERVISED_ENV key', () => {
    const plan = buildServicePlan({
      platform: 'darwin', homeDir: '/Users/alice', cwd: '/Users/alice/.wechat-cc', bunPath: '/opt/homebrew/bin/bun',
    })
    expect(plan.fileContent).toContain(`<key>${SUPERVISED_ENV}</key><string>1</string>`)
  })

  it('Linux systemd unit writes the exact SUPERVISED_ENV key', () => {
    const plan = buildServicePlan({
      platform: 'linux', homeDir: '/home/alice', cwd: '/home/alice/.wechat-cc', bunPath: '/home/alice/.bun/bin/bun',
    })
    expect(plan.fileContent).toContain(`Environment="${SUPERVISED_ENV}=1"`)
  })

  it('Linux unit always includes Restart=always (crash respawn is unconditional)', () => {
    const plan = buildServicePlan({
      platform: 'linux', homeDir: '/home/alice', cwd: '/home/alice/.wechat-cc', bunPath: '/home/alice/.bun/bin/bun',
    })
    expect(plan.fileContent).toContain('Restart=always')
  })

  it('Linux unit clears CODEX_MODEL and WECHAT_AGENT_PROVIDER from inherited env (2026-05-08 audit)', () => {
    // Daemon reads these from agent-config.json (commit e6f40f5 + sibling).
    // The user's shell rc may export them for interactive Codex / wechat-cc
    // CLI use; without explicit clears the systemd unit inherits them and
    // the daemon's pinned config is overridden silently.
    const plan = buildServicePlan({
      platform: 'linux', homeDir: '/home/alice', cwd: '/home/alice/.wechat-cc', bunPath: '/home/alice/.bun/bin/bun',
    })
    expect(plan.fileContent).toContain('Environment="CODEX_MODEL="')
    expect(plan.fileContent).toContain('Environment="WECHAT_AGENT_PROVIDER="')
  })

  it('Linux install runs `start` (not `enable --now`) when autoStart=false', () => {
    const plan = buildServicePlan({
      platform: 'linux', homeDir: '/home/alice', cwd: '/home/alice/.wechat-cc', bunPath: '/home/alice/.bun/bin/bun',
      autoStart: false,
    })
    expect(plan.installCommands).toContainEqual(['systemctl', '--user', 'start', 'wechat-cc.service'])
    expect(plan.installCommands).not.toContainEqual(['systemctl', '--user', 'enable', '--now', 'wechat-cc.service'])
  })

  it('Linux uninstall stops (not disable) when autoStart=false (no enable to undo)', () => {
    const plan = buildServicePlan({
      platform: 'linux', homeDir: '/home/alice', cwd: '/home/alice/.wechat-cc', bunPath: '/home/alice/.bun/bin/bun',
      autoStart: false,
    })
    expect(plan.uninstallCommands).toContainEqual(['systemctl', '--user', 'stop', 'wechat-cc.service'])
    expect(plan.uninstallCommands.find(c => c.includes('disable'))).toBeUndefined()
  })

  // autoStart controls the LogonTrigger's Enabled, NOT the whole task's
  // State. We previously used Disable-ScheduledTask which disabled the
  // entire task — the next Start-ScheduledTask would fail with "The task
  // is disabled." Now autoStart=false just sets $trigger.Enabled = $false,
  // so manual Start (this install + future dashboard restart) still works.
  it('Windows trigger.Enabled mirrors autoStart=false (no whole-task Disable)', () => {
    const plan = buildServicePlan({
      platform: 'win32', homeDir: 'C:\\Users\\alice', cwd: 'C:\\app', bunPath: 'C:\\bun.exe',
      windowsUser: 'alice',
      autoStart: false,
    })
    // No Disable-ScheduledTask anywhere — that would disable manual Start
    expect(plan.installCommands.find(c => decodePsScript(c).includes('Disable-ScheduledTask'))).toBeUndefined()
    // Register script sets trigger.Enabled = $false
    const register = decodePsScript(plan.installCommands.find(c => decodePsScript(c).includes('Register-ScheduledTask'))!)
    expect(register).toContain('$trigger.Enabled = $false')
  })

  it('Windows trigger.Enabled = $true when autoStart defaults true', () => {
    const plan = buildServicePlan({
      platform: 'win32', homeDir: 'C:\\Users\\alice', cwd: 'C:\\app', bunPath: 'C:\\bun.exe',
      windowsUser: 'alice',
    })
    const register = decodePsScript(plan.installCommands.find(c => decodePsScript(c).includes('Register-ScheduledTask'))!)
    expect(register).toContain('$trigger.Enabled = $true')
  })

  // Linux/macOS install always start the daemon immediately, regardless of
  // autoStart toggle (which only controls boot-time trigger). Match that on
  // Windows: install always ends with Start-ScheduledTask.
  it('Windows install always ends with Start-ScheduledTask (matches linux/macos semantics)', () => {
    for (const autoStart of [true, false]) {
      const plan = buildServicePlan({
        platform: 'win32', homeDir: 'C:\\Users\\alice', cwd: 'C:\\app', bunPath: 'C:\\bun.exe',
        windowsUser: 'alice',
        autoStart,
      })
      const last = plan.installCommands[plan.installCommands.length - 1]!
      const lastScript = decodePsScript(last)
      expect(lastScript).toContain('Start-ScheduledTask')
    }
  })

  // PowerShell New-ScheduledTaskPrincipal -UserId + -LogonType Interactive
  // is the modern Win11-friendly path: no password prompt, no SeBatchLogonRight
  // requirement, MSA-account-compatible. Saga (all in v0.5.0):
  //   1) schtasks /Create /RU user /F          → password prompt → hang
  //   2) schtasks /Create /RU user /IT /F      → "file not found / access denied"
  //   3) schtasks /Create /RU user /F + S4U XML → still password prompt + S4U needs SeBatchLogonRight
  //   4) PowerShell Register-ScheduledTask     → works clean (CURRENT)
  it('Windows Register-ScheduledTask script uses Interactive LogonType + Limited RunLevel', () => {
    const plan = buildServicePlan({
      platform: 'win32',
      homeDir: 'C:\\Users\\bob',
      cwd: 'C:\\app',
      bunPath: 'C:\\bun.exe',
      windowsUser: 'bob',
    })
    const script = decodePsScript(plan.installCommands.find(c => decodePsScript(c).includes('Register-ScheduledTask'))!)
    expect(script).toContain("-UserId 'bob'")
    expect(script).toContain('-LogonType Interactive')
    expect(script).toContain('-RunLevel Limited')
    // No more schtasks-era flags or password references
    expect(script).not.toContain('schtasks')
    expect(script).not.toContain('S4U')
    expect(script).not.toContain('/IT')
    expect(script).not.toContain('/RP')
  })

  // -EncodedCommand is critical: it's UTF-16 LE base64 — no quoting needed
  // around the script itself, sidesteps every Windows arg-parsing layer
  // (cmd.exe, PowerShell, spawnSync). Regression test: catch any future
  // shift to plain -Command which would re-introduce quoting bugs.
  it('Windows commands use powershell.exe -EncodedCommand with UTF-16 LE base64 payload', () => {
    const plan = buildServicePlan({
      platform: 'win32', homeDir: 'C:\\Users\\bob', cwd: 'C:\\app', bunPath: 'C:\\bun.exe', windowsUser: 'bob',
    })
    for (const cmd of [...plan.installCommands, ...plan.startCommands, ...plan.stopCommands, ...plan.uninstallCommands]) {
      expect(cmd[0]).toBe('powershell.exe')
      expect(cmd).toContain('-NoProfile')
      expect(cmd).toContain('-NonInteractive')
      expect(cmd).toContain('-EncodedCommand')
      // The script is non-empty UTF-16 LE
      const decoded = decodePsScript(cmd)
      expect(decoded.length).toBeGreaterThan(0)
    }
  })

  it('Win32 stopCommands include Stop-ScheduledTask + cmdline match + Wait + force-kill + ready-poll', () => {
    const plan = buildServicePlan({
      platform: 'win32',
      homeDir: 'C:\\Users\\bob',
      cwd: 'C:\\app',
      bunPath: 'C:\\bun.exe',
      windowsUser: 'bob',
    })
    expect(plan.stopCommands).toHaveLength(1)
    const decoded = decodePsScript(plan.stopCommands[0]!)

    expect(decoded).toContain('Stop-ScheduledTask')
    expect(decoded).toMatch(/Get-CimInstance\s+Win32_Process/)
    expect(decoded).toMatch(/CommandLine\s*-match\s*'wechat-cc'/)
    expect(decoded).toContain('WaitForExit(5000)')
    expect(decoded).toMatch(/Stop-Process\s+-Id\s+\$p\.ProcessId\s+-Force/)
    expect(decoded).toMatch(/State\s+-eq\s+'Running'/)  // the poll loop's exit predicate
  })

  it('Win32 install task settings include -AllowHardTerminate $true', () => {
    const plan = buildServicePlan({
      platform: 'win32',
      homeDir: 'C:\\Users\\bob',
      cwd: 'C:\\app',
      bunPath: 'C:\\bun.exe',
      windowsUser: 'bob',
    })
    // installCommands[0] is Register-ScheduledTask; AllowHardTerminate is set
    // by property assignment after the cmdlet returns — `-AllowHardTerminate`
    // is NOT a real `New-ScheduledTaskSettingsSet` parameter (the inverse
    // switch `-DisallowHardTerminate` is). v0.5.1 shipped the broken cmdlet
    // form because the test was a substring grep; v0.5.2 enforces both the
    // property-assignment shape (here) and real-PowerShell binding (the
    // win32-only describe block below).
    const decoded = decodePsScript(plan.installCommands[0]!)
    expect(decoded).toMatch(/\$settings\.AllowHardTerminate\s*=\s*\$true/)
  })

  // Win-only end-to-end check: every generated install/start/stop/uninstall
  // PowerShell script is parsed by powershell.exe and every cmdlet call's
  // parameters are bound against the real cmdlet's parameter set. The grep
  // assertions above prove "we wrote what we meant to write"; this proves
  // "PowerShell will accept what we wrote". Without it, every Win11
  // regression we shipped between v0.4.0 and v0.5.1 looked green in CI and
  // crashed on a real user's machine.
  describe.runIf(process.platform === 'win32')('Win32 generated PowerShell scripts bind to real cmdlets', () => {
    function decodePsScript(cmd: string[]): string {
      const idx = cmd.indexOf('-EncodedCommand')
      if (idx < 0 || !cmd[idx + 1]) return ''
      return Buffer.from(cmd[idx + 1]!, 'base64').toString('utf16le')
    }

    function checkAllPlanCommands(plan: ReturnType<typeof buildServicePlan>) {
      const all = [
        ...plan.installCommands,
        ...plan.startCommands,
        ...plan.stopCommands,
        ...plan.uninstallCommands,
      ]
      expect(all.length).toBeGreaterThan(0)
      for (const cmd of all) {
        const script = decodePsScript(cmd)
        expect(script.length).toBeGreaterThan(0)
        const err = validatePowerShellScript(script)
        // Inline the script in the failure message so a regression like the
        // -AllowHardTerminate one points directly at the bad cmdlet line.
        if (err) {
          throw new Error(`${err.kind}: ${err.message}\n--- script ---\n${script}\n---`)
        }
      }
    }

    // Each plan generates 6 scripts (Register, Start, Stop, Unregister, +
    // any helpers). Each validation spawns powershell.exe (cold-start ~1-2s
    // on Win11). 60s timeout is comfortable margin even on slow CI.
    const TIMEOUT_MS = 60_000

    it('autoStart=true plan: every script binds', () => {
      checkAllPlanCommands(buildServicePlan({
        platform: 'win32', homeDir: 'C:\\Users\\bob', cwd: 'C:\\app',
        bunPath: 'C:\\bun.exe', windowsUser: 'bob', autoStart: true,
      }))
    }, TIMEOUT_MS)

    it('autoStart=false plan: every script binds', () => {
      checkAllPlanCommands(buildServicePlan({
        platform: 'win32', homeDir: 'C:\\Users\\bob', cwd: 'C:\\app',
        bunPath: 'C:\\bun.exe', windowsUser: 'bob', autoStart: false,
      }))
    }, TIMEOUT_MS)

    it('binaryPath plan (compiled-CLI install): every script binds', () => {
      checkAllPlanCommands(buildServicePlan({
        platform: 'win32', homeDir: 'C:\\Users\\bob', cwd: 'C:\\app',
        bunPath: 'C:\\bun.exe', binaryPath: 'D:\\wechat-cc\\wechat-cc-cli.exe',
        windowsUser: 'bob',
      }))
    }, TIMEOUT_MS)
  })
})

// `service stop` 之后 launchd 里已经没有这个任务:bootout 非零退出。以前 uninstall 在那里就抛了,
// plist(RunAtLoad=true)留在盘上 ⇒ 下次登录 daemon 又起来,而用户以为已经卸载。
describe.skipIf(process.platform === 'win32')('uninstallService', () => {
  it('removes the service file even when the unload step fails (service was not loaded)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'svc-uninstall-'))
    try {
      const serviceFile = join(dir, 'com.wechat-cc.daemon.plist')
      writeFileSync(serviceFile, '<plist/>')
      const plan: ServicePlan = {
        kind: 'launchagent', serviceName: 'x', serviceFile, fileContent: null,
        installCommands: [], startCommands: [], stopCommands: [], uninstallCommands: [['false']],
      }
      try { uninstallService(plan) } catch { /* the failure may still be reported */ }
      expect(existsSync(serviceFile)).toBe(false)
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
})
