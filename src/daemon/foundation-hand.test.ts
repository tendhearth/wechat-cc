import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PENDING_CONTINUITY_RESTORE_FILE } from '../features/continuity'
import { markCleanShutdown } from '../lib/restart-markers'
import { openFoundation } from './foundation'

let stateDir: string
const undo: Array<() => void> = []
const brain = { handId: 'seat', authToken: 'x'.repeat(32), relay: { hubDaemonId: 'id', relayUrl: '中继' } }
function config(data: unknown) { writeFileSync(join(stateDir, 'agent-config.json'), JSON.stringify(data)) }
function open(handOnly = true) { return openFoundation({ stateDir, handOnly }, undo) }

beforeEach(() => {
  stateDir = mkdtempSync(join(tmpdir(), 'cc-foundation-'))
  vi.stubEnv('WECHAT_STATE_DIR', stateDir)
  config({ yi_brain: brain })
})
afterEach(() => {
  for (const close of undo.splice(0).reverse()) close()
  vi.unstubAllEnvs()
  rmSync(stateDir, { recursive: true, force: true })
})

it('合法的手可以开库，并把只当手的约束交给后台模块', async () => {
  const f = await open()
  expect(f.accounts).toEqual([])
  expect(f.handOnly).toBe(true)
})

it.each([true, false])('有退役标记就拒绝启动，内容随意，只当手 %s', async handOnly => {
  writeFileSync(join(stateDir, 'brain-retired.json'), '已搬走')
  await expect(open(handOnly)).rejects.toThrow(/退役.*主脑在别处.*删.*brain-retired.json/)
  expect(undo).toHaveLength(0)
})

it.each([undefined, {}, { ...brain, authToken: '短' }])('缺少或写错 yi_brain 时不启动 %j', async yi_brain => {
  config({ yi_brain })
  await expect(open()).rejects.toThrow(/--hand-only.*yi_brain/)
  expect(existsSync(join(stateDir, 'wechat-cc.db'))).toBe(false)
})

it.each([
  ['remote_tunnel', true], ['yi_hub_listen', { host: '', port: 1 }], ['yi_hub_relay', true],
  ['yi_hands', [{ handId: 'seat', authToken: brain.authToken }]], ['a2a_listen', { port: 1 }],
  ['hub_ha', { role: 'primary', initialEpoch: 1 }], ['yi_hands', []],
] as const)('只当手时拒绝主脑配置 %s', async (key, value) => {
  config({ yi_brain: brain, [key]: value })
  await expect(open()).rejects.toThrow(new RegExp(`--hand-only.*${key}`))
  expect(undo).toHaveLength(0)
})

it('只当手时有微信账号就不启动', async () => {
  const account = join(stateDir, 'accounts', 'bot')
  mkdirSync(account, { recursive: true })
  writeFileSync(join(account, 'account.json'), JSON.stringify({ botId: 'bot', userId: 'id', baseUrl: '' }))
  writeFileSync(join(account, 'token'), '测试')
  await expect(open()).rejects.toThrow(/--hand-only.*微信账号/)
  expect(undo).toHaveLength(0)
})

it('只当手时先挡住待恢复的延续包，不打开也不删除它', async () => {
  const pending = join(stateDir, PENDING_CONTINUITY_RESTORE_FILE)
  writeFileSync(pending, '原样保留')
  await expect(open()).rejects.toThrow(/--hand-only.*延续包/)
  expect(readFileSync(pending, 'utf8')).toBe('原样保留')
  expect(undo).toHaveLength(0)
})

it.each(['退役', '主脑配置'])('等上一个后台停下时才写入%s，拿到锁也不能启动', async change => {
  const pid = join(stateDir, 'server.pid')
  writeFileSync(pid, String(process.pid))
  markCleanShutdown(stateDir, '测试')
  const boot = open()
  await new Promise(resolve => setTimeout(resolve, 0))
  if (change === '退役') writeFileSync(join(stateDir, 'brain-retired.json'), '')
  else config({ yi_brain: brain, remote_tunnel: true })
  rmSync(pid)
  await expect(boot).rejects.toThrow(change === '退役' ? /退役/ : /remote_tunnel/)
  expect(existsSync(join(stateDir, 'wechat-cc.db'))).toBe(false)
})
