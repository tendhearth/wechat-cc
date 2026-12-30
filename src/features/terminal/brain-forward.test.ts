import { describe, it, expect, vi } from 'vitest'
import { makeBrainForwarder } from './brain-forward'
import type { A2AAgentRecord } from '../../lib/agent-config'
import { PRESENT_IDLE_S } from '../../app/cli-events'
import { createA2AClient } from '../../adapters/a2a/a2a-client'
import { RELAY_POLL_MS } from '../../cli/hook'
import { createYiHand } from '../../app/yi-hand'
import { buildResponse } from '../../domain/yi-protocol'

const rec = (over: Partial<A2AAgentRecord> = {}): A2AAgentRecord => ({
  id: 'brain', name: 'brain', url: 'http://10.0.0.2:8717/a2a', inbound_api_key: 'x'.repeat(16), outbound_api_key: 'k'.repeat(16),
  capabilities: [], paused: false, transport: 'push', may_exec: true, ...over,
} as A2AAgentRecord)

function harness(records: A2AAgentRecord[], responses: Record<string, unknown> = {}) {
  const calls: { url: string; bearer: string; body: unknown }[] = []
  const desktop: string[] = []
  const logs: string[] = []
  const fwd = makeBrainForwarder({
    registry: { list: () => records },
    client: { send: async (req) => { calls.push(req); const r = responses[req.url.replace(/^.*\/a2a/, '/a2a')]; return r === 'fail' ? { ok: false, error: 'ECONNREFUSED' } : { ok: true, response: r ?? {} } } },
    selfId: 'win-test',
    notifyDesktop: async (t) => { desktop.push(t); return true },
    projectName: (c) => c,
    log: (tag, line) => { logs.push(`[${tag}] ${line}`) },
  })
  return { fwd, calls, desktop, logs }
}

const ev = { source: 'claude' as const, kind: 'stop' as const, session_id: 'abc123', cwd: '/w', text: 'done', idle_s: 900, machine: 'win-test' }

describe('手经中继转发终端消息', () => {
  const req = { source: 'claude' as const, session_id: 'abc123', cwd: '/w', tool_name: 'Bash', idle_s: 900 }
  async function relay() {
    const frames: string[] = [], desktop: string[] = []
    const hand = createYiHand({ handId: 'home', authToken: '', capabilities: [], onExec: async () => ({ ok: true, response: '' }) })
    hand.setOutbound(raw => frames.push(raw), 'relay')
    await hand.onMessage(buildResponse(1, { sessionId: 's_home', cli: true }))
    const a2a: unknown[] = []
    const fwd = makeBrainForwarder({
      registry: { list: () => [rec()] }, selfId: 'win-test',
      client: { send: async r => { a2a.push(r); return { ok: false } } },
      relay: hand.cli, notifyDesktop: async t => { desktop.push(t); return true },
      projectName: cwd => cwd, log: () => {},
    })
    return { fwd, frames, desktop, hand, a2a }
  }

  it('人在工位上时完成通知只在本机弹，批准也交给终端自己问', async () => {
    const { fwd, frames, desktop } = await relay()
    expect(await fwd.event({ ...ev, idle_s: 1 })).toBe('noop')
    expect(desktop[0]).toContain('Claude 完成了')
    expect(await fwd.permissionOpen({ ...req, idle_s: 1 })).toEqual({ status: 'owner_present' })
    expect(frames).toHaveLength(0)
    await fwd.event(ev)
    expect(frames).toHaveLength(1)
    expect(JSON.parse(frames[0]!).method).toBe('cli/event')
  })

  it('人不在时，只报了 app 的会话照常转发完成和权限请求', async () => {
    const { fwd, frames, hand } = await relay()
    const terminal = { bundle_id: 'com.example.agentapp' }
    await fwd.event({ ...ev, terminal })
    const open = fwd.permissionOpen({ ...req, terminal })
    const sent = frames.map(frame => JSON.parse(frame))
    expect(sent).toMatchObject([{ method: 'cli/event', params: { terminal } }, { method: 'cli/permission', params: { terminal } }])
    await hand.onMessage(buildResponse(sent[1].id, { status: 'owner_present' }))
    await expect(open).resolves.toEqual({ status: 'owner_present' })
  })

  it('主脑不回话时，登记在钩子的五秒内退回本机，轮询只等这一轮', async () => {
    vi.useFakeTimers()
    try {
      const { fwd, frames } = await relay()
      const open = fwd.permissionOpen(req)
      await vi.advanceTimersByTimeAsync(4999)
      expect(await open).toBeNull()
      const poll = fwd.permissionWait('ab123', 3000)
      await vi.advanceTimersByTimeAsync(5000)
      expect(await poll).toBe('unknown')
      expect(frames).toHaveLength(2)
    } finally { vi.useRealTimers() }
  })

  it('中继断开时不转发也不等重连', async () => {
    const { fwd, frames, hand, a2a } = await relay()
    hand.setOutbound(null)
    expect(await fwd.permissionOpen(req)).toBeNull()
    expect(await fwd.permissionWait('ab123', 20_000)).toBe('unknown')
    expect(await fwd.event(ev)).toBe('noop')
    expect(frames).toHaveLength(0)
    expect(a2a).toHaveLength(0)
    expect(fwd.ready()).toBe(false)
  })
})

