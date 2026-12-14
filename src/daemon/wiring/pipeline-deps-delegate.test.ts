import { describe, expect, it, vi } from 'vitest'
import { makeDelegateToHand } from './pipeline-deps'

describe('makeDelegateToHand routing', () => {
  const wsHand = { id: 'home', name: '家里', url: 'http://x/a2a', inbound_api_key: 'k'.repeat(16), outbound_api_key: 'o', capabilities: ['exec'], paused: false, may_exec: false, transport: 'ws' as const }

  it('routes a ws hand through the hub', async () => {
    const hub = { dispatchTask: vi.fn().mockResolvedValue({ ok: true, response: 'via-ws' }), attach: vi.fn(), detach: vi.fn(), isConnected: () => true, onMessage: vi.fn() }
    const delegate = makeDelegateToHand({
      listHands: () => [wsHand],
      hub,
      pushDelegate: vi.fn(),
      selfId: 'wechat-cc',
      timeoutMs: 1000,
    })
    await expect(delegate('家里', 'do x')).resolves.toEqual({ ok: true, response: 'via-ws' })
    // peer 不再由大脑写死 —— 见 pipeline-deps.ts 的 makeDelegateToHand。
    expect(hub.dispatchTask).toHaveBeenCalledWith('home', { prompt: 'do x' }, 1000)
  })

  it('unknown hand → known list', async () => {
    const delegate = makeDelegateToHand({ listHands: () => [wsHand], hub: { dispatchTask: vi.fn() } as never, pushDelegate: vi.fn(), selfId: 'x', timeoutMs: 1000 })
    await expect(delegate('火星', 'x')).resolves.toEqual({ ok: false, reason: 'unknown_hand', knownHands: ['家里'] })
  })

  it('cap:<capability> routes through dispatchByCapability', async () => {
    const hub = { dispatchTask: vi.fn(), isConnected: () => true, dispatchByCapability: vi.fn().mockResolvedValue({ ok: true, response: 'gpu-done', handId: 'rig' }) }
    const delegate = makeDelegateToHand({ listHands: () => [], hub, pushDelegate: vi.fn(), selfId: 'x', timeoutMs: 500 })
    await expect(delegate('cap: gpu ', 'train')).resolves.toEqual({ ok: true, response: 'gpu-done', handId: 'rig' })
    expect(hub.dispatchByCapability).toHaveBeenCalledWith({ requiredCapabilities: ['gpu'], prompt: 'train' }, 500)
    expect(hub.dispatchTask).not.toHaveBeenCalled()
  })

  it('cap: without a capability-capable hub falls through to unknown_hand', async () => {
    const hub = { dispatchTask: vi.fn(), isConnected: () => false }
    const delegate = makeDelegateToHand({ listHands: () => [], hub, pushDelegate: vi.fn(), selfId: 'x', timeoutMs: 500 })
    await expect(delegate('cap:gpu', 'x')).resolves.toEqual({ ok: false, reason: 'unknown_hand', knownHands: [] })
  })

  it('configured relay hand (yi_hands) resolves by id or display name → hub.dispatchTask', async () => {
    const hub = { dispatchTask: vi.fn().mockResolvedValue({ ok: true, response: 'via-relay' }), isConnected: () => true }
    const pushDelegate = vi.fn()
    const delegate = makeDelegateToHand({
      listHands: () => [], hub, pushDelegate, selfId: 'x', timeoutMs: 700,
      yiHands: () => [{ id: 'office', name: '公司' }],
    })
    await expect(delegate('公司', 'do y')).resolves.toEqual({ ok: true, response: 'via-relay' })
    await expect(delegate('office', 'do z')).resolves.toEqual({ ok: true, response: 'via-relay' })
    expect(hub.dispatchTask).toHaveBeenNthCalledWith(1, 'office', { prompt: 'do y' }, 700)
    expect(hub.dispatchTask).toHaveBeenNthCalledWith(2, 'office', { prompt: 'do z' }, 700)
    expect(pushDelegate).not.toHaveBeenCalled()
  })

  it('a hand live on the hub resolves by handId', async () => {
    const hub = {
      dispatchTask: vi.fn().mockResolvedValue({ ok: true, response: 'live' }), isConnected: () => true,
      listHands: () => [{ handId: 'laptop', capabilities: ['exec'], connected: true }],
    }
    const delegate = makeDelegateToHand({ listHands: () => [], hub, pushDelegate: vi.fn(), selfId: 'x', timeoutMs: 1000 })
    await expect(delegate('laptop', 'go')).resolves.toEqual({ ok: true, response: 'live' })
    expect(hub.dispatchTask).toHaveBeenCalledWith('laptop', { prompt: 'go' }, 1000)
  })

  it('a2a push hands still route through pushDelegate', async () => {
    const pushHand = { ...wsHand, id: 'nas', name: 'NAS', transport: 'push' as const }
    const pushDelegate = vi.fn().mockResolvedValue({ ok: true, response: 'pushed' })
    const hub = { dispatchTask: vi.fn(), isConnected: () => false }
    const delegate = makeDelegateToHand({ listHands: () => [pushHand], hub, pushDelegate, selfId: 'brain', timeoutMs: 1000, yiHands: () => [{ id: 'office', name: '公司' }] })
    await expect(delegate('NAS', 'ls')).resolves.toEqual({ ok: true, response: 'pushed' })
    expect(pushDelegate).toHaveBeenCalledWith(pushHand, { prompt: 'ls' }, 'brain', 1000)
    expect(hub.dispatchTask).not.toHaveBeenCalled()
  })

  it('unknown hand lists a2a and relay hands', async () => {
    const delegate = makeDelegateToHand({
      listHands: () => [wsHand], hub: { dispatchTask: vi.fn(), isConnected: () => false }, pushDelegate: vi.fn(), selfId: 'x', timeoutMs: 1000,
      yiHands: () => [{ id: 'office', name: '公司' }, { id: 'lab', name: 'lab' }],
    })
    await expect(delegate('火星', 'x')).resolves.toEqual({ ok: false, reason: 'unknown_hand', knownHands: ['家里', '公司', 'lab'] })
  })
})
