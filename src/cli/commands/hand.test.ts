import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runCommand } from 'citty'
import { RELAY_ID_RE } from '@wechat-cc/protocol'

// Real module, no mock: under the test runner STATE_DIR is a per-process temp sandbox (lib/config.ts),
// so the commands run end-to-end against it; we wipe it around each test.
import { STATE_DIR } from '../../lib/config'
import { createHandQuietMacosCmd, createHandRelayJoinCmd, handCmd } from './hand'
import type { MacosQuietDeps } from '../../lib/macos-quiet'
import { acceptRelayHandInvite, addHand, collectFlagValues, listPairings, mintRelayHandInvite, parseSeatSpecs, revokeHand } from '../hand-pairing'
import { decodeYiHandUri } from '../../lib/yi-hand-uri'
import { loadAgentConfig } from '../../lib/agent-config'
import { openWechatDb } from '../../lib/db'
import { defaultGuardConfig, loadGuardConfig, saveGuardConfig, type GuardConfig } from '../../daemon/guard/store'
import { makeKeptLocal } from '../../adapters/store/kept-local'
import { makeOwnComputers } from '../../adapters/store/own-computers'

// 静音后台手:命令经工厂参数拿到**假的命令执行器**(平台固定 darwin)—— 测试里绝不跑真的 `defaults write`,
// 也不随跑测试的机器变。生产的 handCmd 用的是不带参数的工厂。
const quietFake = { dialogType: null as string | null, failWrite: false, calls: [] as string[][] }
const quietDeps: MacosQuietDeps = {
  platform: 'darwin',
  run: (cmd: string[]) => {
    quietFake.calls.push(cmd)
    if (cmd[0] === 'defaults' && cmd[1] === 'write') {
      if (quietFake.failWrite) return { exitCode: 1, stdout: '', stderr: 'write denied' }
      quietFake.dialogType = cmd[4]!
      return { exitCode: 0, stdout: '', stderr: '' }
    }
    if (cmd[0] === 'defaults' && cmd[1] === 'read') {
      return quietFake.dialogType === null
        ? { exitCode: 1, stdout: '', stderr: 'does not exist' }
        : { exitCode: 0, stdout: `${quietFake.dialogType}\n`, stderr: '' }
    }
    throw new Error(`unexpected command in test: ${cmd.join(' ')}`)
  },
}
const relayJoinCmd = createHandRelayJoinCmd(quietDeps)
const quietMacosCmd = createHandQuietMacosCmd(quietDeps)

const temps: string[] = []
function tmp(prefix = 'hand-cli-'): string {
  const d = mkdtempSync(join(tmpdir(), prefix))
  temps.push(d)
  return d
}
let logs: string[] = []
const resetStateDir = () => { rmSync(STATE_DIR, { recursive: true, force: true }); mkdirSync(STATE_DIR, { recursive: true }) }
beforeEach(() => {
  resetStateDir()
  logs = []
  quietFake.dialogType = null
  quietFake.failWrite = false
  quietFake.calls = []
  vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { logs.push(a.join(' ')) })
  vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { logs.push(a.join(' ')) })
})
afterEach(() => {
  vi.restoreAllMocks()
  process.exitCode = undefined
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true })
  rmSync(STATE_DIR, { recursive: true, force: true })
})

const lastJson = () => JSON.parse(logs[logs.length - 1]!)

describe('hand CLI: subcommand table', () => {
  it('keeps the old subcommands and adds relay-invite / relay-join / revoke / quiet-macos', async () => {
    const sub = typeof handCmd.subCommands === 'function' ? await handCmd.subCommands() : await handCmd.subCommands
    expect(Object.keys(sub ?? {})).toEqual(['invite', 'join', 'list', 'ping', 'add', 'accept', 'relay-invite', 'relay-join', 'revoke', 'mine', 'keep-local', 'quiet-macos'])
  })
})

