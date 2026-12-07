import { describe, it, expect, afterEach } from 'vitest'
import { createServer } from 'node:net'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createYiHand, type YiExecContext } from '../../app/yi-hand'
import { buildDelegateDispatch, type DelegateDispatch } from './delegate'
import { makeFakeSession } from '../../test-support/test-helpers'
import type { AgentEvent, AgentProvider } from '../../ports/agent-provider'
import type { YiProgressEvent } from '../../domain/yi-protocol'
import { startModules } from '../modules/container'
import { configuredYiHands, configuredYiHandRecords, verifyYiHandToken, yiModule, type YiRelayHandStartOpts } from './wire-yi'
import { saveAgentConfig } from '../../lib/agent-config'
import type { YiHub } from '../../app/yi-hub'
import { createYiHub } from '../../app/yi-hub'
import { createYiWsServer } from '../yi-ws-server'

const parts = { a2aRegistry: { verifyBearer: () => null } as any, dispatchDelegate: (async () => '') as any }
/** 起一个只有 yi 的容器:回它提供的 hub、它的状态、容器本身(停它 = 关机)。 */
async function wireYi(configuredAgent: any) {
  const mods = await startModules([yiModule(configuredAgent, parts)], { log: () => {} })
  return { hub: mods.provided<YiHub | undefined>('yi'), state: mods.status()[0]!.state, mods }
}

