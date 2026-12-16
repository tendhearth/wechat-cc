import { afterEach, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defaultCompanionConfig, saveCompanionConfig } from '../../lib/companion-config'
import { wireConnections, type WireConnectionsDeps } from './wire-connections'

vi.mock('../../lib/fs-access', () => ({ hasFullDiskAccess: () => null }))

const dirs: string[] = []
afterEach(() => dirs.splice(0).forEach(dir => rmSync(dir, { recursive: true, force: true })))

function fixture() {
  const stateDir = mkdtempSync(join(tmpdir(), 'cc-connections-'))
  dirs.push(stateDir)
  const outboundHealth = vi.fn(() => ({ state: 'unknown' }))
  const phoneDevices = vi.fn(() => 0)
  const read = (handOnly: boolean) => wireConnections({
    stateDir, handOnly, phoneDevices, ownerChatId: () => null,
    ilink: { outboundHealth, sessionState: { listExpired: () => [] } } as unknown as WireConnectionsDeps['ilink'],
    boot: {
      registry: {
        get: () => ({ provider: { probeStatus: () => ({ state: 'awaiting_turn' }) } }),
        has: () => true, namesOf: () => ({ name: 'Claude' }),
      },
      resolve: () => null, coordinator: { getMode: () => ({ kind: 'solo', provider: 'claude' }) },
    } as unknown as WireConnectionsDeps['boot'],
    terminalHooks: { capabilityInput: () => ({ sources: [{ source: 'codex', health: 'ok' }], sessions7d: 1 }) },
  })().capabilities?.map(c => c.code)
  return { stateDir, read, outboundHealth, phoneDevices }
}

it('只当手时保留本地大脑探测和会话，不查微信和手机，也不预告没有主人的整理', () => {
  const f = fixture()
  expect(f.read(true)).toEqual(['brain.probe_awaiting_turn', 'terminal.ok'])
  expect(f.outboundHealth).not.toHaveBeenCalled()
  expect(f.phoneDevices).not.toHaveBeenCalled()
  expect(f.read(false)).toEqual(['wechat.idle', 'brain.probe_awaiting_turn', 'memory.first', 'terminal.ok', 'phone.relay_off'])
})

it('手上显式配置了有效的主人对话并开启整理时才显示记忆', async () => {
  const f = fixture()
  const config = { ...defaultCompanionConfig(), default_chat_id: 'owner' }
  await saveCompanionConfig(f.stateDir, config)
  expect(f.read(true)).toEqual(['brain.probe_awaiting_turn', 'memory.first', 'terminal.ok'])
  await saveCompanionConfig(f.stateDir, { ...config, memory_nightly_enabled: false })
  expect(f.read(true)).toEqual(['brain.probe_awaiting_turn', 'terminal.ok'])
  await saveCompanionConfig(f.stateDir, { ...config, default_chat_id: '../invalid' })
  expect(f.read(true)).toEqual(['brain.probe_awaiting_turn', 'terminal.ok'])
})
