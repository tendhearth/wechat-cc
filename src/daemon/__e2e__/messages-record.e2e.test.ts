// Task 3 — inbound messages recording e2e.
// Boots the full daemon, sends one text inbound, then verifies the
// messages table captured it (direction='in', correct text).
// Task 4 — outbound recording: verifies direction='out' row appears
// after the bot's reply is delivered.
import { describe, it, expect } from 'vitest'
import { startTestDaemon } from './harness'
import { openWechatDb } from '../../lib/db'
import { makeMessagesStore } from '../../lib/messages-store'

describe('e2e: mw-messages records inbound into messages table', () => {
  it('sends "你好" and finds 1 row direction=in in messages', async () => {
    const daemon = await startTestDaemon({
      dangerously: true,
      claudeScript: {
        async onDispatch(_text) {
          return { toolCalls: [], finalText: '好的' }
        },
      },
    })
    const db = openWechatDb(daemon.stateDir)
    try {
      daemon.sendText('chat1', '你好')
      // Wait for the reply to confirm the full pipeline ran (including mw-messages)
      await daemon.waitForReplyTo('chat1', 8000)

      const store = makeMessagesStore(db)
      const rows = await store.listRange('chat1', { limit: 20 })
      const inbound = rows.filter(r => r.direction === 'in')
      expect(inbound.length).toBe(1)
      expect(inbound[0]?.text).toBe('你好')
      expect(inbound[0]?.kind).toBe('text')
      expect(inbound[0]?.source).toBe('live')
    } finally {
      db.close()
      await daemon.stop()
    }
  })
})

describe('e2e: ilink-glue records outbound into messages table', () => {
  it('sends "你好" and finds a direction=out row with the reply text', async () => {
    const replyText = '这是一个测试回复'
    const daemon = await startTestDaemon({
      dangerously: true,
      claudeScript: {
        async onDispatch(_text) {
          return { toolCalls: [], finalText: replyText }
        },
      },
    })
    const db = openWechatDb(daemon.stateDir)
    try {
      daemon.sendText('chat1', '你好')
      await daemon.waitForReplyTo('chat1', 8000)

      const store = makeMessagesStore(db)
      // 假 ilink 收到回复时,daemon 记 direction=out 那一行可能还差一拍(CI 11-30 在这里读到 0 行):等行落库再读
      await expect.poll(async () => (await store.listRange('chat1', { limit: 20 })).filter(r => r.direction === 'out').length, { timeout: 5000 }).toBeGreaterThanOrEqual(1)
      const rows = await store.listRange('chat1', { limit: 20 })
      const outbound = rows.filter(r => r.direction === 'out')
      expect(outbound.length).toBeGreaterThanOrEqual(1)
      expect(outbound[0]?.text).toBe(replyText)
      expect(outbound[0]?.kind).toBe('text')
      expect(outbound[0]?.source).toBe('live')
      // 回复来源贯通(这句该谁答 PR 1):交付层把实际执行轮的来源带到 ilink 出站落库。
      expect(outbound[0]).toMatchObject({ speaker: 'cc', provider: 'claude' })
    } finally {
      db.close()
      await daemon.stop()
    }
  })
})