describe('yiModule', () => {
  it('yi_hub_listen / yi_brain 都没配 ⇒ undefined,supervisor 记 off', async () => {
    const r = await wireYi({})
    expect(r.hub).toBeUndefined()
    expect(r.state).toBe('off')
  })
  it('端口被占 ⇒ degraded、不外抛(boot 继续)', async () => {
    const blocker = createServer()
    await new Promise<void>(r => blocker.listen(0, '127.0.0.1', r))
    const port = (blocker.address() as { port: number }).port
    try {
      const r = await wireYi({ yi_hub_listen: { host: '127.0.0.1', port } })
      expect(r.hub).toBeUndefined()
      expect(r.state).toBe('degraded')
    } finally { blocker.close() }
  })
  it('hub 起来了、hand 侧抛(brain url 畸形)⇒ degraded,且 hub 的端口已经释放(不漏监听)', async () => {
    // 先用一个临时 server 找空闲端口,再让出来给 hub 用。
    const probe = createServer()
    await new Promise<void>(r => probe.listen(0, '127.0.0.1', r))
    const port = (probe.address() as { port: number }).port
    await new Promise<void>(r => probe.close(() => r()))
    const r = await wireYi({ yi_hub_listen: { host: '127.0.0.1', port }, yi_brain: { url: 'not a url', handId: 'h', authToken: 't' } })
    expect(r.hub).toBeUndefined()
    expect(r.state).toBe('degraded')
    // 端口必须能再被绑上 —— 否则 hub 的监听器泄漏在一个 degraded 的子系统后面。
    const again = createServer()
    await expect(new Promise<void>((resolve, reject) => { again.once('error', reject); again.listen(port, '127.0.0.1', () => resolve()) })).resolves.toBeUndefined()
    await new Promise<void>(r => again.close(() => r()))
  })
  it('只配 hand(yi_brain)⇒ 没有 hub 但子系统记 ok,不是 off', async () => {
    const r = await wireYi({ yi_brain: { url: 'ws://127.0.0.1:1', handId: 'h', authToken: 't' } })
    expect(r.hub).toBeUndefined()
    expect(r.state).toBe('ok')
    await r.mods.stopAll()
  })
  it('**hub 起来了 ⇒ 容器停了,端口就放了**(复查 10-21:以前关机不停)', async () => {
    const probe = createServer()
    await new Promise<void>(r => probe.listen(0, '127.0.0.1', r))
    const port = (probe.address() as { port: number }).port
    await new Promise<void>(r => probe.close(() => r()))
    const r = await wireYi({ yi_hub_listen: { host: '127.0.0.1', port } })
    expect(r.hub).toBeDefined()
    await r.mods.stopAll()
    const again = createServer()
    await expect(new Promise<void>((resolve, reject) => { again.once('error', reject); again.listen(port, '127.0.0.1', () => resolve()) })).resolves.toBeUndefined()
    await new Promise<void>(r => again.close(() => r()))
  })
  it('只配 hand ⇒ 出站连接也归容器停', async () => {
    const logs: string[] = []
    const mods = await startModules([yiModule({ yi_brain: { url: 'ws://127.0.0.1:1', handId: 'h', authToken: 't' } } as any, parts)], { log: (_t, l) => logs.push(l) })
    await mods.stopAll()
    expect(logs.some(l => l.startsWith('stopped yi/'))).toBe(true)
  })

  it('yi_hub_relay: true、没配 yi_hub_listen ⇒ 造出 YiHub,一个 TCP 端口都不开', async () => {
    const logs: string[] = []
    const mods = await startModules([yiModule({ yi_hub_relay: true } as any, parts)], { log: (_t, l) => logs.push(l) })
    const hub = mods.provided<YiHub | undefined>('yi')
    expect(mods.status()[0]!.state).toBe('ok')
    expect(hub).toBeDefined()
    expect(typeof hub!.attach).toBe('function')
    expect(logs.some(l => l.includes('relay-only mode'))).toBe(true)
    expect(logs.some(l => l.includes('listening'))).toBe(false)
    await mods.stopAll()
  })
  it('yi_hub_relay: false 且没别的 ⇒ off(只有显式 true 才开)', async () => {
    const r = await wireYi({ yi_hub_relay: false })
    expect(r.state).toBe('off')
  })
  it('yi_brain 只配 relay ⇒ 调 startRelayHandClient(带 capabilities / seats / 中继地址),停容器 ⇒ 停它', async () => {
    const seen: YiRelayHandStartOpts[] = []
    const events: string[] = []
    const startRelayHandClient = (opts: YiRelayHandStartOpts) => { seen.push(opts); return { start: () => events.push('start'), stop: () => events.push('stop') } }
    const relay = { relayUrl: 'wss://relay.example', hubDaemonId: 'hub-1' }
    const seats = [{ seatId: 's1', provider: 'claude', egressTag: 'home-ip' }, { seatId: '', provider: 'bad' }]
    const mods = await startModules([yiModule({ yi_brain: { relay, handId: 'h', authToken: 't'.repeat(16), capabilities: ['exec', 'gpu', '', 'gpu'], seats } } as any, { ...parts, startRelayHandClient })], { log: () => {} })
    expect(mods.status()[0]!.state).toBe('ok')
    expect(seen).toHaveLength(1)
    expect(seen[0]).toMatchObject({ relay, handId: 'h', authToken: 't'.repeat(16), capabilities: ['exec', 'gpu'], seats: [{ seatId: 's1', provider: 'claude', egressTag: 'home-ip' }] })
    expect(seen[0]!.directUrl).toBeUndefined()
    expect(typeof seen[0]!.onExec).toBe('function')
    expect(events).toEqual(['start'])
    await mods.stopAll()
    expect(events).toEqual(['start', 'stop'])
  })
  it('yi_brain 同时配 url + relay ⇒ 走 startRelayHandClient,先直连(directUrl)再中继', async () => {
    const seen: YiRelayHandStartOpts[] = []
    const startRelayHandClient = (opts: YiRelayHandStartOpts) => { seen.push(opts); return { start() {}, stop() {} } }
    const mods = await startModules([yiModule({ yi_brain: { url: 'ws://10.0.0.2:8718', relay: { relayUrl: 'wss://r', hubDaemonId: 'hub' }, handId: 'h', authToken: 't'.repeat(16) } } as any, { ...parts, startRelayHandClient })], { log: () => {} })
    expect(seen).toHaveLength(1)
    expect(seen[0]!.directUrl).toBe('ws://10.0.0.2:8718')
    expect(seen[0]!.capabilities).toEqual(['exec'])
    expect(seen[0]!.seats).toBeUndefined()
    await mods.stopAll()
  })
  it('hand onExec ⇒ dispatchDelegate:已知的 provider(openai / gemini / grok …)优先于 peer,未知的退回 peer', async () => {
    const calls: Array<[unknown, unknown, unknown]> = []
    const dispatchDelegate = (async (peer: unknown, prompt: unknown, cwd: unknown) => { calls.push([peer, prompt, cwd]); return { ok: true, response: 'r' } }) as any
    const seen: YiRelayHandStartOpts[] = []
    const startRelayHandClient = (opts: YiRelayHandStartOpts) => { seen.push(opts); return { start() {}, stop() {} } }
    const mods = await startModules([yiModule({ yi_brain: { relay: { relayUrl: 'wss://r', hubDaemonId: 'hub' }, handId: 'h', authToken: 't'.repeat(16) } } as any, { ...parts, dispatchDelegate, startRelayHandClient })], { log: () => {} })
    try {
      const onExec = seen[0]!.onExec
      for (const provider of ['openai', 'gemini', 'grok', 'cursor', 'agy', 'claude', 'codex']) {
        await expect(onExec({ peer: 'claude', provider, prompt: `p-${provider}`, cwd: '/w' })).resolves.toEqual({ ok: true, response: 'r' })
      }
      await onExec({ peer: 'codex', provider: 'kimi', prompt: 'unknown provider' })
      await onExec({ peer: 'openai', prompt: 'peer only' })
      await onExec({ prompt: 'neither' })
      expect(calls).toEqual([
        ['openai', 'p-openai', '/w'], ['gemini', 'p-gemini', '/w'], ['grok', 'p-grok', '/w'], ['cursor', 'p-cursor', '/w'],
        ['agy', 'p-agy', '/w'], ['claude', 'p-claude', '/w'], ['codex', 'p-codex', '/w'],
        ['codex', 'unknown provider', undefined], ['openai', 'peer only', undefined], [undefined, 'neither', undefined],
      ])
    } finally { await mods.stopAll() }
  })
  it('只配 relay、却没有中继传输 ⇒ degraded(看得见),不是悄悄不连', async () => {
    const r = await wireYi({ yi_brain: { relay: { relayUrl: 'wss://r', hubDaemonId: 'hub' }, handId: 'h', authToken: 't'.repeat(16) } })
    expect(r.state).toBe('degraded')
  })
  it('yi_brain 既没 url 也没(合格的)relay ⇒ degraded', async () => {
    const r = await wireYi({ yi_brain: { relay: { relayUrl: '' }, handId: 'h', authToken: 't'.repeat(16) } })
    expect(r.state).toBe('degraded')
  })
  it('直连的 hand 把配置的 capabilities / seats 报给大脑', async () => {
    const hub = createYiHub()
    const server = createYiWsServer({ host: '127.0.0.1', port: 0, hub, verify: (id, t) => id === 'h' && t === 't'.repeat(16) })
    await server.start()
    const seats = [{ seatId: 'seat-a', provider: 'codex' }]
    const mods = await startModules([yiModule({ yi_brain: { url: `ws://127.0.0.1:${server.port()}`, handId: 'h', authToken: 't'.repeat(16), capabilities: ['exec', 'browser'], seats } } as any, parts)], { log: () => {} })
    try {
      await new Promise<void>((resolve, reject) => {
        const deadline = Date.now() + 3000
        const t = setInterval(() => {
          if (hub.isConnected('h')) { clearInterval(t); resolve() } else if (Date.now() > deadline) { clearInterval(t); reject(new Error('hand never connected')) }
        }, 5)
      })
      const desc = hub.listHands().find(d => d.handId === 'h')
      expect(desc).toMatchObject({ handId: 'h', capabilities: ['exec', 'browser'], seats })
    } finally {
      await mods.stopAll()
      await server.stop()
      hub.dispose()
    }
  })
})

