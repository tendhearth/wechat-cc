import { afterEach, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import {
  defaultSelfDeployDeps,
  detectDeveloperIdIdentity,
  executeSelfDeploy,
  resolveSigningInputs,
  parseLaunchAgentPlist,
  planSelfDeploy,
  pluginSourceCandidates,
  type SelfDeployDeps,
  type SelfDeployPlan,
} from './self-deploy'
import { acquireDeploymentLock, deploymentTransactions } from './deployment-transaction'
import { readPluginsSourcePointer, writePluginsSourcePointer } from '../lib/plugins-source'

// ── parseLaunchAgentPlist ────────────────────────────────────────────

function plistWith(programArgs: string[], stderrPath?: string): string {
  const argsXml = programArgs.map((a) => `    <string>${a}</string>`).join('\n')
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.wechat-cc.daemon</string>
  <key>ProgramArguments</key><array>
${argsXml}
  </array>
  <key>WorkingDirectory</key><string>/Users/nate/wechat-cc</string>
  <key>StandardOutPath</key><string>/Users/nate/.claude/channels/wechat/launchd.out.log</string>
${stderrPath ? `  <key>StandardErrorPath</key><string>${stderrPath}</string>\n` : ''}  <key>RunAtLoad</key><true/>
</dict></plist>
`
}

describe('parseLaunchAgentPlist', () => {
  it('parses the current shape (app main binary wechat_cc_desktop)', () => {
    const xml = plistWith(
      ['/Applications/wechat-cc.app/Contents/MacOS/wechat_cc_desktop', '--daemon', 'run', '--dangerously'],
      '/Users/nate/.claude/channels/wechat/launchd.err.log',
    )
    const r = parseLaunchAgentPlist(xml)
    expect(r).toEqual({
      programArguments: ['/Applications/wechat-cc.app/Contents/MacOS/wechat_cc_desktop', '--daemon', 'run', '--dangerously'],
      stderrPath: '/Users/nate/.claude/channels/wechat/launchd.err.log',
    })
  })

  it('parses the older shape (app main binary named wechat-cc)', () => {
    const xml = plistWith(
      ['/Applications/wechat-cc.app/Contents/MacOS/wechat-cc', '--daemon', 'run'],
      '/Users/nate/.claude/channels/wechat/launchd.err.log',
    )
    const r = parseLaunchAgentPlist(xml)
    expect(r?.programArguments[0]).toBe('/Applications/wechat-cc.app/Contents/MacOS/wechat-cc')
    expect(r?.stderrPath).toBe('/Users/nate/.claude/channels/wechat/launchd.err.log')
  })

  it('returns null StandardErrorPath when the key is absent', () => {
    const xml = plistWith(['/Applications/wechat-cc.app/Contents/MacOS/wechat-cc', '--daemon', 'run'])
    const r = parseLaunchAgentPlist(xml)
    expect(r?.stderrPath).toBeNull()
  })

  it('returns null on malformed/unrelated XML', () => {
    expect(parseLaunchAgentPlist('<plist><dict><key>Label</key><string>com.wechat-cc.daemon</string></dict></plist>')).toBeNull()
    expect(parseLaunchAgentPlist('not xml at all')).toBeNull()
    expect(parseLaunchAgentPlist('')).toBeNull()
  })
})

// ── planSelfDeploy ───────────────────────────────────────────────────

describe('planSelfDeploy', () => {
  const baseInput = {
    platform: 'darwin' as NodeJS.Platform,
    homeDir: '/Users/nate',
    uid: 501,
    repoRoot: '/Users/nate/wechat-cc-cc-kit',
    stateDir: '/Users/nate/.claude/channels/wechat',
  }

  it('derives sidecar path from the plist main binary dir (arm64 default binary)', () => {
    const xml = plistWith(['/Applications/wechat-cc.app/Contents/MacOS/wechat_cc_desktop', '--daemon', 'run', '--dangerously'], '/Users/nate/.claude/channels/wechat/launchd.err.log')
    const plan = planSelfDeploy({ ...baseInput, arch: 'arm64', plistXml: xml })
    expect(plan.sidecarPath).toBe('/Applications/wechat-cc.app/Contents/MacOS/wechat-cc-cli')
    expect(plan.newBinaryPath).toBe('/Users/nate/wechat-cc-cc-kit/apps/desktop/src-tauri/binaries/wechat-cc-cli-aarch64-apple-darwin')
    expect(plan.prevPath).toBe(`${plan.sidecarPath}.prev`)
    expect(plan.tmpPath).toBe(`${plan.sidecarPath}.new`)
    expect(plan.serviceTarget).toBe('gui/501/com.wechat-cc.daemon')
    expect(plan.stderrLogPath).toBe('/Users/nate/.claude/channels/wechat/launchd.err.log')
    expect(plan.infoPath).toBe('/Users/nate/.claude/channels/wechat/internal-api-info.json')
    expect(plan.healthTimeoutMs).toBe(60_000)
    expect(plan.rollback).toBe(true)
  })

  // 1.7.5 改名迁移:包名 / 主二进制 / sidecar 都换了名字,路径里还带空格。
  describe('1.7.5 改名之后(exists 注入盘上实际情况)', () => {
    const NEW = '/Applications/Tendhearth CC.app/Contents/MacOS'
    const repoBin = (n: string) => `/Users/nate/wechat-cc-cc-kit/apps/desktop/src-tauri/binaries/${n}-aarch64-apple-darwin`

    it('新包:sidecar 叫 tendhearth-cc-cli,构建产物也挑新名字', () => {
      const disk = new Set([`${NEW}/Tendhearth CC`, `${NEW}/tendhearth-cc-cli`, repoBin('tendhearth-cc-cli')])
      const plan = planSelfDeploy({ ...baseInput, arch: 'arm64', plistXml: plistWith([`${NEW}/Tendhearth CC`, '--daemon', 'run']), exists: p => disk.has(p), signingIdentity: { name: 'Developer ID Application: X (T)', hash: 'A'.repeat(40) }, entitlementsPath: '/e.plist' })
      expect(plan.sidecarPath).toBe(`${NEW}/tendhearth-cc-cli`)
      expect(plan.newBinaryPath).toBe(repoBin('tendhearth-cc-cli'))
      expect(plan.signing?.appPath).toBe('/Applications/Tendhearth CC.app')
    })

    it('老包(或回滚到 1.7.4 后)里只有 wechat-cc-cli ⇒ 换那个名字,不往包里塞第二个 sidecar', () => {
      const old = '/Applications/wechat-cc.app/Contents/MacOS'
      const disk = new Set([`${old}/wechat_cc_desktop`, `${old}/wechat-cc-cli`, repoBin('tendhearth-cc-cli')])
      const plan = planSelfDeploy({ ...baseInput, arch: 'arm64', plistXml: plistWith([`${old}/wechat_cc_desktop`, '--daemon', 'run']), exists: p => disk.has(p) })
      expect(plan.sidecarPath).toBe(`${old}/wechat-cc-cli`)
    })

    it('plist 指向的主二进制已经不在(原地更新换了名 / app 改名搬家)⇒ launchagent_stale,不往死目录里部署', () => {
      const xml = plistWith(['/Applications/wechat-cc.app/Contents/MacOS/wechat_cc_desktop', '--daemon', 'run'])
      expect(() => planSelfDeploy({ ...baseInput, arch: 'arm64', plistXml: xml, exists: () => false })).toThrow('launchagent_stale')
      // --app 显式指定时不看 plist
      const plan = planSelfDeploy({ ...baseInput, arch: 'arm64', plistXml: xml, app: '/Applications/Tendhearth CC.app', exists: p => p === `${NEW}/tendhearth-cc-cli` })
      expect(plan.sidecarPath).toBe(`${NEW}/tendhearth-cc-cli`)
    })
  })

  it('x64 defaults to the x86_64-apple-darwin binary name', () => {
    const xml = plistWith(['/Applications/wechat-cc.app/Contents/MacOS/wechat-cc', '--daemon', 'run'])
    const plan = planSelfDeploy({ ...baseInput, arch: 'x64', plistXml: xml })
    expect(plan.newBinaryPath).toBe('/Users/nate/wechat-cc-cc-kit/apps/desktop/src-tauri/binaries/wechat-cc-cli-x86_64-apple-darwin')
  })

  it('honors an explicit --binary override', () => {
    const xml = plistWith(['/Applications/wechat-cc.app/Contents/MacOS/wechat-cc', '--daemon', 'run'])
    const plan = planSelfDeploy({ ...baseInput, arch: 'arm64', plistXml: xml, binary: '/tmp/custom-sidecar' })
    expect(plan.newBinaryPath).toBe('/tmp/custom-sidecar')
  })

  it('falls back to a default stderr log path when the plist has none', () => {
    const xml = plistWith(['/Applications/wechat-cc.app/Contents/MacOS/wechat-cc', '--daemon', 'run'])
    const plan = planSelfDeploy({ ...baseInput, arch: 'arm64', plistXml: xml })
    expect(plan.stderrLogPath).toBe('/Users/nate/.claude/channels/wechat/launchd.err.log')
  })

  it('--app overrides the plist-derived target', () => {
    const xml = plistWith(['/Applications/wechat-cc.app/Contents/MacOS/wechat-cc', '--daemon', 'run'])
    const plan = planSelfDeploy({ ...baseInput, arch: 'arm64', plistXml: xml, app: '/Users/nate/Downloads/wechat-cc.app' })
    expect(plan.sidecarPath).toBe('/Users/nate/Downloads/wechat-cc.app/Contents/MacOS/wechat-cc-cli')
  })

  it('--app works even with no plist at all', () => {
    const plan = planSelfDeploy({ ...baseInput, arch: 'arm64', plistXml: null, app: '/Users/nate/Downloads/wechat-cc.app' })
    expect(plan.sidecarPath).toBe('/Users/nate/Downloads/wechat-cc.app/Contents/MacOS/wechat-cc-cli')
  })

  it('--app given as the .app root joins Contents/MacOS', () => {
    const plan = planSelfDeploy({ ...baseInput, arch: 'arm64', plistXml: null, app: '/Users/nate/Downloads/wechat-cc.app' })
    expect(plan.sidecarPath).toBe('/Users/nate/Downloads/wechat-cc.app/Contents/MacOS/wechat-cc-cli')
  })

  it('--app given as an already-fully-qualified Contents/MacOS path does not double-nest', () => {
    const plan = planSelfDeploy({ ...baseInput, arch: 'arm64', plistXml: null, app: '/Users/nate/Downloads/wechat-cc.app/Contents/MacOS' })
    expect(plan.sidecarPath).toBe('/Users/nate/Downloads/wechat-cc.app/Contents/MacOS/wechat-cc-cli')
  })

  it('--app tolerates a trailing slash on a Contents/MacOS path', () => {
    const plan = planSelfDeploy({ ...baseInput, arch: 'arm64', plistXml: null, app: '/Users/nate/Downloads/wechat-cc.app/Contents/MacOS/' })
    expect(plan.sidecarPath).toBe('/Users/nate/Downloads/wechat-cc.app/Contents/MacOS/wechat-cc-cli')
  })

  it('throws launchagent_not_app_bundle for a dev-mode plist (bun + cli.ts, not an app bundle)', () => {
    // Shape buildServicePlan() emits for a source checkout before
    // `service install --binary` ever ran: ProgramArguments[0] is `bun` on
    // PATH (e.g. /opt/homebrew/bin/bun), argv[1] is the repo's cli.ts.
    const xml = plistWith(['/opt/homebrew/bin/bun', '/Users/nate/wechat-cc-cc-kit/cli.ts', 'run', '--dangerously'])
    expect(() => planSelfDeploy({ ...baseInput, arch: 'arm64', plistXml: xml }))
      .toThrow('launchagent_not_app_bundle')
  })

  it('throws launchagent_not_app_bundle when dirname is MacOS but argv[1] is still a .ts source file', () => {
    // Contrived, but pins the second half of the guard independently of the
    // first: a MacOS/-shaped dirname is not sufficient on its own.
    const xml = plistWith(['/Applications/wechat-cc.app/Contents/MacOS/bun', '/Users/nate/wechat-cc-cc-kit/cli.ts', 'run'])
    expect(() => planSelfDeploy({ ...baseInput, arch: 'arm64', plistXml: xml }))
      .toThrow('launchagent_not_app_bundle')
  })

  it('a real app-bundle plist with a leading flag (not a .ts path) as argv[1] is accepted', () => {
    const xml = plistWith(['/Applications/wechat-cc.app/Contents/MacOS/wechat_cc_desktop', '--daemon', 'run', '--dangerously'])
    const plan = planSelfDeploy({ ...baseInput, arch: 'arm64', plistXml: xml })
    expect(plan.sidecarPath).toBe('/Applications/wechat-cc.app/Contents/MacOS/wechat-cc-cli')
  })

  // ── 签名(2026-09-28:Developer ID 证书到手后,self deploy 换完 inode 顺手重签)──
  it('signingIdentity + entitlementsPath ⇒ plan.signing 指向 .app 根(MacOS 往上两级)', () => {
    const xml = plistWith(['/Applications/wechat-cc.app/Contents/MacOS/wechat_cc_desktop', '--daemon', 'run'])
    const plan = planSelfDeploy({ ...baseInput, arch: 'arm64', plistXml: xml, signingIdentity: { name: 'Developer ID Application: Nate Gu & Co LLC (9Y6JAPDP7A)', hash: '3E62EDBEEC908F8B905994E90C64C2457E4CA4AD' }, entitlementsPath: '/Users/nate/wechat-cc-cc-kit/apps/desktop/src-tauri/entitlements.plist' })
    expect(plan.signing).toEqual({
      identity: 'Developer ID Application: Nate Gu & Co LLC (9Y6JAPDP7A)',
      identityHash: '3E62EDBEEC908F8B905994E90C64C2457E4CA4AD',
      entitlementsPath: '/Users/nate/wechat-cc-cc-kit/apps/desktop/src-tauri/entitlements.plist',
      appPath: '/Applications/wechat-cc.app',
    })
  })

  it('没有身份 ⇒ signing null(照旧 ad-hoc);有身份没 entitlements ⇒ 也 null', () => {
    const xml = plistWith(['/Applications/wechat-cc.app/Contents/MacOS/wechat_cc_desktop', '--daemon', 'run'])
    expect(planSelfDeploy({ ...baseInput, arch: 'arm64', plistXml: xml }).signing).toBeNull()
    expect(planSelfDeploy({ ...baseInput, arch: 'arm64', plistXml: xml, signingIdentity: null, entitlementsPath: '/x/ent.plist' }).signing).toBeNull()
    expect(planSelfDeploy({ ...baseInput, arch: 'arm64', plistXml: xml, signingIdentity: { name: 'Developer ID Application: X (T)', hash: 'A'.repeat(40) }, entitlementsPath: null }).signing).toBeNull()
  })

  it('--app 给的是 Contents/MacOS 路径时 appPath 同样是 .app 根', () => {
    const plan = planSelfDeploy({ ...baseInput, arch: 'arm64', plistXml: null, app: '/Users/nate/Downloads/wechat-cc.app/Contents/MacOS/', signingIdentity: { name: 'Developer ID Application: X (T)', hash: 'A'.repeat(40) }, entitlementsPath: '/x/ent.plist' })
    expect(plan.signing?.appPath).toBe('/Users/nate/Downloads/wechat-cc.app')
  })

  it('throws self_deploy_unsupported_platform on non-darwin', () => {
    expect(() => planSelfDeploy({ ...baseInput, platform: 'win32', arch: 'x64', plistXml: null, app: '/x' }))
      .toThrow('self_deploy_unsupported_platform')
  })

  it('throws launchagent_not_found when there is no plist and no --app', () => {
    expect(() => planSelfDeploy({ ...baseInput, arch: 'arm64', plistXml: null }))
      .toThrow('launchagent_not_found')
  })

  it('throws launchagent_not_found when the plist fails to parse and no --app', () => {
    expect(() => planSelfDeploy({ ...baseInput, arch: 'arm64', plistXml: 'garbage' }))
      .toThrow('launchagent_not_found')
  })
})

// ── detectDeveloperIdIdentity ────────────────────────────────────────

describe('detectDeveloperIdIdentity', () => {
  // `-v` 只打「Valid identities only」这一节(过期的根本不在里面),真机长这样:
  const found = [
    '  1) 1111111111111111111111111111111111111111 "Apple Development: someone@example.com (ABC123)"',
    '  2) 3E62EDBEEC908F8B905994E90C64C2457E4CA4AD "Developer ID Application: Nate Gu & Co LLC (9Y6JAPDP7A)"',
    '     2 valid identities found',
  ].join('\n')

  it('从 security find-identity -v -p codesigning 里挑出 Developer ID Application 那张,连 SHA-1 一起', () => {
    const calls: string[][] = []
    const id = detectDeveloperIdIdentity((cmd, args) => { calls.push([cmd, ...args]); return { status: 0, stdout: found, stderr: '' } })
    expect(id).toEqual({ name: 'Developer ID Application: Nate Gu & Co LLC (9Y6JAPDP7A)', hash: '3E62EDBEEC908F8B905994E90C64C2457E4CA4AD' })
    expect(calls).toEqual([['security', 'find-identity', '-v', '-p', 'codesigning']])
  })

  // 换证书那阵子新旧两张同名同时有效:按名字 --sign 会被 codesign 以 ambiguous 拒掉,
  // 所以签名认 hash;这里挑第一张(钥匙串列的顺序),两张都能用。
  it('同名两张(证书续期窗口)⇒ 取第一张的 hash,不会歧义', () => {
    const twins = [
      '  1) AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA "Developer ID Application: Nate Gu & Co LLC (9Y6JAPDP7A)"',
      '  2) BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB "Developer ID Application: Nate Gu & Co LLC (9Y6JAPDP7A)"',
      '     2 valid identities found',
    ].join('\n')
    expect(detectDeveloperIdIdentity(() => ({ status: 0, stdout: twins, stderr: '' }))?.hash).toBe('A'.repeat(40))
  })

  it('只有 Apple Development / 一张都没有 / security 本身失败 ⇒ null', () => {
    const onlyDev = '  1) 1111111111111111111111111111111111111111 "Apple Development: someone@example.com (ABC123)"\n     1 valid identities found'
    expect(detectDeveloperIdIdentity(() => ({ status: 0, stdout: onlyDev, stderr: '' }))).toBeNull()
    expect(detectDeveloperIdIdentity(() => ({ status: 0, stdout: '     0 valid identities found', stderr: '' }))).toBeNull()
    expect(detectDeveloperIdIdentity(() => ({ status: 1, stdout: '', stderr: 'boom' }))).toBeNull()
  })
})

// ── resolveSigningInputs(cli 与自改流水线共用的那一层)────────────────

describe('resolveSigningInputs', () => {
  const found = '  1) 3E62EDBEEC908F8B905994E90C64C2457E4CA4AD "Developer ID Application: Nate Gu & Co LLC (9Y6JAPDP7A)"\n     1 valid identities found'
  const ID = { name: 'Developer ID Application: Nate Gu & Co LLC (9Y6JAPDP7A)', hash: '3E62EDBEEC908F8B905994E90C64C2457E4CA4AD' }
  it('有身份 + 仓库里有 entitlements.plist ⇒ 两个都给', () => {
    const r = resolveSigningInputs({ repoRoot: '/repo', disabled: false, spawnSync: () => ({ status: 0, stdout: found, stderr: '' }), exists: (p) => p === '/repo/apps/desktop/src-tauri/entitlements.plist' })
    expect(r).toEqual({ signingIdentity: ID, entitlementsPath: '/repo/apps/desktop/src-tauri/entitlements.plist' })
  })
  it('entitlements 不在(打包模式没仓库)⇒ entitlementsPath null,身份照给(plan 会判成不签)', () => {
    const r = resolveSigningInputs({ repoRoot: '/repo', disabled: false, spawnSync: () => ({ status: 0, stdout: found, stderr: '' }), exists: () => false })
    expect(r).toEqual({ signingIdentity: ID, entitlementsPath: null })
  })
  // 打包版的 CLI(`wechat-cc self deploy`,也就是手册里的标准回路)把 repoRoot 算成
  // .app 的 MacOS/ 目录,那里没有 entitlements.plist ⇒ 2026-09-28 首次从 dev 部署时
  // 一步签名都没跑。但 --binary 指的是 <repo>/apps/desktop/src-tauri/binaries/…,
  // entitlements.plist 就在 binaries/ 的上一级 —— 从那里找。
  it('repoRoot 旁没有 entitlements 时,从 --binary 所在 binaries/ 的上一级找', () => {
    const r = resolveSigningInputs({
      repoRoot: '/Applications/wechat-cc.app/Contents/MacOS', disabled: false,
      binaryPath: '/Users/nate/wechat-cc-cc-kit/apps/desktop/src-tauri/binaries/wechat-cc-cli-aarch64-apple-darwin',
      spawnSync: () => ({ status: 0, stdout: found, stderr: '' }),
      exists: (p) => p === '/Users/nate/wechat-cc-cc-kit/apps/desktop/src-tauri/entitlements.plist',
    })
    expect(r).toEqual({ signingIdentity: ID, entitlementsPath: '/Users/nate/wechat-cc-cc-kit/apps/desktop/src-tauri/entitlements.plist' })
  })

  it('repoRoot 那份优先;两处都没有 ⇒ null', () => {
    const both = resolveSigningInputs({ repoRoot: '/repo', disabled: false, binaryPath: '/other/apps/desktop/src-tauri/binaries/x', spawnSync: () => ({ status: 0, stdout: found, stderr: '' }), exists: () => true })
    expect(both.entitlementsPath).toBe('/repo/apps/desktop/src-tauri/entitlements.plist')
    const none = resolveSigningInputs({ repoRoot: '/repo', disabled: false, binaryPath: '/other/apps/desktop/src-tauri/binaries/x', spawnSync: () => ({ status: 0, stdout: found, stderr: '' }), exists: () => false })
    expect(none.entitlementsPath).toBeNull()
  })

  it('--no-sign ⇒ 连 security 都不问', () => {
    let asked = 0
    const r = resolveSigningInputs({ repoRoot: '/repo', disabled: true, spawnSync: () => { asked++; return { status: 0, stdout: found, stderr: '' } }, exists: () => true })
    expect(r).toEqual({ signingIdentity: null, entitlementsPath: null })
    expect(asked).toBe(0)
  })
})

// ── executeSelfDeploy ────────────────────────────────────────────────

interface Harness {
  dir: string
  plan: SelfDeployPlan
  deps: SelfDeployDeps
  kickstartCalls: number
  printCalls: number
  setDaemonHealthyAfterKickstart(n: number): void
  neverHealthy(): void
  /** Make the sidecar currently on disk fail `--version` (the crash-loop
   *  machine state `self deploy` is usually run to get out of). */
  breakCurrentSidecar(): void
  /** Every `codesign` invocation: its args plus what the live sidecar held at that moment. */
  codesignCalls: Array<{ args: string[]; sidecarContentAtCall: string }>
  /** Turn signing on (plan.signing) with a fake identity + entitlements file. */
  enableSigning(): void
  /** Make `codesign` fail for the sidecar ('sidecar'), every .app seal ('app'), or only the first .app seal ('app-once'). */
  failCodesign(which: 'sidecar' | 'app' | 'app-once'): void
  /** The freshly signed `<sidecar>.new` dies on `--version` (hardened runtime without the right entitlements). */
  killSignedSidecar(): void
}

// Real tmp dir + real fs (via defaultSelfDeployDeps().fs / .readFileToken /
// .now), but fake spawnSync + fetch + a fast sleep — per the brief: the
// swap/rename/inode behaviour must be real, the launchd + HTTP world is
// simulated.
function makeHarness(): Harness {
  const dir = mkdtempSync(join(tmpdir(), 'self-deploy-test-'))
  const macosDir = join(dir, 'app', 'Contents', 'MacOS')
  const buildDir = join(dir, 'build')
  const stateDir = join(dir, 'state')
  mkdirSync(macosDir, { recursive: true })
  mkdirSync(buildDir, { recursive: true })
  mkdirSync(stateDir, { recursive: true })

  const sidecarPath = join(macosDir, 'wechat-cc-cli')
  const newBinaryPath = join(buildDir, 'wechat-cc-cli-new')
  writeFileSync(sidecarPath, 'OLD_BINARY_CONTENT')
  writeFileSync(newBinaryPath, 'NEW_BINARY_CONTENT')

  const infoPath = join(stateDir, 'internal-api-info.json')
  const tokenFilePath = join(stateDir, 'internal-token')
  const operatorTokenFilePath = join(stateDir, 'operator-token')
  writeFileSync(tokenFilePath, 'test-token-123')
  writeFileSync(operatorTokenFilePath, 'operator-token-456')

  const stderrLogPath = join(dir, 'launchd.err.log')
  writeFileSync(stderrLogPath, Array.from({ length: 60 }, (_, i) => `log line ${i}`).join('\n'))

  const plan: SelfDeployPlan = {
    platform: 'darwin',
    sidecarPath,
    newBinaryPath,
    prevPath: `${sidecarPath}.prev`,
    tmpPath: `${sidecarPath}.new`,
    serviceTarget: 'gui/501/com.wechat-cc.daemon',
    stderrLogPath,
    infoPath,
    healthTimeoutMs: 300,
    rollback: true,
    signing: null,
  }

  let kickstartCalls = 0
  let printCalls = 0
  let healthyAfterKickstart = 1 // by default the very first kickstart brings up a healthy daemon
  let alwaysUnhealthy = false
  let brokenCurrentSidecar = false
  const codesignCalls: Array<{ args: string[]; sidecarContentAtCall: string }> = []
  let codesignFails: 'sidecar' | 'app' | 'app-once' | null = null
  let signedSidecarDies = false
  const entitlementsPath = join(dir, 'entitlements.plist')
  const appPath = join(dir, 'app')

  const real = defaultSelfDeployDeps()

  const deps: SelfDeployDeps = {
    ...real,
    taskGate: async () => null,
    log: () => {},
    sleep: () => new Promise((resolve) => setTimeout(resolve, 3)),
    spawnSync(cmd, args, opts) {
      if (cmd === newBinaryPath && args[0] === '--version') {
        return { status: 0, stdout: 'wechat-cc-cli 9.9.9-test\n', stderr: '' }
      }
      // The sidecar currently installed — probed before the backup step so
      // a broken (crash-looping) sidecar never overwrites a good `.prev`.
      // `brokenCurrentSidecar` simulates exactly that machine state.
      if (cmd === sidecarPath && args[0] === '--version') {
        if (brokenCurrentSidecar) return { status: null, stdout: '', stderr: 'Killed: 9' }
        return { status: 0, stdout: 'wechat-cc-cli 9.9.8-old\n', stderr: '' }
      }
      if (cmd === `${sidecarPath}.prev` && args[0] === '--version') {
        return { status: 0, stdout: 'wechat-cc-cli 9.9.8-old\n', stderr: '' }
      }
      // The staged copy, probed again AFTER codesign: a hardened-runtime
      // binary missing its JIT entitlements is SIGKILLed right here, before
      // anything goes live.
      // 探的是包外的一份复制件(2026-12-15):从包里执行会让 Gatekeeper 按「被改动的 app」弹框。
      if (basename(cmd).startsWith(`${basename(sidecarPath)}.new.probe-`) && args[0] === '--version') {
        signedProbeTimeouts.push(opts?.timeoutMs)
        signedProbes.push({ path: cmd, content: readFileSync(cmd, 'utf8') })
        if (signedSidecarDies) return { status: null, stdout: '', stderr: 'Killed: 9' }
        return { status: 0, stdout: 'wechat-cc-cli 9.9.9-test\n', stderr: '' }
      }
      if (cmd === 'codesign') {
        codesignCalls.push({ args: [...args], sidecarContentAtCall: readFileSync(sidecarPath, 'utf8') })
        const target = args[args.length - 1]!
        const isApp = target === appPath
        const appSealsSoFar = codesignCalls.filter((c) => c.args.at(-1) === appPath).length
        if ((codesignFails === 'app' && isApp) || (codesignFails === 'sidecar' && !isApp) || (codesignFails === 'app-once' && isApp && appSealsSoFar === 1)) {
          return { status: 1, stdout: '', stderr: `${target}: errSecInternalComponent` }
        }
        return { status: 0, stdout: '', stderr: '' }
      }
      if (cmd === 'launchctl' && args[0] === 'kickstart') {
        kickstartCalls++
        // Simulate the newly (re)started daemon rewriting internal-api-info.json
        // shortly after launchd brings it up — mtime deliberately bumped into
        // the future so it's unambiguously later than the `since` capture,
        // regardless of filesystem mtime resolution.
        writeFileSync(infoPath, JSON.stringify({ baseUrl: 'http://127.0.0.1:9', tokenFilePath, operatorTokenFilePath }))
        const bumped = new Date(Date.now() + 50 * kickstartCalls)
        utimesSync(infoPath, bumped, bumped)
        return { status: 0, stdout: '', stderr: '' }
      }
      if (cmd === 'launchctl' && args[0] === 'print') {
        printCalls++
        return {
          status: 0,
          stdout: [
            'com.wechat-cc.daemon = {',
            '  state = running',
            '  last exit reason = SIGKILL',
            '  runs = 3',
            '  some unrelated line',
            '}',
          ].join('\n'),
          stderr: '',
        }
      }
      return { status: 1, stdout: '', stderr: `unexpected spawnSync(${cmd})` }
    },
    fetch: (async () => {
      const healthy = alwaysUnhealthy ? false : kickstartCalls >= healthyAfterKickstart
      if (!healthy) {
        return { ok: false, status: 503, json: async () => ({}) } as Response
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, version: { cli: '9.9.9-test', head: null, boot_at: 'x' } }),
      } as Response
    }) as unknown as typeof fetch,
  }

  return {
    dir,
    plan,
    deps,
    get kickstartCalls() { return kickstartCalls },
    get printCalls() { return printCalls },
    setDaemonHealthyAfterKickstart(n: number) { healthyAfterKickstart = n },
    neverHealthy() { alwaysUnhealthy = true },
    breakCurrentSidecar() { brokenCurrentSidecar = true },
    codesignCalls,
    enableSigning() {
      writeFileSync(entitlementsPath, '<plist/>')
      plan.signing = { identity: 'Developer ID Application: Test Co (TEAM1234)', identityHash: 'C'.repeat(40), entitlementsPath, appPath }
    },
    failCodesign(which) { codesignFails = which },
    killSignedSidecar() { signedSidecarDies = true },
  } as Harness
}

const harnesses: string[] = []
const signedProbeTimeouts: Array<number | undefined> = []
const signedProbes: Array<{ path: string; content: string }> = []
afterEach(() => {
  for (const d of harnesses.splice(0)) rmSync(d, { recursive: true, force: true })
})

function harness(): Harness {
  const h = makeHarness()
  harnesses.push(h.dir)
  return h
}

describe('executeSelfDeploy', () => {
  it('rechecks an automatic target after waiting for tasks and before changing live binaries', async () => {
    const h = harness()
    const order: string[] = []
    h.deps.taskGate = async () => { order.push('tasks'); return null }
    h.deps.confirmTarget = () => { order.push('target'); return '已安装版本已变化' }
    const result = await executeSelfDeploy(h.plan, h.deps)
    expect(order).toEqual(['tasks', 'target'])
    expect(result).toMatchObject({ ok: false, blocked: 'target' })
    expect(h.kickstartCalls).toBe(0)
    expect(readFileSync(h.plan.sidecarPath, 'utf8')).toBe('OLD_BINARY_CONTENT')
    expect(existsSync(h.plan.prevPath)).toBe(false)
  })

  it('refuses busy tasks before changing the app or restarting the daemon', async () => {
    const h = harness()
    Object.assign(h.deps, { taskGate: async () => '有 1 件在跑；请用 --wait-tasks 或 --force。' })
    const result = await executeSelfDeploy(h.plan, h.deps)
    expect(result.ok).toBe(false)
    expect(result.blocked).toBe('tasks')
    expect(result.steps).toEqual([{ name: 'tasks', ok: false, detail: expect.stringContaining('有 1 件在跑') }])
    expect(h.kickstartCalls).toBe(0)
    expect(readFileSync(h.plan.sidecarPath, 'utf8')).toBe('OLD_BINARY_CONTENT')
    expect(existsSync(h.plan.prevPath)).toBe(false)
  })

  it('succeeds: backs up, swaps to a new inode, kickstarts once, passes health', async () => {
    const h = harness()
    // inode isn't a meaningful concept on Windows (no real self-deploy
    // target there anyway — darwin/launchd only); guard just those two
    // assertions so the rest of this test still runs on every platform.
    const originalIno = process.platform !== 'win32' ? statSync(h.plan.sidecarPath).ino : null

    const result = await executeSelfDeploy(h.plan, h.deps)

    expect(result.ok).toBe(true)
    expect(result.exitCode).toBe(0)
    expect(result.version).toBe('wechat-cc-cli 9.9.9-test')
    expect(h.kickstartCalls).toBe(1)
    expect(readFileSync(h.plan.prevPath, 'utf8')).toBe('OLD_BINARY_CONTENT')
    expect(readFileSync(h.plan.sidecarPath, 'utf8')).toBe('NEW_BINARY_CONTENT')
    if (process.platform !== 'win32') expect(statSync(h.plan.sidecarPath).ino).not.toBe(originalIno)
    expect(result.steps.map((s) => s.name)).toEqual(['preflight', 'stage', 'backup', 'swap', 'restart', 'health'])
    expect(result.steps.every((s) => s.ok)).toBe(true)
  })

  it('installs the onnxruntime libraries next to the sidecar (signed, fresh inode, before the app seal); a missing build is skipped', async () => {
    const h = harness()
    h.enableSigning()
    const frameworks = join(h.dir, 'frameworks'); mkdirSync(frameworks)
    const macos = dirname(h.plan.sidecarPath)
    writeFileSync(join(frameworks, 'binding-aarch64'), 'BINDING')
    h.plan.companions = [
      { from: join(frameworks, 'binding-aarch64'), to: join(macos, 'libonnxruntime_binding.dylib') },
      { from: join(frameworks, 'missing-aarch64'), to: join(macos, 'libonnxruntime.1.24.3.dylib') },
    ]
    const result = await executeSelfDeploy(h.plan, h.deps)
    expect(result.ok).toBe(true)
    expect(readFileSync(join(macos, 'libonnxruntime_binding.dylib'), 'utf8')).toBe('BINDING')
    expect(existsSync(join(macos, 'libonnxruntime.1.24.3.dylib'))).toBe(false)
    expect(result.steps.find(s => s.name === 'native')).toMatchObject({ ok: true, detail: 'libonnxruntime_binding.dylib' })
    const targets = h.codesignCalls.map(c => c.args.at(-1))
    const libSign = h.codesignCalls.find(c => c.args.at(-1) === join(macos, 'libonnxruntime_binding.dylib.new'))!
    expect(libSign.args).toEqual(expect.arrayContaining(['--options', 'runtime', '--timestamp']))
    expect(targets.indexOf(join(macos, 'libonnxruntime_binding.dylib.new'))).toBeLessThan(targets.lastIndexOf(h.plan.signing!.appPath))
  })

  it('a library that fails to sign does not block the deploy', async () => {
    const h = harness()
    const frameworks = join(h.dir, 'frameworks'); mkdirSync(frameworks)
    const macos = dirname(h.plan.sidecarPath)
    writeFileSync(join(frameworks, 'b'), 'BINDING')
    h.plan.companions = [{ from: join(frameworks, 'b'), to: join(macos, 'libonnxruntime_binding.dylib') }]
    h.failCodesign('sidecar')
    const result = await executeSelfDeploy(h.plan, h.deps)
    expect(result.ok).toBe(true)
    expect(result.steps.find(s => s.name === 'native')?.detail).toMatch(/^partial: libonnxruntime_binding\.dylib: codesign exited 1/)
    expect(existsSync(join(macos, 'libonnxruntime_binding.dylib'))).toBe(false)
    expect(existsSync(join(macos, 'libonnxruntime_binding.dylib.new'))).toBe(false)
  })

  it('rolls back when health never passes on the new binary, and reports diagnostics', async () => {
    const h = harness()
    // Never healthy on the first kickstart (the "bad new binary"); healthy
    // again starting from the 2nd kickstart (the rollback).
    h.setDaemonHealthyAfterKickstart(2)

    const result = await executeSelfDeploy(h.plan, h.deps)

    expect(result.ok).toBe(false)
    expect(result.exitCode).toBe(1)
    expect(result.rolledBack).toBe(true)
    expect(h.kickstartCalls).toBe(2)
    expect(readFileSync(h.plan.sidecarPath, 'utf8')).toBe('OLD_BINARY_CONTENT')
    expect(result.diagnostics).toBeDefined()
    expect(result.diagnostics).toContain('last exit reason = SIGKILL')
    expect(result.diagnostics).toContain('log line 59')
    expect(h.printCalls).toBe(1)
  })

  it('每次 kickstart 之前都先写「计划内重启」纸条(部署 + 回滚),新 daemon 就不在微信里播报', async () => {
    const h = harness()
    h.setDaemonHealthyAfterKickstart(2)
    const marks: Array<{ stateDir: string; reason: string; kickstartsSoFar: number }> = []
    h.deps.markPlannedRestart = (stateDir, reason) => { marks.push({ stateDir, reason, kickstartsSoFar: h.kickstartCalls }) }

    await executeSelfDeploy(h.plan, h.deps)

    expect(marks.map((m) => m.reason)).toEqual(['self-deploy', 'self-deploy-rollback'])
    // 纸条落在 kickstart 之前(第 n 次 kickstart 时已有 n 张纸条)。
    expect(marks.map((m) => m.kickstartsSoFar)).toEqual([0, 1])
    // 状态目录 = internal-api-info.json 所在目录(daemon 开机读它的地方)。
    // 用 join 回拼来比:win32 上路径是反斜杠,这条曾在 CI windows 上抓到纸条写到 '/' 的 bug。
    expect(marks.map((m) => join(m.stateDir, 'internal-api-info.json'))).toEqual([h.plan.infoPath, h.plan.infoPath])
  })

  it('does not roll back when rollback:false', async () => {
    const h = harness()
    h.plan.rollback = false
    h.neverHealthy()

    const result = await executeSelfDeploy(h.plan, h.deps)

    expect(result.ok).toBe(false)
    expect(result.exitCode).toBe(1)
    expect(result.rolledBack).toBe(false)
    expect(h.kickstartCalls).toBe(1)
    // sidecar was swapped and never restored
    expect(readFileSync(h.plan.sidecarPath, 'utf8')).toBe('NEW_BINARY_CONTENT')
  })

  it('preflight failure touches no files', async () => {
    const h = harness()
    h.deps.spawnSync = (cmd, args) => {
      if (cmd === h.plan.newBinaryPath && args[0] === '--version') return { status: 1, stdout: '', stderr: 'bad binary' }
      return { status: 1, stdout: '', stderr: 'unexpected' }
    }

    const result = await executeSelfDeploy(h.plan, h.deps)

    expect(result.ok).toBe(false)
    expect(result.exitCode).toBe(1)
    expect(result.steps).toEqual([{ name: 'preflight', ok: false, detail: expect.stringContaining('bad binary') }])
    expect(readFileSync(h.plan.sidecarPath, 'utf8')).toBe('OLD_BINARY_CONTENT')
    const { existsSync } = await import('node:fs')
    expect(existsSync(h.plan.prevPath)).toBe(false)
  })

  // ── C1 (2026-09-18 review): the rollback recipe must not eat its own
  // backup. `self deploy --binary <sidecar>.prev` used to (1) copy the
  // CURRENT broken sidecar over `.prev`, destroying the good bytes, then
  // (2) "install" that now-broken `.prev`. Both of these pin the fix.
  it('--binary <sidecar>.prev installs the backup and leaves .prev untouched', async () => {
    const h = harness()
    // A real machine gets here after a bad deploy: `.prev` holds the last
    // known good binary, the live sidecar is the broken one.
    writeFileSync(h.plan.prevPath, 'GOOD_OLD_BINARY')
    writeFileSync(h.plan.sidecarPath, 'BROKEN_BINARY')
    h.plan.newBinaryPath = h.plan.prevPath
    h.breakCurrentSidecar()

    const result = await executeSelfDeploy(h.plan, h.deps)

    expect(result.ok).toBe(true)
    // The good binary is live...
    expect(readFileSync(h.plan.sidecarPath, 'utf8')).toBe('GOOD_OLD_BINARY')
    // ...and the backup still holds it (not the broken sidecar we replaced).
    expect(readFileSync(h.plan.prevPath, 'utf8')).toBe('GOOD_OLD_BINARY')
    const backup = result.steps.find((s) => s.name === 'backup')!
    expect(backup.ok).toBe(true)
    expect(backup.detail).toContain('skipped')
  })

  it('a broken current sidecar never overwrites the backup', async () => {
    const h = harness()
    writeFileSync(h.plan.prevPath, 'GOOD_OLD_BINARY')
    writeFileSync(h.plan.sidecarPath, 'BROKEN_BINARY')
    h.breakCurrentSidecar()

    const result = await executeSelfDeploy(h.plan, h.deps)

    expect(result.ok).toBe(true)
    expect(readFileSync(h.plan.sidecarPath, 'utf8')).toBe('NEW_BINARY_CONTENT')
    expect(readFileSync(h.plan.prevPath, 'utf8')).toBe('GOOD_OLD_BINARY')
    expect(result.steps.find((s) => s.name === 'backup')).toEqual({
      name: 'backup', ok: true, detail: 'kept previous backup: current sidecar is broken',
    })
  })

  it('rollback health expects the OLD version, so a good rollback prints no version mismatch', async () => {
    const h = harness()
    h.setDaemonHealthyAfterKickstart(2)
    // Health reports the version the OLD binary announces (9.9.8-old) once
    // the rollback is live — preflight's 9.9.9-test must not be what the
    // rollback gate compares against.
    h.deps.fetch = (async () => ({
      ok: h.kickstartCalls >= 2,
      status: h.kickstartCalls >= 2 ? 200 : 503,
      json: async () => ({ ok: true, version: { cli: 'wechat-cc-cli 9.9.8-old' } }),
    })) as unknown as typeof fetch

    const result = await executeSelfDeploy(h.plan, h.deps)

    expect(result.rolledBack).toBe(true)
    const rollbackHealth = result.steps.find((s) => s.name === 'rollback_health')!
    expect(rollbackHealth.ok).toBe(true)
    expect(rollbackHealth.detail ?? '').not.toContain('mismatch')
  })

  // 2026-09-22:`--version` 开始带构建 sha(`1.7.0 (63edf14c)`),而健康接口把它分成
  // cli + head 两格。整行相等的老比较从此永远不成立 —— 门照样绿,却每次部署都打一行
  // 假的 "version mismatch"。这两条钉住:该静的时候静,该响的时候响。
  it('带构建 sha 的版本行对上 cli+head 两格时,不报 mismatch', async () => {
    const h = harness()
    h.setDaemonHealthyAfterKickstart(1)
    const inner = h.deps.spawnSync
    h.deps.spawnSync = ((cmd: string, args: string[]) => {
      if (cmd === h.plan.newBinaryPath && args[0] === '--version') return { status: 0, stdout: '1.7.0 (63edf14c)\n', stderr: '' }
      return inner(cmd, args)
    }) as typeof h.deps.spawnSync
    h.deps.fetch = (async () => ({
      ok: true, status: 200,
      json: async () => ({ ok: true, version: { cli: '1.7.0', head: '63edf14c' } }),
    })) as unknown as typeof fetch

    const health = (await executeSelfDeploy(h.plan, h.deps)).steps.find((x) => x.name === 'health')!
    expect(health.ok).toBe(true)
    expect(health.detail ?? '').not.toContain('mismatch')
    expect(health.detail).toBe('1.7.0 (63edf14c)')
  })

  it('跑着的构建 sha 与刚装的对不上时,照报 mismatch —— 这正是加 sha 的目的', async () => {
    const h = harness()
    h.setDaemonHealthyAfterKickstart(1)
    const inner = h.deps.spawnSync
    h.deps.spawnSync = ((cmd: string, args: string[]) => {
      if (cmd === h.plan.newBinaryPath && args[0] === '--version') return { status: 0, stdout: '1.7.0 (63edf14c)\n', stderr: '' }
      return inner(cmd, args)
    }) as typeof h.deps.spawnSync
    h.deps.fetch = (async () => ({
      ok: true, status: 200,
      json: async () => ({ ok: true, version: { cli: '1.7.0', head: 'deadbeef' } }),
    })) as unknown as typeof fetch

    const health = (await executeSelfDeploy(h.plan, h.deps)).steps.find((x) => x.name === 'health')!
    expect(health.detail ?? '').toContain('mismatch')
    expect(health.detail ?? '').toContain('deadbeef')
  })

  // ── 签名(2026-09-28)──────────────────────────────────────────────
  it('没有 signing ⇒ 一次 codesign 都不跑(照旧 ad-hoc)', async () => {
    const h = harness()
    const result = await executeSelfDeploy(h.plan, h.deps)
    expect(result.ok).toBe(true)
    expect(h.codesignCalls).toEqual([])
    expect(result.steps.map((s) => s.name)).toEqual(['preflight', 'stage', 'backup', 'swap', 'restart', 'health'])
  })

  it('有 signing:先签 <sidecar>.new(换活之前),换完 inode 再给 .app 重封,然后才 kickstart', async () => {
    const h = harness()
    h.enableSigning()

    const result = await executeSelfDeploy(h.plan, h.deps)

    expect(result.ok).toBe(true)
    expect(result.steps.map((s) => s.name)).toEqual(['preflight', 'stage', 'sign', 'backup', 'swap', 'seal', 'restart', 'health'])
    expect(result.steps.every((s) => s.ok)).toBe(true)
    // 刚重签的第一次启动要等 Gatekeeper 评估:探测给 30s,不是 5s(10-13 真机负载 ~50 时被 5s 误杀)
    expect(signedProbeTimeouts.at(-1)).toBe(30_000)
    expect(h.codesignCalls).toHaveLength(2)
    const [sidecar, app] = h.codesignCalls
    // 1st: the staged copy, with hardened runtime + entitlements + the CLI identifier, while the OLD sidecar is still live
    // --sign takes the SHA-1, never the display name: during a certificate renewal two
    // valid certs share the name and codesign refuses with "ambiguous".
    expect(sidecar!.args).toEqual([
      '--force', '--sign', 'C'.repeat(40), '--options', 'runtime',
      '--entitlements', h.plan.signing!.entitlementsPath, '--identifier', 'com.tendhearth.wechat-cc.cli', h.plan.tmpPath,
    ])
    expect(sidecar!.sidecarContentAtCall).toBe('OLD_BINARY_CONTENT')
    // 2nd: the .app bundle re-sealed AFTER the rename (new sidecar already in place), no --deep
    expect(app!.args).toEqual([
      '--force', '--sign', 'C'.repeat(40), '--options', 'runtime',
      '--entitlements', h.plan.signing!.entitlementsPath, h.plan.signing!.appPath,
    ])
    expect(app!.sidecarContentAtCall).toBe('NEW_BINARY_CONTENT')
    expect(h.kickstartCalls).toBe(1)
  })

  // 2026-12-15 真机:底包是公证过的发行版时,从 `.app` 里执行刚签的 `<sidecar>.new`(这一刻整包封条是破的)
  // 会让 Gatekeeper 弹确认框、进程一直等人点 —— 探测 30 秒超时,主人屏幕上留下一个系统弹窗。
  it('签完的探测在包外面跑:执行的是 <sidecar>.new 的一份复制件,不在 .app 里,探完就删', async () => {
    const h = harness()
    h.enableSigning()
    const before = signedProbes.length

    const result = await executeSelfDeploy(h.plan, h.deps)

    expect(result.ok).toBe(true)
    expect(signedProbes.length).toBe(before + 1)
    const probe = signedProbes.at(-1)!
    expect(probe.path).not.toBe(h.plan.tmpPath)
    expect(probe.path.startsWith(h.plan.signing!.appPath)).toBe(false)
    // 复制的就是签过的那一份,不是构建产物或现役 sidecar
    expect(probe.content).toBe('NEW_BINARY_CONTENT')
    expect(existsSync(probe.path)).toBe(false)
  })

  it('探测失败(签过的二进制跑不起来)时,包外的复制件也删掉', async () => {
    const h = harness()
    h.enableSigning()
    h.killSignedSidecar()
    const before = signedProbes.length

    const result = await executeSelfDeploy(h.plan, h.deps)

    expect(result.ok).toBe(false)
    expect(signedProbes.length).toBe(before + 1)
    expect(existsSync(signedProbes.at(-1)!.path)).toBe(false)
  })

  // 评审(2026-09-28):回滚装的是 `.prev` —— 它已经活过,带什么签名都能跑。再给它
  // 签一次等于给回滚多开一条失败路(钥匙串首次授权框超时、errSecInternalComponent、
  // 被回滚的那次改动恰好改了 entitlements.plist),坏二进制反而留在台上。跳过。
  it('--binary <sidecar>.prev(回滚配方)不重签 sidecar,只重封 .app', async () => {
    const h = harness()
    h.enableSigning()
    writeFileSync(h.plan.prevPath, 'GOOD_OLD_BINARY')
    writeFileSync(h.plan.sidecarPath, 'BROKEN_BINARY')
    h.plan.newBinaryPath = h.plan.prevPath
    h.breakCurrentSidecar()

    const result = await executeSelfDeploy(h.plan, h.deps)

    expect(result.ok).toBe(true)
    expect(result.steps.map((s) => s.name)).toEqual(['preflight', 'stage', 'sign', 'backup', 'swap', 'seal', 'restart', 'health'])
    expect(result.steps.find((s) => s.name === 'sign')).toEqual({ name: 'sign', ok: true, detail: 'skipped: deploying from the backup itself' })
    expect(h.codesignCalls.map((c) => c.args.at(-1))).toEqual([h.plan.signing!.appPath])
    expect(readFileSync(h.plan.sidecarPath, 'utf8')).toBe('GOOD_OLD_BINARY')
  })

  it('签 sidecar 失败 ⇒ 退 1、什么都没换活、没备份、没 kickstart、.new 已清掉', async () => {
    const h = harness()
    h.enableSigning()
    h.failCodesign('sidecar')

    const result = await executeSelfDeploy(h.plan, h.deps)

    expect(result.ok).toBe(false)
    expect(result.exitCode).toBe(1)
    expect(result.steps.map((s) => s.name)).toEqual(['preflight', 'stage', 'sign'])
    expect(result.steps.at(-1)).toMatchObject({ name: 'sign', ok: false, detail: expect.stringContaining('errSecInternalComponent') })
    expect(readFileSync(h.plan.sidecarPath, 'utf8')).toBe('OLD_BINARY_CONTENT')
    const { existsSync } = await import('node:fs')
    expect(existsSync(h.plan.prevPath)).toBe(false)
    expect(existsSync(h.plan.tmpPath)).toBe(false)
    expect(h.kickstartCalls).toBe(0)
  })

  it('codesign 半途被杀留下的 .new.cstemp 一起清掉(否则以后每次重封 .app 都被它绊倒)', async () => {
    const h = harness()
    h.enableSigning()
    h.failCodesign('sidecar')
    const inner = h.deps.spawnSync
    h.deps.spawnSync = ((cmd: string, args: string[]) => {
      if (cmd === 'codesign') writeFileSync(`${h.plan.tmpPath}.cstemp`, 'half-written')
      return inner(cmd, args)
    }) as typeof h.deps.spawnSync

    await executeSelfDeploy(h.plan, h.deps)

    const { existsSync } = await import('node:fs')
    expect(existsSync(`${h.plan.tmpPath}.cstemp`)).toBe(false)
  })

  it('签完的 .new 自己 --version 就被杀(hardened runtime 缺 entitlement)⇒ 同样在换活之前止损', async () => {
    const h = harness()
    h.enableSigning()
    h.killSignedSidecar()

    const result = await executeSelfDeploy(h.plan, h.deps)

    expect(result.ok).toBe(false)
    expect(result.exitCode).toBe(1)
    expect(result.steps.at(-1)).toMatchObject({ name: 'sign', ok: false, detail: expect.stringContaining('Killed: 9') })
    expect(readFileSync(h.plan.sidecarPath, 'utf8')).toBe('OLD_BINARY_CONTENT')
    expect(h.kickstartCalls).toBe(0)
  })

  // 评审(2026-09-28,minor):seal 失败发生在 kickstart 之前 —— 老 daemon 还在跑、一次
  // 都没被打断。所以这不是「回滚」而是「部署没发生」:把 .prev 的字节换回来、重封,
  // 不 kickstart;`--no-rollback` 也一样(那个开关管的是健康门之后的事)。以前走回滚
  // 路会白白重启两次,而 --no-rollback 时会把一个没验过的 sidecar 留在盘上。
  it('.app 重封失败 ⇒ 部署没发生:换回 .prev、重封、不 kickstart', async () => {
    const h = harness()
    h.enableSigning()
    h.failCodesign('app-once')

    const result = await executeSelfDeploy(h.plan, h.deps)

    expect(result.ok).toBe(false)
    expect(result.exitCode).toBe(1)
    expect(result.rolledBack).toBe(true)
    expect(result.steps.map((s) => s.name)).toEqual(['preflight', 'stage', 'sign', 'backup', 'swap', 'seal', 'restore_swap', 'restore_seal'])
    expect(result.steps.find((s) => s.name === 'seal')!.ok).toBe(false)
    expect(result.steps.find((s) => s.name === 'restore_seal')!.ok).toBe(true)
    expect(readFileSync(h.plan.sidecarPath, 'utf8')).toBe('OLD_BINARY_CONTENT')
    expect(h.kickstartCalls).toBe(0)
    expect(h.codesignCalls.map((c) => c.args.at(-1))).toEqual([h.plan.tmpPath, h.plan.signing!.appPath, h.plan.signing!.appPath])
    expect(h.codesignCalls[2]!.sidecarContentAtCall).toBe('OLD_BINARY_CONTENT')
    expect(result.diagnostics).toBeUndefined()
  })

  it('.app 重封失败 + --no-rollback:同样换回 .prev、不 kickstart(盘上不留没验过的 sidecar)', async () => {
    const h = harness()
    h.enableSigning()
    h.plan.rollback = false
    h.failCodesign('app')

    const result = await executeSelfDeploy(h.plan, h.deps)

    expect(result.exitCode).toBe(1)
    expect(readFileSync(h.plan.sidecarPath, 'utf8')).toBe('OLD_BINARY_CONTENT')
    expect(h.kickstartCalls).toBe(0)
    // the re-seal fails too here — recorded, the old bytes are back regardless
    expect(result.steps.find((s) => s.name === 'restore_seal')!.ok).toBe(false)
    expect(result.rolledBack).toBe(true)
  })

  it('健康门不过回滚时,换回 .prev 后 .app 再重封一次', async () => {
    const h = harness()
    h.enableSigning()
    h.setDaemonHealthyAfterKickstart(2)

    const result = await executeSelfDeploy(h.plan, h.deps)

    expect(result.rolledBack).toBe(true)
    expect(result.exitCode).toBe(1)
    const names = result.steps.map((s) => s.name)
    expect(names.slice(-4)).toEqual(['rollback_swap', 'rollback_seal', 'rollback_restart', 'rollback_health'])
    expect(result.steps.find((s) => s.name === 'rollback_seal')!.ok).toBe(true)
    expect(h.codesignCalls.map((c) => c.args.at(-1))).toEqual([h.plan.tmpPath, h.plan.signing!.appPath, h.plan.signing!.appPath])
    expect(h.codesignCalls[2]!.sidecarContentAtCall).toBe('OLD_BINARY_CONTENT')
  })

  it('exits 3 when rollback itself cannot confirm health', async () => {
    const h = harness()
    h.neverHealthy()

    const result = await executeSelfDeploy(h.plan, h.deps)

    expect(result.ok).toBe(false)
    expect(result.exitCode).toBe(3)
    expect(result.rolledBack).toBe(true)
    expect(h.kickstartCalls).toBe(2)
    // rollback still restored the old binary even though health couldn't be confirmed
    expect(readFileSync(h.plan.sidecarPath, 'utf8')).toBe('OLD_BINARY_CONTENT')
  })
})

// ── 内置插件(2026-09-30 回归)────────────────────────────────────────
// 09-11 起打包版 daemon 一个插件都没加载,self deploy 照样一路绿。两件事:
// ① 部署顺手把源码 checkout 里的插件目录登记成状态目录里的来源(换 sidecar /
//   重打 .app 都不丢);② 健康门看 /v1/health.plugins,主人开着的插件丢了 ⇒ 红 + 回滚。
describe('executeSelfDeploy — plugins', () => {
  function pluginsDir(h: Harness, name: string, plugins: string[]): string {
    const d = join(h.dir, name)
    mkdirSync(d, { recursive: true })
    writeFileSync(join(d, 'README.md'), 'x')
    for (const p of plugins) {
      mkdirSync(join(d, p), { recursive: true })
      writeFileSync(join(d, p, 'wechat-cc.plugin.json'), '{}')
    }
    return d
  }
  const stateDirOf = (h: Harness) => join(h.dir, 'state')
  function healthWithPlugins(h: Harness, sequence: unknown[]): void {
    let i = 0
    h.deps.fetch = (async () => {
      const plugins = sequence[Math.min(i++, sequence.length - 1)]
      return { ok: true, status: 200, json: async () => ({ ok: true, version: { cli: '9.9.9-test', head: null }, plugins }) }
    }) as unknown as typeof fetch
  }

  it('registers the first candidate that really holds plugins as the source pointer, before the restart', async () => {
    const h = harness()
    const worktree = pluginsDir(h, 'worktree-plugins', [])          // README-only (a worktree)
    const main = pluginsDir(h, 'main-plugins', ['wxvault'])          // the main checkout's symlinks
    h.plan.pluginsSource = { stateDir: stateDirOf(h), candidates: [worktree, main] }
    const result = await executeSelfDeploy(h.plan, h.deps)
    expect(result.ok).toBe(true)
    expect(readPluginsSourcePointer(stateDirOf(h))).toBe(main)
    const names = result.steps.map((s) => s.name)
    expect(names.indexOf('plugins_source')).toBeLessThan(names.indexOf('restart'))
    expect(result.steps.find((s) => s.name === 'plugins_source')!.detail).toContain(main)
  })

  it('keeps an existing working pointer (explicit operator choice) instead of overwriting it', async () => {
    const h = harness()
    const chosen = pluginsDir(h, 'chosen', ['wxvault'])
    const other = pluginsDir(h, 'other', ['wxvault'])
    writePluginsSourcePointer(stateDirOf(h), chosen)
    h.plan.pluginsSource = { stateDir: stateDirOf(h), candidates: [other] }
    await executeSelfDeploy(h.plan, h.deps)
    expect(readPluginsSourcePointer(stateDirOf(h))).toBe(chosen)
  })

  it('no candidate and no pointer ⇒ step is a non-fatal note (the health gate decides)', async () => {
    const h = harness()
    h.plan.pluginsSource = { stateDir: stateDirOf(h), candidates: [pluginsDir(h, 'empty', [])] }
    const result = await executeSelfDeploy(h.plan, h.deps)
    expect(result.ok).toBe(true)
    expect(result.steps.find((s) => s.name === 'plugins_source')).toMatchObject({ ok: true, detail: expect.stringContaining('none') })
    expect(readPluginsSourcePointer(stateDirOf(h))).toBeNull()
  })

  it('health reports enabled plugins missing ⇒ plugins step fails and the deploy rolls back', async () => {
    const h = harness()
    // new daemon: plugins gone; after rollback the OLD daemon doesn't report the field.
    let calls = 0
    h.deps.fetch = (async () => {
      calls++
      const body = h.kickstartCalls >= 2
        ? { ok: true, version: { cli: '9.9.8-old' } }
        : { ok: true, version: { cli: '9.9.9-test' }, plugins: { via: null, count: 0, ready_count: 0, expected_missing: ['wxsearch'], pointer_broken: false } }
      return { ok: true, status: 200, json: async () => body }
    }) as unknown as typeof fetch
    const result = await executeSelfDeploy(h.plan, h.deps)
    expect(calls).toBeGreaterThan(0)
    expect(result.ok).toBe(false)
    expect(result.exitCode).toBe(1)
    expect(result.rolledBack).toBe(true)
    const step = result.steps.find((s) => s.name === 'plugins')!
    expect(step.ok).toBe(false)
    expect(step.detail).toContain('wxsearch')
    expect(step.detail).toContain('plugin source')
    expect(readFileSync(h.plan.sidecarPath, 'utf8')).toBe('OLD_BINARY_CONTENT')
  })

  it('plugins: null (bootstrap still wiring) ⇒ keeps polling until the snapshot lands', async () => {
    const h = harness()
    healthWithPlugins(h, [null, null, { via: 'pointer', count: 6, ready_count: 6, expected_missing: [], pointer_broken: false }])
    const result = await executeSelfDeploy(h.plan, h.deps)
    expect(result.ok).toBe(true)
    const step = result.steps.find((s) => s.name === 'plugins')!
    expect(step.ok).toBe(true)
    expect(step.detail).toContain('6/6 ready')
    expect(step.detail).toContain('pointer')
  })

  it('registered source that holds nothing any more ⇒ plugins step red, rolled back', async () => {
    const h = harness()
    h.deps.fetch = (async () => ({
      ok: true, status: 200,
      json: async () => h.kickstartCalls >= 2
        ? { ok: true, version: { cli: '9.9.8-old' } }
        : { ok: true, version: { cli: '9.9.9-test' }, plugins: { via: 'repo', count: 6, ready_count: 6, expected_missing: [], pointer_broken: true } },
    })) as unknown as typeof fetch
    const result = await executeSelfDeploy(h.plan, h.deps)
    expect(result.ok).toBe(false)
    expect(result.rolledBack).toBe(true)
    expect(result.steps.find((s) => s.name === 'plugins')).toMatchObject({ ok: false, detail: expect.stringContaining('registered plugins source') })
  })

  it('--allow-missing-plugins: same red snapshot passes, loudly (detail + log), no rollback', async () => {
    const h = harness()
    const logged: string[] = []
    h.deps.log = (l) => { logged.push(l) }
    h.plan.allowMissingPlugins = true
    healthWithPlugins(h, [{ via: null, count: 0, ready_count: 0, expected_missing: ['wxvault'], pointer_broken: false }])
    const result = await executeSelfDeploy(h.plan, h.deps)
    expect(result.ok).toBe(true)
    expect(h.kickstartCalls).toBe(1)
    const step = result.steps.find((s) => s.name === 'plugins')!
    expect(step.ok).toBe(true)
    expect(step.detail).toContain('ALLOWED')
    expect(step.detail).toContain('wxvault')
    expect(logged.some((l) => l.includes('--allow-missing-plugins') && l.includes('wxvault'))).toBe(true)
  })

  it('old daemons without the field: no plugins step at all (rollback targets stay green)', async () => {
    const h = harness()
    const result = await executeSelfDeploy(h.plan, h.deps)
    expect(result.ok).toBe(true)
    expect(result.steps.find((s) => s.name === 'plugins')).toBeUndefined()
  })
})

describe('planSelfDeploy — plugins source candidates', () => {
  it('carries the state dir + candidates through, empty by default', () => {
    const xml = plistWith(['/Applications/wechat-cc.app/Contents/MacOS/wechat_cc_desktop', '--daemon', 'run'])
    const base = { platform: 'darwin' as NodeJS.Platform, homeDir: '/h', uid: 501, repoRoot: '/r', stateDir: '/s', arch: 'arm64', plistXml: xml }
    expect(planSelfDeploy(base).pluginsSource).toEqual({ stateDir: '/s', candidates: [] })
    expect(planSelfDeploy(base).allowMissingPlugins).toBe(false)
    expect(planSelfDeploy({ ...base, allowMissingPlugins: true }).allowMissingPlugins).toBe(true)
    expect(planSelfDeploy({ ...base, pluginSourceCandidates: ['/r/plugins', '/main/plugins'] }).pluginsSource)
      .toEqual({ stateDir: '/s', candidates: ['/r/plugins', '/main/plugins'] })
  })
})

describe('pluginSourceCandidates', () => {
  it('source checkout first, then the main checkout behind a worktree (git common dir)', () => {
    const spawn = ((cmd: string, args: string[]) => {
      expect(cmd).toBe('git')
      expect(args).toEqual(['-C', '/main/.claude/worktrees/x', 'rev-parse', '--path-format=absolute', '--git-common-dir'])
      return { status: 0, stdout: '/main/.git\n', stderr: '' }
    }) as SelfDeployDeps['spawnSync']
    expect(pluginSourceCandidates('/main/.claude/worktrees/x', spawn)).toEqual(['/main/.claude/worktrees/x/plugins', '/main/plugins'])
  })
  it('main checkout itself ⇒ no duplicate; git failure ⇒ just the repo', () => {
    const ok = (() => ({ status: 0, stdout: '/main/.git\n', stderr: '' })) as SelfDeployDeps['spawnSync']
    expect(pluginSourceCandidates('/main', ok)).toEqual(['/main/plugins'])
    const bad = (() => ({ status: 128, stdout: '', stderr: 'not a git repository' })) as SelfDeployDeps['spawnSync']
    expect(pluginSourceCandidates('/r', bad)).toEqual(['/r/plugins'])
  })
})

// 2026-10-10 评审:不签却往 Developer ID 封好的包里换(09-28 TCC 事故的同一条路),以及两次部署同时跑。
describe('executeSelfDeploy — signing guard and deploy lock', () => {
  function sealedApp(h: Harness, team: string) {
    h.plan.appPath = join(h.dir, 'app')
    const inner = h.deps.spawnSync
    h.deps.spawnSync = (cmd, args, opts) => cmd === 'codesign' && args[0] === '-dv'
      ? { status: 0, stdout: '', stderr: `Executable=${h.plan.appPath}/Contents/MacOS/x\nIdentifier=com.tendhearth.cc\nTeamIdentifier=${team}\n` }
      : inner(cmd, args, opts)
  }
  it('refuses to swap an unsigned sidecar into a Developer ID sealed app, before touching anything', async () => {
    const h = harness()
    sealedApp(h, '9Y6JAPDP7A')
    const r = await executeSelfDeploy(h.plan, h.deps)
    expect(r).toMatchObject({ ok: false, exitCode: 1 })
    expect(r.steps.at(-1)).toMatchObject({ name: 'signing', ok: false })
    expect(readFileSync(h.plan.sidecarPath, 'utf8')).toBe('OLD_BINARY_CONTENT')
    expect(existsSync(h.plan.tmpPath)).toBe(false)
    expect(h.kickstartCalls).toBe(0)
  })
  it('--allow-unsigned, an ad-hoc app, or deploying from .prev all go ahead', async () => {
    const a = harness(); sealedApp(a, '9Y6JAPDP7A'); a.plan.allowUnsigned = true
    expect((await executeSelfDeploy(a.plan, a.deps)).ok).toBe(true)
    const b = harness(); sealedApp(b, 'not set')
    expect((await executeSelfDeploy(b.plan, b.deps)).ok).toBe(true)
    const c = harness(); sealedApp(c, '9Y6JAPDP7A')
    writeFileSync(c.plan.prevPath, 'PREV'); c.plan.newBinaryPath = c.plan.prevPath
    expect((await executeSelfDeploy(c.plan, c.deps)).steps.find(s => s.name === 'signing')).toBeUndefined()
  })
})

// 健康门看 /v1/health.polling(2026-10-23,核心链进模块容器的 PR 0b):这一版起了的拉消息循环少于该起的 ⇒ 收不到微信 ⇒ 红 + 回滚。
describe('executeSelfDeploy — polling', () => {
  function healthSequence(h: Harness, sequence: Array<{ status: number; polling?: unknown }>): void {
    let i = 0
    h.deps.fetch = (async () => {
      const r = sequence[Math.min(i++, sequence.length - 1)]!
      const old = h.kickstartCalls >= 2
      const body = old ? { ok: true, version: { cli: '9.9.8-old' } } : { ok: true, version: { cli: '9.9.9-test', head: null }, ...('polling' in r ? { polling: r.polling } : {}) }
      return { ok: r.status === 200, status: r.status, json: async () => body }
    }) as unknown as typeof fetch
  }
  it('every eligible loop started ⇒ green polling step', async () => {
    const h = harness()
    healthSequence(h, [{ status: 200, polling: { eligible: 2, started: 2 } }])
    const result = await executeSelfDeploy(h.plan, h.deps)
    expect(result.ok).toBe(true)
    expect(result.steps.find((s) => s.name === 'polling')).toMatchObject({ ok: true, detail: '2/2 account poll loop(s) started' })
  })
  it('fewer loops than eligible ⇒ polling step red, rolled back to the old sidecar', async () => {
    const h = harness()
    healthSequence(h, [{ status: 200, polling: { eligible: 1, started: 0 } }])
    const result = await executeSelfDeploy(h.plan, h.deps)
    expect(result.ok).toBe(false)
    expect(result.rolledBack).toBe(true)
    expect(result.steps.find((s) => s.name === 'polling')).toMatchObject({ ok: false, detail: expect.stringContaining('would not receive WeChat messages') })
    expect(readFileSync(h.plan.sidecarPath, 'utf8')).toBe('OLD_BINARY_CONTENT')
  })
  it('polling: null (boot not there yet) and 503 daemon_starting ⇒ keep waiting, not a verdict', async () => {
    const h = harness()
    healthSequence(h, [{ status: 503 }, { status: 200, polling: null }, { status: 200, polling: { eligible: 1, started: 1 } }])
    const result = await executeSelfDeploy(h.plan, h.deps)
    expect(result.ok).toBe(true)
    expect(h.kickstartCalls).toBe(1)
    expect(result.steps.find((s) => s.name === 'polling')?.ok).toBe(true)
  })
  it('no account to poll (all standby / none bound) passes and says so', async () => {
    const h = harness()
    healthSequence(h, [{ status: 200, polling: { eligible: 0, started: 0 } }])
    const result = await executeSelfDeploy(h.plan, h.deps)
    expect(result.ok).toBe(true)
    expect(result.steps.find((s) => s.name === 'polling')?.detail).toContain('no account to poll')
  })
  it('old daemons without the field: no polling step (rollback targets stay green)', async () => {
    const h = harness()
    const result = await executeSelfDeploy(h.plan, h.deps)
    expect(result.ok).toBe(true)
    expect(result.steps.find((s) => s.name === 'polling')).toBeUndefined()
  })
})

describe('deployment transaction', () => {
  it('keeps the service lock across deployment, caller selftests and rollback', async () => {
    const h = harness()
    const input = {
      platform: 'darwin' as const, arch: 'arm64', uid: 501, homeDir: h.dir,
      repoRoot: h.dir, app: '/example.app', plistXml: null, stateDir: join(h.dir, 'state'),
    }
    const target = planSelfDeploy(input)
    expect(planSelfDeploy({ ...input, app: '/other.app', stateDir: join(h.dir, 'different') }).lockPath).toBe(target.lockPath)
    h.plan.lockPath = target.lockPath
    const held = acquireDeploymentLock(h.dir)
    if ('busy' in held) throw new Error('fixture unexpectedly busy')
    try {
      expect((await executeSelfDeploy(h.plan, h.deps, held)).ok).toBe(true)
      expect(acquireDeploymentLock(h.dir)).toEqual({ busy: true })
      expect((await executeSelfDeploy(h.plan, h.deps)).steps[0]).toMatchObject({ name: 'lock', ok: false })
      const rollback = { ...h.plan, newBinaryPath: h.plan.prevPath, rollback: false }
      expect((await executeSelfDeploy(rollback, h.deps, held)).ok).toBe(true)
      expect(readFileSync(h.plan.sidecarPath, 'utf8')).toBe('OLD_BINARY_CONTENT')
    } finally { held.release() }
    expect(existsSync(target.lockPath!)).toBe(true)
  })

  it('checks the source after staging, with live binary and backup untouched on refusal', async () => {
    const h = harness()
    writeFileSync(h.plan.prevPath, 'EARLIER_BINARY')
    h.enableSigning()
    const stages: string[] = []
    h.deps.confirmTarget = async (plan, previous) => {
      expect(existsSync(plan.tmpPath)).toBe(true)
      expect(previous).toContain('9.9.8-old')
      expect(readFileSync(plan.sidecarPath, 'utf8')).toBe('OLD_BINARY_CONTENT')
      expect(readFileSync(plan.prevPath, 'utf8')).toBe('EARLIER_BINARY')
      stages.push('final')
      return '远端 dev 已变化'
    }
    const result = await executeSelfDeploy(h.plan, h.deps)
    expect(result).toMatchObject({ ok: false, blocked: 'target' })
    expect(result.steps.at(-1)?.detail).toBe('远端 dev 已变化')
    expect(result.steps.find(s => s.name === 'sign')).toMatchObject({ ok: true })
    expect(stages).toEqual(['final'])
    expect(existsSync(h.plan.tmpPath)).toBe(false)
    expect(h.kickstartCalls).toBe(0)
    expect(readFileSync(h.plan.sidecarPath, 'utf8')).toBe('OLD_BINARY_CONTENT')
    expect(readFileSync(h.plan.prevPath, 'utf8')).toBe('EARLIER_BINARY')
  })
})

it('blocks forward deploys across state directories and only allows rescue with the bound backup', async () => {
  const h = harness()
  const other = harness()
  const held = acquireDeploymentLock(h.dir)
  if ('busy' in held) throw new Error('fixture unexpectedly busy')
  h.plan.lockPath = other.plan.lockPath = join(h.dir, '.wechat-cc-self-deploy.lock.sqlite')
  const journal = deploymentTransactions(h.plan.lockPath, dirname(h.plan.infoPath))
  try {
    h.deps.retainTransaction = true
    h.deps.transactionSha = 'a'.repeat(40)
    expect((await executeSelfDeploy(h.plan, h.deps, held)).ok).toBe(true)
    expect(journal.pending()?.transaction).toMatchObject({
      backupPath: expect.stringContaining('wechat-cc-cli.prev'), previousVersion: 'wechat-cc-cli 9.9.8-old',
      sha: 'a'.repeat(40),
    })
    for (const attempt of [h.plan, other.plan, { ...other.plan, newBinaryPath: other.plan.prevPath }]) {
      expect(await executeSelfDeploy(attempt, h.deps, held)).toMatchObject({ ok: false, blocked: 'transaction' })
    }
    expect(h.kickstartCalls).toBe(1)
    expect(readFileSync(h.plan.prevPath, 'utf8')).toBe('OLD_BINARY_CONTENT')
    expect((await executeSelfDeploy({ ...h.plan, newBinaryPath: h.plan.prevPath }, h.deps, held)).ok).toBe(true)
    expect(readFileSync(h.plan.sidecarPath, 'utf8')).toBe('OLD_BINARY_CONTENT')
    expect(journal.pending()).not.toBeNull()
    journal.confirm()
    expect(journal.pending()).toBeNull()
  } finally { held.release() }
})

it.each([null, 'daemon 忙'])('queries final readiness after staging and before backup or swap (%s)', async reason => {
  const h = harness()
  h.enableSigning()
  writeFileSync(h.plan.prevPath, 'EARLIER_BINARY')
  const nativeSource = join(h.dir, 'built-runtime.dylib')
  const nativeTarget = join(dirname(h.plan.sidecarPath), 'runtime.dylib')
  writeFileSync(nativeSource, 'NEW_NATIVE_CONTENT')
  writeFileSync(nativeTarget, 'OLD_NATIVE_CONTENT')
  h.plan.companions = [{ from: nativeSource, to: nativeTarget }]
  const installedPaths = [h.plan.sidecarPath, h.plan.prevPath, nativeTarget]
  const installed = () => installedPaths.map(path => ({ bytes: readFileSync(path), inode: statSync(path).ino }))
  const before = installed()
  const held = acquireDeploymentLock(h.dir)
  if ('busy' in held) throw new Error('fixture unexpectedly busy')
  h.plan.lockPath = join(h.dir, '.wechat-cc-self-deploy.lock.sqlite')
  const journal = deploymentTransactions(h.plan.lockPath, dirname(h.plan.infoPath))
  let queried = false
  h.deps.confirmTarget = async plan => {
    queried = true
    expect(journal.pending()).toBeNull()
    expect(installed()).toEqual(before)
    expect(h.codesignCalls.map(call => call.args.at(-1))).toEqual([plan.tmpPath, `${nativeTarget}.new`])
    expect(h.kickstartCalls).toBe(0)
    return reason
  }
  try {
    const result = await executeSelfDeploy(h.plan, h.deps, held)
    expect(queried).toBe(true)
    if (reason) {
      expect(result).toMatchObject({ ok: false, blocked: 'target' })
      expect(result.steps.at(-1)).toEqual({ name: 'target', ok: false, detail: reason })
      expect(result.steps.map(step => step.name)).toEqual(['preflight', 'stage', 'sign', 'target'])
      expect(h.kickstartCalls).toBe(0)
      expect(installed()).toEqual(before)
      expect(existsSync(h.plan.tmpPath)).toBe(false)
      expect(existsSync(`${nativeTarget}.new`)).toBe(false)
      expect(h.codesignCalls).toHaveLength(2)
    } else {
      expect(result.ok).toBe(true)
      expect(h.kickstartCalls).toBe(1)
      expect(readFileSync(h.plan.sidecarPath, 'utf8')).toBe('NEW_BINARY_CONTENT')
      expect(readFileSync(h.plan.prevPath, 'utf8')).toBe('OLD_BINARY_CONTENT')
      expect(readFileSync(nativeTarget, 'utf8')).toBe('NEW_NATIVE_CONTENT')
      expect(h.codesignCalls.at(-1)?.args.at(-1)).toBe(h.plan.signing?.appPath)
    }
    expect(journal.pending()).toBeNull()
  } finally { held.release() }
})
