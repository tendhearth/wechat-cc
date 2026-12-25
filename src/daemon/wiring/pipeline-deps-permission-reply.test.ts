import { describe, it, expect, vi, beforeEach } from 'vitest'
import { inboundTurn } from './test-inbound-turn'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { useTempStateDir } from '../../test-support/state-dir'

// The `dispatch.coordinator.dispatch` seam in pipeline-deps.ts intercepts an
// owner control command before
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

// 「同意 <码>」是权限卡的放行词(pending-permissions 的 ALLOW_WORDS,码是两位数)。有同码、还在等的卡 ⇒ 权限那边批;
// 没有 ⇒ 普通对话。(以前没卡时会落到介绍的「同意 <引用>」;笔友和介绍 2026-12-25 删了。)
describe('「同意 <码>」:有那张待批卡 ⇒ 批权限;没有 ⇒ 普通对话', () => {
  let stateDir: string
  beforeEach(() => { stateDir = mkdtempSync(join(tmpdir(), 'pipeline-deps-perm-intro-')); writeAccess(['op_chat']) })

  function setup(o: { social: boolean; pendingCode: string | null }) {
    const db = openTestDb()
    const coordinatorDispatch = vi.fn(async (_msg: InboundMsg) => {})
    const sendAssistantText = vi.fn(async (_chatId: string, _text: string) => {})
    const social = o.social ? { startVisit: vi.fn(), activeVisit: () => null } as unknown as Bootstrap['social'] : undefined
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
    // 权限这一头:跟 ilink-glue 的 probePermissionReply 同一条判定 —— 带码时只认「这个码对得上一张还在等的、这个对话的卡」
    const approved: string[] = []
    const claims = (text: string, chatId?: string) => {
      const m = /^\s*(?:同意|y|允许)\s+(\d{2})\s*$/.exec(text)
      return !!m && m[1] === o.pendingCode && chatId === 'op_chat'
    }
    const ilink = {
      probePermissionReply: (text: string, chatId?: string) => claims(text, chatId),
      handlePermissionReply: (text: string, chatId?: string) => { if (!claims(text, chatId)) return false; approved.push(text); return true },
    } as unknown as PipelineWechat
    const chatPrefs: ChatPrefsStore = { get: () => ({}), set: () => ({}), list: () => [] }
    const careLedger: CareLedger = { get: () => ({ noReplyCount: 0 }), claim: vi.fn(), claimHunt: vi.fn(), claimVisit: vi.fn(), claimMemory: vi.fn(), resetNoReply: vi.fn(), unclaim: vi.fn() }
    const { pipelineDeps } = buildPipelineDeps(
      { stateDir, db, ilink, boot, log: () => {}, chatPrefs, careLedger, replySinks: makeReplySinks() },
      { polling: () => null, pipeline: () => null, ingestNudge: () => null },
    )
    return { pipelineDeps, coordinatorDispatch, sendAssistantText, approved }
  }
  const msg = (text: string): InboundMsg => ({ chatId: 'op_chat', userId: 'op_chat', text, msgType: 'text', createTimeMs: Date.now(), accountId: 'acct1' })
  const said = (s: ReturnType<typeof setup>) => s.sendAssistantText.mock.calls.map(c => c[1])

  it('社交开着、有一张码 07 的待批卡 ⇒ 批的是权限', async () => {
    const s = setup({ social: true, pendingCode: '07' })
    await inboundTurn(s.pipelineDeps, msg('同意 07'))
    expect(s.approved).toEqual(['同意 07'])
    expect(s.coordinatorDispatch).not.toHaveBeenCalled()
  })
  it('社交开着、没有这张卡 ⇒ 普通对话', async () => {
    const s = setup({ social: true, pendingCode: null })
    await inboundTurn(s.pipelineDeps, msg('同意 07'))
    expect(s.approved).toEqual([])
    expect(s.coordinatorDispatch).toHaveBeenCalledTimes(1)
  })
  it('社交关着、有这张卡 ⇒ 批权限;不说「社交关着」', async () => {
    const s = setup({ social: false, pendingCode: '07' })
    await inboundTurn(s.pipelineDeps, msg('同意 07'))
    expect(s.approved).toEqual(['同意 07'])
    expect(said(s).join('\n')).not.toMatch(/社交/)
  })
  it('社交关着、没有这张卡 ⇒ 普通对话;也不说「社交关着」(这句只可能是在批权限)', async () => {
    const s = setup({ social: false, pendingCode: null })
    await inboundTurn(s.pipelineDeps, msg('同意 07'))
    expect(s.coordinatorDispatch).toHaveBeenCalledTimes(1)
    expect(said(s).join('\n')).not.toMatch(/社交/)
  })
})