describe('configuredYiHands', () => {
  it('取出合格的 { handId, token },其余安全丢掉', () => {
    expect(configuredYiHands({})).toEqual([])
    expect(configuredYiHands(null)).toEqual([])
    expect(configuredYiHands({ yi_hands: 'nope' })).toEqual([])
    expect(configuredYiHands({
      yi_hands: [
        { handId: 'home', authToken: 'a'.repeat(16) },
        { handId: 'short', authToken: 'x' },
        { handId: '', authToken: 'b'.repeat(16) },
        { authToken: 'c'.repeat(16) },
        null, 7, ['x'],
        { handId: 'home', authToken: 'd'.repeat(16) },
        { handId: 'office', authToken: 'e'.repeat(20), extra: true },
      ],
    })).toEqual([
      { handId: 'home', token: 'a'.repeat(16) },
      { handId: 'office', token: 'e'.repeat(20) },
    ])
  })
})

describe('configuredYiHandRecords', () => {
  it('maps valid yi_hands to { id, name, token } with name falling back to handId', () => {
    expect(configuredYiHandRecords({
      yi_hands: [
        { handId: 'home', name: ' 家里 ', authToken: 'h'.repeat(16) },
        { handId: 'office', authToken: 'o'.repeat(16) },
        { handId: 'short', name: 'x', authToken: 'x' },
        { handId: 'home', name: 'dup', authToken: 'd'.repeat(16) },
      ],
    })).toEqual([
      { id: 'home', name: '家里', token: 'h'.repeat(16) },
      { id: 'office', name: 'office', token: 'o'.repeat(16) },
    ])
    expect(configuredYiHandRecords(null)).toEqual([])
  })
})

