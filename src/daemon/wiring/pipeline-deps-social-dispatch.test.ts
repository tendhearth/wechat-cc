import { describe, it, expect, vi, beforeEach } from 'vitest'
import { inboundTurn } from './test-inbound-turn'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { useTempStateDir } from '../../test-support/state-dir'

// The `dispatch.coordinator.dispatch` seam in pipeline-deps.ts intercepts an
// owner control command ("串门 [<邻居>]") before
// it reaches a normal agent turn. `isAdmin` (src/lib/access.ts) reads
// access.json.
// access.json lives in the state dir, which is NOT one of buildPipelineDeps's
// injectable opts; access.ts resolves it per call from WECHAT_STATE_DIR, so
// useTempStateDir points that at a temp dir (no vi.mock of lib/config —
// see src/test-support/state-dir.ts).
const ACCESS_STATE_DIR = useTempStateDir('pipeline-deps-social-access-test-')
const { buildPipelineDeps } = await import('./pipeline-deps')
const { openTestDb } = await import('../../lib/db')
const { makeReplySinks } = await import('../reply-sinks')

import type { Bootstrap } from '../bootstrap/index'
import type { PipelineWechat } from './pipeline-deps-opts'
import type { ChatPrefsStore } from '../chat-prefs'
import type { CareLedger } from '../../features/companion/care-ledger'
import type { InboundMsg } from '../../domain/prompt-format'
import type { Mode } from '../../domain/conversation'

// Connection-health (Task 9) — buildPipelineDeps dereferences boot.health.health
// unconditionally (llmHealth mw dep), so every `boot` fixture needs a minimal
// stand-in even though these tests never exercise the health machine itself.
const fakeHealth = {
  health: { shouldSuspend: () => false, get: () => ({ consecutiveFailures: 0 }) },
} as unknown as Bootstrap['health']

const ACCESS_FILE = join(ACCESS_STATE_DIR, 'access.json')
function writeAccess(admins: string[]): void {
  writeFileSync(ACCESS_FILE, JSON.stringify({ dmPolicy: 'allowlist', allowFrom: [], admins }, null, 2))
}

