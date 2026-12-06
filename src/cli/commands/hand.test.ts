import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runCommand } from 'citty'
import { RELAY_ID_RE } from '@wechat-cc/protocol'

// Real module, no mock: under the test runner STATE_DIR is a per-process temp sandbox (lib/config.ts),
// so the commands run end-to-end against it; we wipe it around each test.
import { STATE_DIR } from '../../lib/config'
import { handCmd } from './hand'
import { acceptRelayHandInvite, addHand, collectFlagValues, listPairings, mintRelayHandInvite, parseSeatSpecs, revokeHand } from '../hand-pairing'
import { decodeYiHandUri } from '../../lib/yi-hand-uri'
import { loadAgentConfig } from '../../lib/agent-config'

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
  it('keeps the old subcommands and adds relay-invite / relay-join / revoke', async () => {
    const sub = typeof handCmd.subCommands === 'function' ? await handCmd.subCommands() : await handCmd.subCommands
    expect(Object.keys(sub ?? {})).toEqual(['invite', 'join', 'list', 'ping', 'add', 'accept', 'relay-invite', 'relay-join', 'revoke'])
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
    expect(lastJson()).toEqual({ ok: true, handId: 'home', hubId: inv.hubId, relayUrl: 'wss://relay.example' })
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