describe('mintRelayHandInvite (BRAIN)', () => {
  it('mints a relay identity (0600), enables the relay hub + the tunnel it rides on, records the hand and returns a decodable uri', () => {
    const dir = tmp()
    const r = mintRelayHandInvite(dir, { id: 'home', name: '家里' })
    const idFile = join(dir, 'relay-identity.json')
    expect(existsSync(idFile)).toBe(true)
    if (process.platform !== 'win32') expect(statSync(idFile).mode & 0o777).toBe(0o600)
    expect(JSON.parse(readFileSync(idFile, 'utf8'))).toMatchObject({ v: 1, seed: expect.any(String) })
    expect(r.hubId).toMatch(RELAY_ID_RE)
    expect(r).toMatchObject({ handId: 'home', name: '家里', relayUrl: 'wss://relay.tendhearth.com' })
    const p = decodeYiHandUri(r.uri)
    expect(p).toMatchObject({ v: 1, hubId: r.hubId, relayUrl: r.relayUrl, handId: 'home', name: '家里' })
    expect(p.token.length).toBeGreaterThanOrEqual(32)
    const cfg = loadAgentConfig(dir)
    expect(cfg.yi_hub_relay).toBe(true)
    // yi_hub_relay rides on the v2 tunnel, which only dials when remote_tunnel is on
    expect(cfg.remote_tunnel).toBe(true)
    expect(cfg.relay_v2_url).toBe('wss://relay.tendhearth.com')
    expect(cfg.yi_hands).toEqual([{ handId: 'home', name: '家里', authToken: p.token }])
  })

  it('reuses an existing relay identity (stable hubId) and replaces a re-invited hand token', () => {
    const dir = tmp()
    const a = mintRelayHandInvite(dir, { id: 'home' })
    const b = mintRelayHandInvite(dir, { id: 'office', relayUrl: 'wss://relay.example', directUrl: 'ws://100.1.2.3:8718/yi' })
    const c = mintRelayHandInvite(dir, { id: 'home', name: '家里' })
    expect(b.hubId).toBe(a.hubId)
    expect(c.hubId).toBe(a.hubId)
    expect(decodeYiHandUri(b.uri).directUrl).toBe('ws://100.1.2.3:8718/yi')
    // relay_v2_url was set by the 2nd invite → becomes the default for the 3rd
    expect(c.relayUrl).toBe('wss://relay.example')
    const hands = loadAgentConfig(dir).yi_hands!
    expect(hands.map(h => h.handId)).toEqual(['office', 'home'])
    expect(hands.find(h => h.handId === 'home')).toEqual({ handId: 'home', name: '家里', authToken: decodeYiHandUri(c.uri).token })
    expect(c.name).toBe('家里')
    expect(a.name).toBe('home')
  })

  it('refuses a corrupt relay identity instead of silently replacing it', () => {
    const dir = tmp()
    writeFileSync(join(dir, 'relay-identity.json'), '{"v":1,"seed":"short"}')
    expect(() => mintRelayHandInvite(dir, { id: 'home' })).toThrow(/relay_identity_corrupt/)
    expect(readFileSync(join(dir, 'relay-identity.json'), 'utf8')).toBe('{"v":1,"seed":"short"}')
    expect(existsSync(join(dir, 'agent-config.json'))).toBe(false)
  })

  it('rejects a non-slug id and a non-ws relay url before writing config', () => {
    const dir = tmp()
    expect(() => mintRelayHandInvite(dir, { id: 'Home' })).toThrow(/slug/)
    expect(() => mintRelayHandInvite(dir, { id: 'home', relayUrl: 'https://x' })).toThrow(/relayUrl/)
    expect(loadAgentConfig(dir).yi_hands).toBeUndefined()
    expect(loadAgentConfig(dir).remote_tunnel).toBeUndefined()
  })

  it('keeps unrelated config and leaves an already-on tunnel on', () => {
    const dir = tmp()
    writeFileSync(join(dir, 'agent-config.json'), JSON.stringify({ provider: 'claude', remote_tunnel: true }))
    mintRelayHandInvite(dir, { id: 'home' })
    expect(loadAgentConfig(dir)).toMatchObject({ provider: 'claude', remote_tunnel: true, yi_hub_relay: true })
  })
})