// Shared cleanup for ACCESS_STATE_DIR — a single top-level afterAll (not
// nested in either describe below) so it fires once, after every test in
// this file has run, regardless of which describe block runs last.
// This file's job is the WIRING: that pipeline-deps hands the router
// `boot.social`, and that the router's outcomes reach the owner. (The
// per-outcome copy is unit-tested in command-router.test.ts.)
describe('pipeline-deps social dispatch seam (串门)', () => {
  let stateDir: string
  beforeEach(() => { stateDir = mkdtempSync(join(tmpdir(), 'pipeline-deps-social-test-')); writeAccess(['op_chat']) })

  function wiredSocial() {
    const startVisit = vi.fn(async (_target?: string) => ({ ok: true as const, id: 'v1', channel: 'neighbor:ayou' }))
    return { social: { startVisit, activeVisit: () => null } as Bootstrap['social'], startVisit }
  }

  function setup(social: Bootstrap['social']) {
    const db = openTestDb()
    const coordinatorDispatch = vi.fn(async (_msg: InboundMsg) => {})
    const sendAssistantText = vi.fn(async (_chatId: string, _text: string) => {})
    const boot = {
      sessionManager: { isInFlight: vi.fn(() => false) } as unknown as Bootstrap['sessionManager'],
      sessionStore: {} as Bootstrap['sessionStore'],
      conversationStore: { upsertIdentity: vi.fn() } as unknown as Bootstrap['conversationStore'],
      registry: { get: vi.fn(), list: vi.fn(() => []), getCheapEval: vi.fn(() => null), has: vi.fn(() => false) } as unknown as Bootstrap['registry'],
      coordinator: { dispatch: coordinatorDispatch, getMode: vi.fn((): Mode => ({ kind: 'solo', provider: 'claude' })), cancel: vi.fn(() => false) } as unknown as Bootstrap['coordinator'],
      resolve: vi.fn(() => null),
      formatInbound: vi.fn() as unknown as Bootstrap['formatInbound'],
      sdkOptionsForProject: vi.fn() as unknown as Bootstrap['sdkOptionsForProject'],
      buildInstructions: vi.fn(() => ''),
      defaultProviderId: 'claude',
      agentProviderKind: 'claude',
      dispatchDelegate: vi.fn() as unknown as Bootstrap['dispatchDelegate'],
      a2aDeps: undefined,
      a2aServer: null,
      agentConfig: { bot_name: null } as unknown as Bootstrap['agentConfig'],
      sendAssistantText,
      social,
      health: fakeHealth,
    } as unknown as Bootstrap

    const ilink = {} as unknown as PipelineWechat
    const chatPrefs: ChatPrefsStore = { get: () => ({}), set: () => ({}), list: () => [] }
    const careLedger: CareLedger = { get: () => ({ noReplyCount: 0 }), claim: vi.fn(), claimHunt: vi.fn(), claimVisit: vi.fn(), claimMemory: vi.fn(), resetNoReply: vi.fn(), unclaim: vi.fn() }
    const replySinks = makeReplySinks()
    const { pipelineDeps } = buildPipelineDeps(
      { stateDir, db, ilink, boot, log: () => {}, chatPrefs, careLedger, replySinks },
      { polling: () => null, pipeline: () => null, ingestNudge: () => null },
    )
    return { pipelineDeps, coordinatorDispatch, sendAssistantText }
  }

  const msg = (text: string, chatId = 'op_chat'): InboundMsg => ({ chatId, userId: chatId, text, msgType: 'text', createTimeMs: Date.now(), accountId: 'acct1' })

  it('admin 串门 阿柚 → boot.social.startVisit(阿柚), not dispatched as a normal turn', async () => {
    const { social, startVisit } = wiredSocial()
    const { pipelineDeps, coordinatorDispatch, sendAssistantText } = setup(social)
    await inboundTurn(pipelineDeps, msg('串门 阿柚'))
    expect(startVisit).toHaveBeenCalledWith('阿柚')
    expect(coordinatorDispatch).not.toHaveBeenCalled()
    expect(sendAssistantText.mock.calls).toEqual([['op_chat', '出门了,聊完回来跟你说。']])
  })

  it('non-admin 串门 falls through to boot.coordinator.dispatch', async () => {
    const { social, startVisit } = wiredSocial()
    const { pipelineDeps, coordinatorDispatch } = setup(social)
    await inboundTurn(pipelineDeps, msg('串门', 'someone_else'))
    expect(startVisit).not.toHaveBeenCalled()
    expect(coordinatorDispatch).toHaveBeenCalledTimes(1)
  })

  // 第三批 3b 第 3 步 3-2 起:社交不在时,一句合法的社交命令不再悄悄落成普通对话,而是明说(这里没开 social_enabled ⇒ 关着)
  it('no boot.social (social off) → a well-formed 串门 is NOT a normal turn; the owner is told social is off', async () => {
    const { pipelineDeps, coordinatorDispatch, sendAssistantText } = setup(undefined)
    await inboundTurn(pipelineDeps, msg('串门'))
    expect(coordinatorDispatch).not.toHaveBeenCalled()
    expect(sendAssistantText.mock.calls.map(c => c[1])).toEqual(['社交现在关着,去设置里打开。'])
  })

  it('a non-command message — including the removed 回信 / 派 / 认识 commands and a delegate line — is a normal turn', async () => {
    const { social, startVisit } = wiredSocial()
    const { pipelineDeps, coordinatorDispatch } = setup(social)
    const texts = ['今天几点见面?', '回信 c1 你好啊', '派 3f9a2b', '认识 ab12', '派 家里 跑 拉日志']
    for (const t of texts) await inboundTurn(pipelineDeps, msg(t))
    expect(coordinatorDispatch).toHaveBeenCalledTimes(texts.length)
    expect(startVisit).not.toHaveBeenCalled()
  })
})