describe('yiModule: quiet hand (Wave 4A-1, macOS silent background hand)', () => {
  const relay = { relayUrl: 'wss://relay.example', hubDaemonId: 'hub-1' }
  const relayClient = () => ({ start: () => {}, stop: () => {} })
  /** 假的 taskpolicy / defaults:记命令、按脚本回。绝不碰真的。 */
  function fakeQuiet(opts: { platform?: NodeJS.Platform; dialogType?: string | null; qosFails?: boolean } = {}) {
    const calls: string[][] = []
    const quietDeps = {
      platform: opts.platform ?? 'darwin',
      run: (cmd: string[]) => {
        calls.push(cmd)
        if (cmd[0] === '/usr/sbin/taskpolicy') return opts.qosFails ? { exitCode: 1, stdout: '', stderr: 'nope' } : { exitCode: 0, stdout: '', stderr: '' }
        const dt = opts.dialogType === undefined ? 'none' : opts.dialogType
        return dt === null ? { exitCode: 1, stdout: '', stderr: 'does not exist' } : { exitCode: 0, stdout: `${dt}\n`, stderr: '' }
      },
    }
    return { calls, quietDeps }
  }
  async function start(brain: Record<string, unknown>, quietDeps: unknown) {
    const logs: string[] = []
    const mods = await startModules(
      [yiModule({ yi_brain: { relay, handId: 'h', authToken: 't'.repeat(16), ...brain } } as any, { ...parts, startRelayHandClient: relayClient, quietDeps: quietDeps as any })],
      { log: (_t, l) => logs.push(l) },
    )
    return { mods, logs }
  }
  const qos = (calls: string[][]) => calls.filter(c => c[0] === '/usr/sbin/taskpolicy')

  it('quiet: true ⇒ taskpolicy -b on this pid at init, -B on shutdown; no hint when dialogs are already off', async () => {
    const f = fakeQuiet({ dialogType: 'none' })
    const { mods, logs } = await start({ quiet: true }, f.quietDeps)
    expect(mods.status()[0]!.state).toBe('ok')
    expect(qos(f.calls)).toEqual([['/usr/sbin/taskpolicy', '-b', '-p', String(process.pid)]])
    expect(logs.join('\n')).toContain('background QoS on')
    expect(logs.join('\n')).not.toContain('hand quiet-macos --apply')
    await mods.stopAll()
    expect(qos(f.calls)).toEqual([
      ['/usr/sbin/taskpolicy', '-b', '-p', String(process.pid)],
      ['/usr/sbin/taskpolicy', '-B', '-p', String(process.pid)],
    ])
  })

  it('quiet: true and crash dialogs still on ⇒ logs the `hand quiet-macos --apply` hint', async () => {
    const f = fakeQuiet({ dialogType: null })
    const { mods, logs } = await start({ quiet: true }, f.quietDeps)
    expect(logs.some(l => l.includes('wechat-cc hand quiet-macos --apply'))).toBe(true)
    await mods.stopAll()
  })

  it('a taskpolicy failure is logged, not fatal (the hand still connects)', async () => {
    const f = fakeQuiet({ qosFails: true })
    const { mods, logs } = await start({ quiet: true }, f.quietDeps)
    expect(mods.status()[0]!.state).toBe('ok')
    expect(logs.some(l => l.includes('background QoS failed') && l.includes('nope'))).toBe(true)
    await mods.stopAll()
  })

  it('non-darwin ⇒ runs nothing, no hint', async () => {
    const f = fakeQuiet({ platform: 'linux', dialogType: null })
    const { mods, logs } = await start({ quiet: true }, f.quietDeps)
    await mods.stopAll()
    expect(f.calls).toEqual([])
    expect(logs.join('\n')).not.toContain('quiet hand')
  })

  it.each([[{}], [{ quiet: false }]])('quiet absent / false (%j) ⇒ no QoS, no defaults read', async (brain) => {
    const f = fakeQuiet({ dialogType: null })
    const { mods, logs } = await start(brain, f.quietDeps)
    await mods.stopAll()
    expect(f.calls).toEqual([])
    expect(logs.join('\n')).not.toContain('quiet hand')
  })
})