describe('acceptRelayHandInvite (HAND)', () => {
  it('saves yi_brain with relay, direct url, capabilities and seats', () => {
    const brain = tmp(), hand = tmp()
    const inv = mintRelayHandInvite(brain, { id: 'home', directUrl: 'ws://100.1.2.3:8718/yi' })
    const token = decodeYiHandUri(inv.uri).token
    const r = acceptRelayHandInvite(hand, { uri: inv.uri, capabilities: ['exec', 'gpu'], seats: [{ seatId: 's1', provider: 'claude', egressTag: 'home-ip' }] })
    expect(r).toEqual({ handId: 'home', hubId: inv.hubId, relayUrl: inv.relayUrl, directUrl: 'ws://100.1.2.3:8718/yi' })
    expect(loadAgentConfig(hand).yi_brain).toEqual({
      handId: 'home', authToken: token,
      relay: { relayUrl: inv.relayUrl, hubDaemonId: inv.hubId },
      url: 'ws://100.1.2.3:8718/yi',
      capabilities: ['exec', 'gpu'],
      seats: [{ seatId: 's1', provider: 'claude', egressTag: 'home-ip' }],
    })
  })

  it('quiet ⇒ yi_brain.quiet: true; absent ⇒ no quiet key', () => {
    const brain = tmp(), hand = tmp()
    const inv = mintRelayHandInvite(brain, { id: 'home' })
    acceptRelayHandInvite(hand, { uri: inv.uri })
    expect('quiet' in loadAgentConfig(hand).yi_brain!).toBe(false)
    acceptRelayHandInvite(hand, { uri: inv.uri, quiet: true })
    expect(loadAgentConfig(hand).yi_brain).toMatchObject({ handId: 'home', quiet: true })
    acceptRelayHandInvite(hand, { uri: inv.uri, quiet: false })
    expect('quiet' in loadAgentConfig(hand).yi_brain!).toBe(false)
  })

  it('throws on a malformed uri and leaves config untouched', () => {
    const hand = tmp()
    expect(() => acceptRelayHandInvite(hand, { uri: 'wcc-hand://v1#!!!' })).toThrow(/invalid wcc-hand invite/)
    expect(existsSync(join(hand, 'agent-config.json'))).toBe(false)
  })
})

describe('parseSeatSpecs', () => {
  it('parses repeatable and comma-separated specs', () => {
    expect(parseSeatSpecs(['a:claude', 'b:codex:home-ip, c:gemini'])).toEqual([
      { seatId: 'a', provider: 'claude' },
      { seatId: 'b', provider: 'codex', egressTag: 'home-ip' },
      { seatId: 'c', provider: 'gemini' },
    ])
  })
  it.each(['a', 'a:', ':claude', 'a:b:c:d', 'a:b:'])('rejects %s', (spec) => {
    expect(() => parseSeatSpecs([spec])).toThrow(/seatId:provider/)
  })
})

describe('collectFlagValues', () => {
  it('collects every --flag v / --flag=v and stops at --', () => {
    expect(collectFlagValues(['x', '--seat', 'a:claude', '--json', '--seat=b:codex', '--', '--seat', 'c:x'], 'seat')).toEqual(['a:claude', 'b:codex'])
    expect(collectFlagValues(['--seat'], 'seat')).toEqual([])
  })
})

