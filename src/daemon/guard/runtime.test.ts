import { describe, it, expect, vi } from 'vitest'
import { makeGuardRuntime } from './runtime'
import { initialState, type GuardState } from './scheduler'
import type { GuardLifecycle } from './lifecycle'
import type { ProviderInUse } from './targets'

const SAFE_BX = { safe: true, protection: 'protected', tunnelHealthy: true, detail: 'bx 保护中' }
const DOWN_BX = { safe: false, protection: 'off', tunnelHealthy: false, detail: 'bx 未保护(protection_state=off)' }

function rt(over: { enabled?: boolean; bx?: string | null; read?: typeof SAFE_BX | typeof DOWN_BX } = {}) {
  const log = vi.fn()
  const readBx = vi.fn(async () => over.read ?? SAFE_BX)
  const late: { sched: GuardLifecycle | null; inUse: ProviderInUse[] } = { sched: null, inUse: [] }
  const r = makeGuardRuntime({
    stateDir: '/nonexistent',
    log,
    isEnabled: () => over.enabled ?? true,
    findBx: () => (over.bx === undefined ? '/fake/bx' : over.bx),
    readBx,
    lifecycle: () => late.sched,
    providersInUse: () => late.inUse,
  })
  return { r, log, readBx, late }
}

function lifecycleWith(state: GuardState): GuardLifecycle {
  return { name: 'guard', stop: async () => {}, current: () => state, pokeNow: async () => state }
}

describe('makeGuardRuntime', () => {
  it('skipWhenUnsafe: unsafe → job never runs, one log line per unsafe episode, no throw', async () => {
    const { r, log } = rt({ read: DOWN_BX })
    const job = vi.fn(async () => {})
    const wrapped = r.skipWhenUnsafe('companion.push', job)
    await wrapped(); await wrapped(); await wrapped()
    expect(job).not.toHaveBeenCalled()
    expect(log.mock.calls.filter(c => String(c[1]).includes('companion.push: skipped'))).toHaveLength(1)
  })

  it('skipWhenUnsafe: safe → runs the job; recovery is logged once', async () => {
    let read = DOWN_BX as typeof SAFE_BX | typeof DOWN_BX
    const log = vi.fn()
    let sched: GuardLifecycle | null = null
    const r = makeGuardRuntime({ stateDir: '/x', log, isEnabled: () => true, findBx: () => '/fake/bx', readBx: async () => read, lifecycle: () => sched })
    const job = vi.fn(async () => {})
    const wrapped = r.skipWhenUnsafe('companion.ingest', job)
    await wrapped()
    expect(job).not.toHaveBeenCalled()
    read = SAFE_BX
    // 闸门的当场读数有 5s 短缓存;用调度器的新鲜读数顶替
    sched = (lifecycleWith({ ...initialState(), source: 'bx', safe: true, reachable: true, detail: 'bx 保护中', lastChecked: new Date().toISOString() }))
    await wrapped()
    expect(job).toHaveBeenCalledTimes(1)
    expect(log.mock.calls.some(c => String(c[1]).includes('resuming'))).toBe(true)
  })

  it('guard disabled → gate always safe, background jobs run, health says off', async () => {
    const { r, readBx } = rt({ enabled: false, read: DOWN_BX })
    const job = vi.fn(async () => {})
    await r.skipWhenUnsafe('x', job)()
    expect(job).toHaveBeenCalled()
    expect(readBx).not.toHaveBeenCalled()
    expect(r.health()).toEqual(expect.objectContaining({ enabled: false, source: 'off', safe: true }))
  })

  it('health mirrors the scheduler state once it has run', () => {
    const { r, late } = rt()
    late.sched = (lifecycleWith({ ...initialState(), source: 'bx', safe: false, reachable: false, detail: 'bx 隧道不健康(tunnel_healthy=false)', ip: '9.9.9.9', lastChecked: '2026-10-02T10:00:00.000Z' }))
    expect(r.health()).toMatchObject({ enabled: true, source: 'bx', safe: false, detail: 'bx 隧道不健康(tunnel_healthy=false)', ip: '9.9.9.9', checked_at: '2026-10-02T10:00:00.000Z' })
  })

  // 守护 v2:Claude 聊天暂停不该连累 DeepSeek / Cursor auto 的后台判断。
  it('skipWhenUnsafe: unsafe but an unprotected provider is in use → the job still runs; protected refusals inside are swallowed with ONE log line', async () => {
    const { r, log, late } = rt({ read: DOWN_BX })
    late.inUse = [{ id: 'claude', model: null }, { id: 'cursor', model: 'auto' }]
    const { NetworkUnprotectedError } = await import('../../lib/network-gate')
    const job = vi.fn(async () => { throw new NetworkUnprotectedError({ safe: false, source: 'bx', detail: 'x' }, 'Claude') })
    const wrapped = r.skipWhenUnsafe('companion.introspect', job)
    await wrapped(); await wrapped()
    expect(job).toHaveBeenCalledTimes(2)
    expect(log.mock.calls.filter(c => String(c[1]).includes('companion.introspect'))).toHaveLength(1)
  })

  it('skipWhenUnsafe: unsafe and everything in use is protected → skipped quietly', async () => {
    const { r, late } = rt({ read: DOWN_BX })
    late.inUse = [{ id: 'claude', model: null }, { id: 'agy', model: null }]
    const job = vi.fn(async () => {})
    await r.skipWhenUnsafe('companion.push', job)()
    expect(job).not.toHaveBeenCalled()
  })

  it('skipWhenUnsafe: ordinary errors still propagate (domestic failures are not relabelled)', async () => {
    const { r } = rt({ read: SAFE_BX })
    await expect(r.skipWhenUnsafe('x', async () => { throw new Error('ECONNREFUSED') })()).rejects.toThrow('ECONNREFUSED')
  })

  it('health before the scheduler ran falls back to the last gate verdict (fail-closed reading visible)', async () => {
    const { r } = rt({ read: DOWN_BX })
    await r.gate.check()
    expect(r.health()).toEqual(expect.objectContaining({ enabled: true, source: 'bx', safe: false }))
  })
})