describe('yiModule: live task/progress streaming (Wave 5B)', () => {
  const relay = { relayUrl: 'wss://r', hubDaemonId: 'hub' }
  const token = 't'.repeat(16)
  const dirs: string[] = []
  afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })

  /** The real buildDelegateDispatch, with a fake claude provider that streams these events (no CLI / model). */
  function realDelegate(events: AgentEvent[]): DelegateDispatch {
    const dir = mkdtempSync(join(tmpdir(), 'wire-yi-progress-'))
    dirs.push(dir)
    const claude: AgentProvider = { spawn: async () => makeFakeSession({ events }) }
    return buildDelegateDispatch({ stateDir: dir, claudeAvailable: false, delegateProviders: { claude } })
  }
  const turn: AgentEvent[] = [
    { kind: 'tool_call', tool: 'Read', activity: { id: 'a', type: 'read', status: 'running', label: 'Read /private/notes.md' } },
    { kind: 'tool_call', tool: 'Write', activity: { id: 'b', type: 'edit', status: 'running', label: 'Write out.md' } },
    { kind: 'text', text: 'done: wrote out.md' },
    { kind: 'result', sessionId: 's', numTurns: 1, durationMs: 1 },
  ]

  async function relayHandOpts(dispatchDelegate: DelegateDispatch) {
    const seen: YiRelayHandStartOpts[] = []
    const startRelayHandClient = (opts: YiRelayHandStartOpts) => { seen.push(opts); return { start() {}, stop() {} } }
    const mods = await startModules([yiModule({ yi_brain: { relay, handId: 'h', authToken: token } } as any, { ...parts, dispatchDelegate, startRelayHandClient })], { log: () => {} })
    return { opts: seen[0]!, mods }
  }

  it('onExec declares two params, so YiHand hands it a YiExecContext', async () => {
    const { opts, mods } = await relayHandOpts(parts.dispatchDelegate)
    try { expect(opts.onExec.length).toBeGreaterThanOrEqual(2) } finally { await mods.stopAll() }
  })

  it('with an exec ctx ⇒ dispatchDelegate gets opts.onProgress forwarding to emitProgress; without ⇒ undefined 4th arg', async () => {
    const calls: unknown[][] = []
    const dispatchDelegate: DelegateDispatch = async (...args) => {
      calls.push(args)
      args[3]?.onProgress?.({ kind: 'step', summary: 'tool: Read' })
      args[3]?.onProgress?.({ kind: 'artifact', summary: 'edit: Write' })
      return { ok: true, response: 'r' }
    }
    const { opts, mods } = await relayHandOpts(dispatchDelegate)
    try {
      const emitted: unknown[] = []
      const ctx: YiExecContext = { taskId: 't1', emitProgress: (ev) => { emitted.push(ev) } }
      await expect(opts.onExec({ peer: 'claude', provider: 'codex', prompt: 'p', cwd: '/w' }, ctx)).resolves.toEqual({ ok: true, response: 'r' })
      expect(calls[0]!.slice(0, 3)).toEqual(['codex', 'p', '/w'])
      expect(typeof (calls[0]![3] as { onProgress?: unknown }).onProgress).toBe('function')
      expect(emitted).toEqual([{ kind: 'step', summary: 'tool: Read' }, { kind: 'artifact', summary: 'edit: Write' }])

      await opts.onExec({ prompt: 'no ctx' })
      expect(calls[1]).toEqual([undefined, 'no ctx', undefined, undefined])
    } finally { await mods.stopAll() }
  })

  it('relay-shaped hand ⇄ hub (in-memory frames): delegated progress reaches hub listeners and recentProgress', async () => {
    const hub = createYiHub()
    const { opts, mods } = await relayHandOpts(realDelegate(turn))
    try {
      // What the relay client does with these opts: createYiHand(opts), frames both ways.
      const hand = createYiHand(opts)
      const toHub = (raw: string) => hub.onMessage('h', raw)
      hand.setOutbound(toHub)
      hub.attach('h', (raw) => { void hand.onMessage(raw).then((frames) => frames.forEach(toHub)) })
      const live: Array<[string, YiProgressEvent]> = []
      hub.onProgress((h, ev) => { live.push([h, ev]) })

      const r = await hub.dispatchTask('h', { peer: 'claude', prompt: 'write out.md' }, 5_000)
      expect(r).toEqual({ ok: true, response: 'done: wrote out.md' })
      expect(live.slice(0, 2).map(([h, ev]) => [h, ev.seq, ev.kind, ev.summary])).toEqual([
        ['h', 1, 'step', 'tool: Read'], ['h', 2, 'artifact', 'edit: Write'],
      ])
      const recent = hub.recentProgress('h')
      expect(recent.length).toBe(live.length)
      // newest first
      expect(recent.at(-1)).toMatchObject({ handId: 'h', seq: 1, kind: 'step', summary: 'tool: Read' })
      expect(recent.at(-2)).toMatchObject({ handId: 'h', seq: 2, kind: 'artifact', summary: 'edit: Write' })
      expect(JSON.stringify(recent)).not.toContain('/private/notes.md')   // tool names only, never inputs
    } finally {
      await mods.stopAll()
      hub.dispose()
    }
  })

  it('direct ws hand ⇄ real hub server: progress streams live as task/progress and lands in the ring buffer', async () => {
    const hub = createYiHub()
    const server = createYiWsServer({ host: '127.0.0.1', port: 0, hub, verify: (id, t) => id === 'h' && t === token })
    await server.start()
    const mods = await startModules([yiModule({ yi_brain: { url: `ws://127.0.0.1:${server.port()}`, handId: 'h', authToken: token } } as any, { ...parts, dispatchDelegate: realDelegate(turn) })], { log: () => {} })
    try {
      await new Promise<void>((resolve, reject) => {
        const deadline = Date.now() + 3000
        const t = setInterval(() => {
          if (hub.isConnected('h')) { clearInterval(t); resolve() } else if (Date.now() > deadline) { clearInterval(t); reject(new Error('hand never connected')) }
        }, 5)
      })
      const live: YiProgressEvent[] = []
      hub.onProgress((_h, ev) => { live.push(ev) })
      const r = await hub.dispatchTask('h', { prompt: 'write out.md' }, 5_000)
      expect(r).toEqual({ ok: true, response: 'done: wrote out.md' })
      expect(live.slice(0, 2).map(ev => [ev.kind, ev.summary])).toEqual([['step', 'tool: Read'], ['artifact', 'edit: Write']])
      expect(hub.recentProgress('h', 2).map(e => e.seq)).toEqual(live.slice(-2).map(e => e.seq).reverse())
      expect(hub.recentProgress('someone-else')).toEqual([])
    } finally {
      await mods.stopAll()
      await server.stop()
      hub.dispose()
    }
  })
})