describe('revokeHand', () => {
  it('removes a relay hand and an a2a hand; reports what was removed', () => {
    const dir = tmp()
    mintRelayHandInvite(dir, { id: 'home' })
    mintRelayHandInvite(dir, { id: 'office' })
    addHand(dir, { id: 'nas', url: 'http://100.1.1.1:8717/a2a', token: 'n'.repeat(16) })
    expect(revokeHand(dir, 'home')).toEqual({ removedFromRelay: true, removedFromA2A: false })
    expect(loadAgentConfig(dir).yi_hands!.map(h => h.handId)).toEqual(['office'])
    expect(revokeHand(dir, 'nas')).toEqual({ removedFromRelay: false, removedFromA2A: true })
    expect(listPairings(dir).hands).toEqual([])
    expect(revokeHand(dir, 'office')).toEqual({ removedFromRelay: true, removedFromA2A: false })
    expect(loadAgentConfig(dir).yi_hands).toBeUndefined()
    expect(revokeHand(dir, 'ghost')).toEqual({ removedFromRelay: false, removedFromA2A: false })
  })
})

describe('listPairings relay fields', () => {
  it('is backwards compatible and adds relayHands / relayBrain', () => {
    const empty = tmp()
    expect(listPairings(empty)).toEqual({ hands: [], brains: [], others: [], relayHands: [], relayBrain: null })
    const brain = tmp(), hand = tmp()
    const inv = mintRelayHandInvite(brain, { id: 'home', name: '家里' })
    mintRelayHandInvite(brain, { id: 'office' })
    expect(listPairings(brain).relayHands).toEqual([
      { id: 'home', name: '家里', transport: 'relay' },
      { id: 'office', name: 'office', transport: 'relay' },
    ])
    acceptRelayHandInvite(hand, { uri: inv.uri })
    expect(listPairings(hand).relayBrain).toEqual({ handId: 'home', hubDaemonId: inv.hubId, relayUrl: inv.relayUrl })
  })
})

describe('hand CLI end-to-end (relay-invite → relay-join → list → revoke)', () => {
  it('pairs over the relay through the commands (one state dir plays both brain and hand)', async () => {
    expect(STATE_DIR).not.toContain('.claude')
    await runCommand(handCmd, { rawArgs: ['relay-invite', 'home', '--name', '家里', '--relay', 'wss://relay.example', '--json'] })
    const inv = lastJson()
    expect(inv).toMatchObject({ ok: true, handId: 'home', name: '家里', relayUrl: 'wss://relay.example', tunnelEnabled: true })
    expect(loadAgentConfig(STATE_DIR).remote_tunnel).toBe(true)
    expect(loadAgentConfig(STATE_DIR).yi_hands).toEqual([{ handId: 'home', name: '家里', authToken: decodeYiHandUri(inv.uri).token }])

    await runCommand(handCmd, { rawArgs: ['relay-join', inv.uri, '--capabilities', 'exec, gpu,exec', '--seat', 'a:claude', '--seat', 'b:codex:home-ip', '--json'] })
    expect(lastJson()).toEqual({ ok: true, handId: 'home', hubId: inv.hubId, relayUrl: 'wss://relay.example', guard: { enabled: false, carried: false } })
    expect(loadAgentConfig(STATE_DIR).yi_brain).toMatchObject({
      relay: { relayUrl: 'wss://relay.example', hubDaemonId: inv.hubId },
      capabilities: ['exec', 'gpu'],
      seats: [{ seatId: 'a', provider: 'claude' }, { seatId: 'b', provider: 'codex', egressTag: 'home-ip' }],
    })

    logs = []
    await runCommand(handCmd, { rawArgs: ['list'] })
    const listed = logs.join('\n')
    expect(listed).toContain('家里  (home)  →  经中继 (relay)')
    expect(listed).toContain(`中继 wss://relay.example → ${inv.hubId}`)

    await runCommand(handCmd, { rawArgs: ['revoke', 'home', '--json'] })
    expect(lastJson()).toEqual({ ok: true, id: 'home', removedFromRelay: true, removedFromA2A: false })
    await runCommand(handCmd, { rawArgs: ['revoke', 'home', '--json'] })
    expect(lastJson()).toMatchObject({ ok: false, error: 'unknown_hand' })
    expect(process.exitCode).toBe(1)
  })

  it('relay-join rejects a bad --seat without touching config', async () => {
    const inv = mintRelayHandInvite(tmp(), { id: 'home' })
    await runCommand(handCmd, { rawArgs: ['relay-join', inv.uri, '--seat', 'nope', '--json'] })
    expect(lastJson()).toMatchObject({ ok: false, error: expect.stringContaining('seatId:provider') })
    expect(loadAgentConfig(STATE_DIR).yi_brain).toBeUndefined()
  })

  it('relay-invite turns the relay tunnel on (says so once) instead of warning that it is off', async () => {
    await runCommand(handCmd, { rawArgs: ['relay-invite', 'home'] })
    const out = logs.join('\n')
    expect(out).toContain('wechat-cc hand relay-join')
    expect(loadAgentConfig(STATE_DIR).remote_tunnel).toBe(true)
    expect(out).toContain('已顺手打开中继隧道')
    expect(out).not.toContain('⚠')
    expect(out).not.toContain('没开中继隧道')

    // tunnel already on ⇒ nothing to announce
    logs = []
    await runCommand(handCmd, { rawArgs: ['relay-invite', 'office'] })
    const again = logs.join('\n')
    expect(again).toContain('wechat-cc hand relay-join')
    expect(again).not.toContain('已顺手打开中继隧道')
    expect(again).not.toContain('⚠')
  })
})