describe('brain forwarder(手侧)', () => {
  it('A2A 跟着钩子等一整轮，第 15 秒的批准仍能送回终端', async () => {
    vi.useFakeTimers()
    try {
      vi.stubGlobal('fetch', (_url: string, { signal, body }: RequestInit) => {
        const { wait_ms } = JSON.parse(String(body))
        return new Promise<Response>((resolve, reject) => {
          signal?.addEventListener('abort', () => reject(signal.reason))
          setTimeout(() => resolve(Response.json({ hash: 'k3x9z', status: wait_ms >= 15_000 ? 'allow' : 'pending' })), 15_000)
        })
      })
      const fwd = makeBrainForwarder({
        registry: { list: () => [rec()] }, client: createA2AClient(), selfId: 'home',
        projectName: cwd => cwd, log: () => {},
      })
      const decision = fwd.permissionWait('k3x9z', RELAY_POLL_MS)
      await vi.advanceTimersByTimeAsync(15_000)
      expect(await decision).toBe('allow')
    } finally {
      vi.unstubAllGlobals()
      vi.useRealTimers()
    }
  })

  it('没有能叫回去的脑(占位 url / unused key / 没 may_exec / paused)→ brain() null,event noop', async () => {
    expect(harness([rec({ url: 'http://brain.local/a2a' })]).fwd.brain()).toBeNull()
    expect(harness([rec({ outbound_api_key: 'unused' })]).fwd.brain()).toBeNull()
    expect(harness([rec({ may_exec: false })]).fwd.brain()).toBeNull()
    expect(harness([rec({ paused: true })]).fwd.brain()).toBeNull()
    expect(await harness([]).fwd.event(ev)).toBe('noop')
  })

  it('有脑:事件 POST 到 <脑>/a2a/cli/event,带 agent_id 与 Bearer,回 action', async () => {
    const h = harness([rec()], { '/a2a/cli/event': { ok: true, action: 'scheduled' } })
    expect(h.fwd.brain()).toEqual({ id: 'brain', url: 'http://10.0.0.2:8717', key: 'k'.repeat(16) })
    expect(await h.fwd.event(ev)).toBe('scheduled')
    expect(h.calls[0]!.url).toBe('http://10.0.0.2:8717/a2a/cli/event')
    expect(h.calls[0]!.bearer).toBe('k'.repeat(16))
    expect(h.calls[0]!.body).toMatchObject({ agent_id: 'win-test', session_id: 'abc123', kind: 'stop' })
  })

  it('人就在这只手前(idle_s 小)→ 本机桌面通知,不转;权限也直接 owner_present', async () => {
    const h = harness([rec()])
    expect(await h.fwd.event({ ...ev, idle_s: PRESENT_IDLE_S - 1 })).toBe('noop')
    expect(h.calls).toEqual([])
    expect(h.desktop[0]).toContain('Claude 完成了')
    expect(await h.fwd.permissionOpen({ source: 'claude', session_id: 'abc123', cwd: '/w', tool_name: 'Bash', idle_s: 3 })).toEqual({ status: 'owner_present' })
    expect(h.logs.at(-1)).toBe('[CLI_PERMISSION] owner present for abc123: leave it to the terminal (claude Bash, idle 3s)')
  })

  it('权限:登记 → 记住 hash;轮询 → 同路径带 hash;脑不通 → null / unknown', async () => {
    const h = harness([rec()], { '/a2a/cli/permission': { status: 'pending', hash: 'k3x9z' } })
    expect(await h.fwd.permissionOpen({ source: 'codex', session_id: 's', cwd: '/w', tool_name: 'Bash', idle_s: 900 })).toEqual({ status: 'pending', hash: 'k3x9z' })
    expect(h.fwd.ownsHash('k3x9z')).toBe(true)
    expect(h.fwd.ownsHash('zzzzz')).toBe(false)
    const w = harness([rec()], { '/a2a/cli/permission': { hash: 'k3x9z', status: 'allow' } })
    expect(await w.fwd.permissionWait('k3x9z', 5000)).toBe('allow')
    expect(w.calls[0]!.body).toMatchObject({ hash: 'k3x9z', wait_ms: 5000, agent_id: 'win-test' })
    const down = harness([rec()], { '/a2a/cli/permission': 'fail', '/a2a/cli/event': 'fail' })
    expect(await down.fwd.permissionOpen({ source: 'codex', session_id: 's', cwd: '/w', tool_name: 'Bash' })).toBeNull()
    expect(await down.fwd.permissionWait('k3x9z', 10)).toBe('unknown')
    expect(await down.fwd.event(ev)).toBe('noop')
  })
})