it('cached-only guard requires current source, enablement and freshness without refreshing', () => {
  let enabled = true
  let bx: string | null = '/fixture/bx'
  const date = (age: number) => new Date(Date.now()-age).toISOString()
  let state: GuardState = initialState()
  const lifecycle = { ...lifecycleWith(state), current:()=>state, pokeNow:vi.fn(async()=>state) }
  const readBx = vi.fn(async()=>SAFE_BX)
  const probeOnce = vi.fn(async()=>({reachable:true}))
  const runtime = makeGuardRuntime({stateDir:'/nonexistent',log:()=>{},isEnabled:()=>enabled,findBx:()=>bx,
    readBx,probeOnce,lifecycle:()=>lifecycle})
  expect(runtime.cachedSafe()).toBe(false)
  state = {...state,source:'bx',safe:true,lastChecked:date(31_000)}
  expect(runtime.cachedSafe()).toBe(false)
  state.lastChecked = date(0)
  expect(runtime.cachedSafe()).toBe(true)
  state.lastChecked = date(-60_000)
  expect(runtime.cachedSafe()).toBe(false)
  state.lastChecked = date(0)
  bx = null
  expect(runtime.cachedSafe()).toBe(false)
  state.source = 'probe'
  expect(runtime.cachedSafe()).toBe(true)
  state.lastChecked = date(360_000)
  expect(runtime.cachedSafe()).toBe(false)
  state.lastChecked = date(0)
  enabled = false
  expect(runtime.cachedSafe()).toBe(false)
  expect(lifecycle.pokeNow).not.toHaveBeenCalled()
  expect(readBx).not.toHaveBeenCalled()
  expect(probeOnce).not.toHaveBeenCalled()
})