describe('yiModule: direct rendezvous accepts relay-invited hands (adversarial review 2026-12-06)', () => {
  const TOKEN = 'relay-invite-token-0123456789'

  it('verifyYiHandToken: A2A bearer OR a live yi_hands credential; wrong / empty / throwing ⇒ false', () => {
    const a2aRegistry = { verifyBearer: (id: string, tok: string) => (id === 'a2a-hand' && tok === 'a'.repeat(16) ? ({ id } as any) : null) }
    const relayHands = () => [{ handId: 'mini', token: TOKEN }]
    expect(verifyYiHandToken('a2a-hand', 'a'.repeat(16), { a2aRegistry, relayHands })).toBe(true)
    expect(verifyYiHandToken('mini', TOKEN, { a2aRegistry, relayHands })).toBe(true)
    expect(verifyYiHandToken('mini', `${TOKEN}x`, { a2aRegistry, relayHands })).toBe(false)
    expect(verifyYiHandToken('other', TOKEN, { a2aRegistry, relayHands })).toBe(false)
    expect(verifyYiHandToken('mini', '', { a2aRegistry, relayHands: () => [{ handId: 'mini', token: '' }] })).toBe(false)
    expect(verifyYiHandToken('mini', TOKEN, { a2aRegistry, relayHands: () => { throw new Error('config unreadable') } })).toBe(false)
  })

  it('`hand relay-invite --direct` hand authenticates on yi_hub_listen with its yi_hands token; a revoke cuts it off', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'wire-yi-direct-'))
    const probe = createServer()
    await new Promise<void>(r => probe.listen(0, '127.0.0.1', r))
    const port = (probe.address() as { port: number }).port
    await new Promise<void>(r => probe.close(() => r()))
    saveAgentConfig(stateDir, { yi_hands: [{ handId: 'mini', authToken: TOKEN }] } as any)
    const cfg = { yi_hub_listen: { host: '127.0.0.1', port }, yi_hands: [{ handId: 'mini', authToken: TOKEN }] }
    const mods = await startModules([yiModule(cfg as any, { ...parts, stateDir })], { log: () => {} })
    const hub = mods.provided<YiHub | undefined>('yi')!
    const prompts: string[] = []
    try {
      const ws = new WebSocket(`ws://127.0.0.1:${port}`)
      await new Promise<void>((r) => { ws.onopen = () => r() })
      const replies: unknown[] = []
      ws.onmessage = (ev) => {
        const m = JSON.parse(String(ev.data))
        replies.push(m)
        if (m.method === 'task/dispatch') {
          prompts.push(m.params.prompt)
          ws.send(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { taskId: m.params.taskId, ok: true, response: 'ran' } }))
        }
      }
      const closed = new Promise<void>((r) => { ws.onclose = () => r() })
      ws.send(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { handId: 'mini', clientName: 'x', capabilities: ['exec'], authToken: TOKEN } }))
      await new Promise<void>((r, j) => { const t0 = Date.now(); const t = setInterval(() => { if (hub.isConnected('mini')) { clearInterval(t); r() } else if (Date.now() - t0 > 2000) { clearInterval(t); j(new Error(`not attached: ${JSON.stringify(replies)}`)) } }, 5) })
      await expect(hub.dispatchTask('mini', { prompt: 'p1' }, 3000)).resolves.toEqual({ ok: true, response: 'ran' })

      // Owner revokes it (panel / `hand revoke`): yi_hands is read live, so the open socket is cut on the next frame.
      saveAgentConfig(stateDir, {} as any)
      const r2 = await hub.dispatchTask('mini', { prompt: 'p2-after-revoke' }, 3000)
      expect(r2.ok).toBe(false)
      await closed
      expect(prompts).toEqual(['p1'])
    } finally {
      await mods.stopAll()
      rmSync(stateDir, { recursive: true, force: true })
    }
  })

  it('a token that is not in yi_hands (nor A2A) is still refused on the direct path', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'wire-yi-direct-'))
    const probe = createServer()
    await new Promise<void>(r => probe.listen(0, '127.0.0.1', r))
    const port = (probe.address() as { port: number }).port
    await new Promise<void>(r => probe.close(() => r()))
    saveAgentConfig(stateDir, { yi_hands: [{ handId: 'mini', authToken: TOKEN }] } as any)
    const mods = await startModules([yiModule({ yi_hub_listen: { host: '127.0.0.1', port } } as any, { ...parts, stateDir })], { log: () => {} })
    const hub = mods.provided<YiHub | undefined>('yi')!
    try {
      const ws = new WebSocket(`ws://127.0.0.1:${port}`)
      await new Promise<void>((r) => { ws.onopen = () => r() })
      const got = new Promise<string>((r) => { ws.onmessage = (ev) => r(String(ev.data)) })
      ws.send(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { handId: 'mini', clientName: 'x', capabilities: ['exec'], authToken: 'not-the-token-xxxxxxxx' } }))
      expect(await got).toContain('unauthorized')
      expect(hub.isConnected('mini')).toBe(false)
    } finally {
      await mods.stopAll()
      rmSync(stateDir, { recursive: true, force: true })
    }
  })
})