// 2026-12-31:有台 Mac 换了新目录接成手,守护悄悄变回「关」,半个月没人发现。
describe('hand CLI: 网络守护跟着这台电脑走', () => {
  const old = (cfg: Partial<GuardConfig>) => { const d = tmp('old-state-'); saveGuardConfig(d, { ...defaultGuardConfig(), ...cfg }); return d }
  const join = async (from: string, ...flags: string[]) => {
    const inv = mintRelayHandInvite(tmp(), { id: 'home' })
    await runCommand(createHandRelayJoinCmd(quietDeps, from), { rawArgs: [inv.uri, ...flags] })
  }

  it('新目录没有设置:把原来目录的整份带过来,并说一声', async () => {
    await join(old({ enabled: true, signal_source: 'probe', trust: ['example.com'] }))
    expect(loadGuardConfig(STATE_DIR)).toEqual({ ...defaultGuardConfig(), enabled: true, signal_source: 'probe', trust: ['example.com'] })
    expect(logs.join('\n')).toContain('网络守护开着(沿用这台原来的设置)')
  })

  it('新目录已经有自己的设置:不覆盖', async () => {
    saveGuardConfig(STATE_DIR, { ...defaultGuardConfig(), enabled: false })
    await join(old({ enabled: true }), '--json')
    expect(lastJson()).toMatchObject({ ok: true, guard: { enabled: false, carried: false } })
  })

  it('哪边都没有:照旧是关的,但说清楚怎么开', async () => {
    await join(tmp('old-state-'))
    expect(loadGuardConfig(STATE_DIR).enabled).toBe(false)
    expect(logs.join('\n')).toContain('网络守护没开')
    expect(logs.join('\n')).toContain('wechat-cc guard enable')
  })
})

