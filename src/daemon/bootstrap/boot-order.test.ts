/**
 * boot 顺序钉子(spec 2026-09-27-bootstrap-split,Review Focus #1;架构终态 A2 起 bootstrap 是一组模块)。
 * 模块表的顺序 = 开机顺序 = 关机的倒序,也就是 supervisor 收养的那一组的名字序列。多一块、少一块、换位都在这里红。
 */
import { describe, it, expect, vi } from 'vitest'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openTestDb } from '../../lib/db'
import { SubsystemSupervisor } from '../subsystems'
import { bootstrapModules, buildBootstrap, type Bootstrap } from './index'
import { removeTempDir } from '../../lib/test-temp'
import { streamPair } from '../../test-support/yi-stream'
import { createYiHub } from '../../app/yi-hub'
import { startModules } from '../modules/container'
import { attachYiHandStream } from '../yi-stream-transport'
import { wireConnections } from '../wiring/wire-connections'
import * as relay from '../yi-relay-client'

function ilinkStub() {
  return {
    sendMessage: vi.fn(), sendFile: vi.fn(), editMessage: vi.fn(), broadcast: vi.fn(), sharePage: vi.fn(), resurfacePage: vi.fn(), setUserName: vi.fn(),
    projects: { list: () => [], switchTo: vi.fn(), add: vi.fn(), remove: vi.fn() },
    voice: {} as any,
    companion: {
      enable: vi.fn(), disable: vi.fn(), snooze: vi.fn(), personaSwitch: vi.fn(), triggerAdd: vi.fn(), triggerRemove: vi.fn(), triggerPause: vi.fn(),
      status: () => ({ enabled: false, timezone: 'Asia/Shanghai', per_project_persona: {}, personas_available: [], triggers: [], snooze_until: null, pushes_last_24h: 0, runs_last_24h: 0 }),
    },
    askUser: vi.fn(),
  }
}

describe('buildBootstrap boot order', () => {
  it('只配了中继的手，终端出口用的是后台已连上的那条流', async () => {
    const db = openTestDb(), stateDir = mkdtempSync(join(tmpdir(), 'boot-yi-cli-'))
    const [b, h] = streamPair()
    const hub = createYiHub()
    const close = attachYiHandStream(hub, 'home', b)
    const frames: string[] = []
    b.onMessage(raw => frames.push(JSON.parse(raw).method))
    const create = relay.createYiResilientHandClient
    const factory = vi.spyOn(relay, 'createYiResilientHandClient').mockImplementation(opts =>
      create({ ...opts, openRelay: async () => h }))
    writeFileSync(join(stateDir, 'agent-config.json'), JSON.stringify({
      yi_brain: { relay: { relayUrl: 'wss://relay.test', hubDaemonId: 'test' }, handId: 'home', authToken: 'k'.repeat(16) },
    }))
    const mods = await startModules(bootstrapModules({ deps: () => ({
      db, stateDir, ilink: ilinkStub() as any, log: () => {}, lastActiveChatId: () => null,
      loadProjects: () => ({ projects: { P: { path: '/p', last_active: 0 } }, current: 'P' }),
    }) }), { log: () => {} })
    try {
      const boot = mods.provided<Bootstrap>('bootstrap')!
      expect(hub.isConnected('home')).toBe(true)
      const read = wireConnections({ stateDir, boot, ilink: ilinkStub() as any, ownerChatId: () => null, phoneDevices: () => 0, handOnly: false, fullDiskAccess: () => null })
      const connected = read()
      expect(connected.homeConnection).toBe('connected')
      boot.yiCli?.event({ source: 'claude', session_id: 's', cwd: '/work', kind: 'prompt' })
      await Promise.resolve()
      expect(frames).toEqual(['initialize', 'cli/event'])
      close()
      await vi.waitFor(() => expect(read().homeConnection).toBe('disconnected'))
      expect(read().generatedAt).toBe(connected.generatedAt)
      // 改为只有 A2A 配对，旧连接的状态也不能带过去。
      const peer = { id: 'peer', name: '电脑', url: 'http://127.0.0.1/a2a', capabilities: [], inbound_api_key: 'k'.repeat(16), outbound_api_key: 'v'.repeat(16) }
      for (const may_exec of [true, false]) {
        writeFileSync(join(stateDir, 'agent-config.json'), JSON.stringify({ a2a_agents: [{ ...peer, may_exec }] }))
        expect(read().homeConnection).toBe(may_exec ? 'unknown' : undefined)
      }
    } finally {
      await mods.stopAll()
      factory.mockRestore()
      close()
      db.close()
      removeTempDir(stateDir)
    }
  }, 20_000)

  it('模块序列 == boot-base → knowledge → boot-core → self-restart → idle-sweep → social → mailbox-poller → a2a-server → pairing → yi → bootstrap', async () => {
    const sup = new SubsystemSupervisor(() => {})
    const boot = await buildBootstrap({
      supervisor: sup,
      db: openTestDb(),
      stateDir: mkdtempSync(join(tmpdir(), 'boot-order-')),
      ilink: ilinkStub() as any,
      loadProjects: () => ({ projects: { P: { path: '/p', last_active: 0 } }, current: 'P' }),
      lastActiveChatId: () => 'chat-1',
      log: () => {},
      internalApi: { baseUrl: 'http://127.0.0.1:0', tokenFilePath: join(tmpdir(), 'token') },
    })
    try {
      const names = sup.statuses().map(s => s.name)
      expect(names).toEqual(['boot-base', 'knowledge', 'boot-core', 'self-restart', 'idle-sweep', 'social', 'mailbox-poller', 'a2a-server', 'pairing', 'yi', 'bootstrap'])
      // 测试环境什么都没配:可选的几样都是 off,不是 degraded(没配 ≠ 坏了)
      expect(sup.statuses().filter(s => s.state === 'degraded')).toEqual([])
    } finally {
      await boot.sessionManager.shutdown()
      boot.knowledge?.store.close()
      await boot.a2aServer?.stop()
    }
  }, 20_000)
})

describe('一个可选模块坏了,不连累 bootstrap(架构终态 A2 评审)', () => {
  it('yi 的端口被占 ⇒ 只有 yi degraded;bootstrap 照常起、没有 yiHub', async () => {
    const { createServer } = await import('node:net')
    const { writeFileSync } = await import('node:fs')
    const blocker = createServer()
    await new Promise<void>(r => blocker.listen(0, '127.0.0.1', r))
    const port = (blocker.address() as { port: number }).port
    const stateDir = mkdtempSync(join(tmpdir(), 'boot-yi-'))
    writeFileSync(join(stateDir, 'agent-config.json'), JSON.stringify({ provider: 'claude', dangerouslySkipPermissions: false, autoStart: false, closeStopsDaemon: false, yi_hub_listen: { host: '127.0.0.1', port } }))
    const sup = new SubsystemSupervisor(() => {})
    try {
      const boot = await buildBootstrap({
        supervisor: sup, db: openTestDb(), stateDir, ilink: ilinkStub() as any,
        loadProjects: () => ({ projects: {}, current: null }), lastActiveChatId: () => null, log: () => {},
        internalApi: { baseUrl: 'http://127.0.0.1:0', tokenFilePath: join(tmpdir(), 'token') },
      })
      expect(boot).toBeDefined()
      expect(boot.yiHub).toBeUndefined()
      const states = Object.fromEntries(sup.statuses().map(s => [s.name, s.state]))
      expect(states.yi).toBe('degraded')
      expect(states.bootstrap).toBe('ok')
      await boot.sessionManager.shutdown()
    } finally { blocker.close() }
  }, 20_000)
})
