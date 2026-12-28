// 「这台不用 Claude」(主人 2026-12-24):agent-config 的 disabled_providers 从开机到微信一条线走通。
// 停用的那家不注册 ⇒ 以前切到过它的对话由默认那家答、/cc 说清楚是停用了、桌面不催着去接它。
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { startTestDaemon } from './harness'

describe('e2e: 停用一家 provider', () => {
  it('停用 Claude:旧对话改由 Codex 答,/cc 说停用了,桌面的名单里没有它', async () => {
    let claudeCalls = 0
    const daemon = await startTestDaemon({
      dangerously: true,
      access: { admins: ['chat1'] },
      modes: { chat1: { kind: 'solo', provider: 'claude' } },
      seedFiles: { 'agent-config.json': JSON.stringify({ provider: 'codex', disabled_providers: ['claude'], dangerouslySkipPermissions: true, autoStart: false, closeStopsDaemon: false }) },
      claudeScript: { async onDispatch() { claudeCalls++; return { toolCalls: [], finalText: '我是 Claude' } } },
      codexScript: { async onDispatch() { return { toolCalls: [], finalText: '我是 Codex' } } },
    })
    const said = () => daemon.ilink.outbox().filter(m => m.chatId === 'chat1' && m.endpoint === 'sendmessage').map(m => m.text ?? '')
    const until = async (text: string) => { for (let i = 0; i < 160 && !said().some(t => t.includes(text)); i++) await new Promise(r => setTimeout(r, 50)); expect(said().join('\n')).toContain(text) }
    try {
      daemon.sendText('chat1', '你好')
      await until('我是 Codex')
      daemon.sendText('chat1', '/cc')
      await until('在这台电脑上停用了')
      const info = JSON.parse(readFileSync(join(daemon.stateDir, 'internal-api-info.json'), 'utf8')) as { baseUrl: string; tokenFilePath: string }
      const health = await (await fetch(`${info.baseUrl}/v1/llm/health`, { headers: { authorization: `Bearer ${readFileSync(info.tokenFilePath, 'utf8').trim()}` } })).json() as { registered: string[]; unconfigured: Array<{ provider: string }> }
      expect(health.registered).toContain('codex')
      expect(health.registered).not.toContain('claude')
      expect(health.unconfigured.map(u => u.provider)).not.toContain('claude')
      expect(claudeCalls).toBe(0)
    } finally { await daemon.stop() }
  })
})