describe('hand CLI: quiet mode (relay-join --quiet, quiet-macos)', () => {
  it('relay-join --quiet saves yi_brain.quiet and turns the crash dialog off (fake runner)', async () => {
    const inv = mintRelayHandInvite(tmp(), { id: 'home' })
    await runCommand(relayJoinCmd, { rawArgs: [inv.uri, '--quiet', '--json'] })
    expect(lastJson()).toMatchObject({
      ok: true, handId: 'home', quiet: true,
      quietMacos: { ok: true, state: { supported: true, crashDialogSuppressed: true, dialogType: 'none' } },
    })
    expect(loadAgentConfig(STATE_DIR).yi_brain).toMatchObject({ handId: 'home', quiet: true })
    expect(quietFake.calls[0]).toEqual(['defaults', 'write', 'com.apple.CrashReporter', 'DialogType', 'none'])
  })

  it('relay-join without --quiet touches neither the quiet flag nor defaults', async () => {
    const inv = mintRelayHandInvite(tmp(), { id: 'home' })
    await runCommand(relayJoinCmd, { rawArgs: [inv.uri, '--json'] })
    expect(lastJson()).toEqual({ ok: true, handId: 'home', hubId: inv.hubId, relayUrl: inv.relayUrl, guard: { enabled: false, carried: false } })
    expect('quiet' in loadAgentConfig(STATE_DIR).yi_brain!).toBe(false)
    expect(quietFake.calls).toEqual([])
  })

  it('relay-join --quiet still pairs when defaults write fails, and says how to retry', async () => {
    quietFake.failWrite = true
    const inv = mintRelayHandInvite(tmp(), { id: 'home' })
    await runCommand(relayJoinCmd, { rawArgs: [inv.uri, '--quiet'] })
    const out = logs.join('\n')
    expect(out).toContain('这台已作为手「home」')
    expect(out).toContain('write denied')
    expect(out).toContain('wechat-cc hand quiet-macos --apply')
    expect(loadAgentConfig(STATE_DIR).yi_brain?.quiet).toBe(true)
  })

  it('quiet-macos (no --apply) only inspects: prints status + the four protections, writes nothing', async () => {
    await runCommand(quietMacosCmd, { rawArgs: [] })
    const out = logs.join('\n')
    expect(out).toContain('崩溃对话框还会弹')
    expect(out).toContain('DialogType=none')
    expect(out).toContain('taskpolicy -b')
    expect(out).toContain('QUIET_SUBPROCESS_ENV')
    expect(out).toContain('127.0.0.1')
    expect(out).toContain('wechat-cc hand quiet-macos --apply')
    expect(quietFake.calls).toEqual([['defaults', 'read', 'com.apple.CrashReporter', 'DialogType']])
    expect(existsSync(join(STATE_DIR, 'agent-config.json'))).toBe(false)

    logs = []
    await runCommand(quietMacosCmd, { rawArgs: ['--json'] })
    expect(lastJson()).toMatchObject({
      ok: true, applied: false, supported: true, crashDialogSuppressed: false, dialogType: null,
      isHand: false, handQuiet: false, handQuietUpdated: false,
    })
    expect(lastJson().protections).toHaveLength(4)
  })

  it('quiet-macos --apply writes DialogType none and sets yi_brain.quiet on a hand', async () => {
    const inv = mintRelayHandInvite(tmp(), { id: 'home' })
    acceptRelayHandInvite(STATE_DIR, { uri: inv.uri })
    await runCommand(quietMacosCmd, { rawArgs: ['--apply', '--json'] })
    expect(lastJson()).toMatchObject({
      ok: true, applied: true, supported: true, crashDialogSuppressed: true, dialogType: 'none',
      isHand: true, handQuiet: true, handQuietUpdated: true,
    })
    expect(loadAgentConfig(STATE_DIR).yi_brain).toMatchObject({ handId: 'home', quiet: true })
    expect(quietFake.calls[0]).toEqual(['defaults', 'write', 'com.apple.CrashReporter', 'DialogType', 'none'])

    // second run: already quiet ⇒ nothing to update
    await runCommand(quietMacosCmd, { rawArgs: ['--apply', '--json'] })
    expect(lastJson()).toMatchObject({ ok: true, handQuiet: true, handQuietUpdated: false })
  })

  it('quiet-macos --apply without a yi_brain does not invent one', async () => {
    await runCommand(quietMacosCmd, { rawArgs: ['--apply'] })
    expect(logs.join('\n')).toContain('崩溃对话框已关')
    expect(loadAgentConfig(STATE_DIR).yi_brain).toBeUndefined()
  })

  it('quiet-macos --apply failure ⇒ ok false, exit code 1, error surfaced; quiet flag still set', async () => {
    quietFake.failWrite = true
    const inv = mintRelayHandInvite(tmp(), { id: 'home' })
    acceptRelayHandInvite(STATE_DIR, { uri: inv.uri })
    await runCommand(quietMacosCmd, { rawArgs: ['--apply', '--json'] })
    expect(lastJson()).toMatchObject({ ok: false, applied: true, crashDialogSuppressed: false, error: expect.stringContaining('write denied') })
    expect(process.exitCode).toBe(1)
    expect(loadAgentConfig(STATE_DIR).yi_brain?.quiet).toBe(true)
  })
})

describe('hand mine / keep-local', () => {
  // 别读到跑测试这台机器真的服务定义
  beforeEach(() => { vi.stubEnv('WECHAT_STATE_DIR', ''); vi.stubEnv('WECHAT_CC_SERVICE_PLIST', join(tmp(), 'none.plist')) })
  afterEach(() => { vi.unstubAllEnvs() })
  const ownRow = (token: string) => {
    const db = openWechatDb(STATE_DIR)
    try { return makeOwnComputers(db).active('laptop', token) } finally { db.close() }
  }
  it('只有配置里有的手才能设;撤回马上生效;重新配对后要再设一次', async () => {
    await runCommand(handCmd, { rawArgs: ['mine', 'laptop', '--json'] })
    expect(lastJson()).toMatchObject({ ok: false }); expect(process.exitCode).toBe(1)
    const token = () => loadAgentConfig(STATE_DIR).yi_hands![0]!.authToken
    mintRelayHandInvite(STATE_DIR, { id: 'laptop', name: '笔记本' })
    expect(ownRow(token())).toBeNull() // 默认是帮手
    await runCommand(handCmd, { rawArgs: ['mine', 'laptop', '--json'] })
    expect(lastJson()).toMatchObject({ ok: true, mine: true, name: '笔记本' })
    expect(ownRow(token())).not.toBeNull()
    mintRelayHandInvite(STATE_DIR, { id: 'laptop' })
    expect(ownRow(token())).toBeNull()
    await runCommand(handCmd, { rawArgs: ['mine', 'laptop'] })
    await runCommand(handCmd, { rawArgs: ['mine', 'laptop', '--off', '--json'] })
    expect(lastJson()).toMatchObject({ ok: true, mine: false, changed: true })
    expect(ownRow(token())).toBeNull()
  })
  it('keep-local 记下和取消一个文件夹', async () => {
    const dir = realpathSync.native(tmp())
    await runCommand(handCmd, { rawArgs: ['keep-local', dir, '--json'] })
    expect(lastJson()).toEqual({ ok: true, kept: [realpathSync(dir)] })
    await runCommand(handCmd, { rawArgs: ['keep-local', dir, '--off', '--json'] })
    expect(lastJson()).toEqual({ ok: true, kept: [] })
    await runCommand(handCmd, { rawArgs: ['keep-local', join(dir, 'nope'), '--json'] })
    expect(lastJson()).toMatchObject({ ok: false })
  })
  // 服务文件(plist)只有 macOS 有,里面的路径要以 / 开头才认
  it.skipIf(process.platform === 'win32')('后台用的是另一个目录时,keep-local 记进后台那份库', async () => {
    const used = realpathSync.native(tmp()), dir = realpathSync.native(tmp()), plist = join(used, 'service.plist')
    writeFileSync(plist, `<key>WECHAT_STATE_DIR</key><string>${used}</string>`)
    vi.stubEnv('WECHAT_CC_SERVICE_PLIST', plist)
    await runCommand(handCmd, { rawArgs: ['keep-local', dir] })
    const roots = (at: string) => { const db = openWechatDb(at); try { return makeKeptLocal(db).list() } finally { db.close() } }
    expect(roots(used)).toEqual([realpathSync(dir)])
    expect(roots(STATE_DIR)).toEqual([])
  })
})
