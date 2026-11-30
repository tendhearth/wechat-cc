import {makeOwnerChatFileReader,ownerChatReadingEvent} from './owner-chat-reading'
import {fileChunkResponse} from '../../features/phone/mobile-chat'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildPipelineDeps, resolveOwnerSessionKey } from './pipeline-deps'
import { openTestDb, type Db } from '../../lib/db'
import type { PipelineWechat } from './pipeline-deps-opts'
import type { Bootstrap } from '../bootstrap/index'
import { makeReplySinks, type ReplySinks } from '../reply-sinks'
import { makeChatMutex } from '../../lib/async-mutex'
import type { ChatPrefsStore } from '../chat-prefs'
import type { CareLedger } from '../../features/companion/care-ledger'
import type { InboundMsg } from '../../domain/prompt-format'
import type { Mode } from '../../domain/conversation'
import { makeWorkbenchStore } from '../../adapters/store/workbench/store'
import { makeWorkbenchService, type WorkbenchService } from '../../features/workbench/service'
import { createProviderRegistry } from '../../app/provider-registry'
import {makeMwCommand} from '../inbound/mw-command'
import type { AppTurn } from '../inbound/build'
import { scopedReply } from '../inbound/reply-scope'
import { makeMessagesStore } from '../../lib/messages-store'
import type { StickerLib } from '../../features/stickers'
import { withPhoneClient } from '../../features/phone/phone-client'

// Task 2 HIGH-severity fix (app-conversation-channel spec §3): companionConverse
// must refuse to start an app turn while a WeChat turn is already in flight on
// the owner's session — otherwise both dispatch concurrently on one
// AgentSession. This file covers (a) the pure key-resolution helper the guard
// is built on, (b) an end-to-end exercise of the companionConverse closure
// itself against a minimally-faked Bootstrap/PipelineWechat, and (c) the
// session-serialization follow-up (Task 2 of that plan): the app turn now
// holds the per-chat lock across the ENTIRE sink open→dispatchInner→close
// lifetime, so a same-chat WeChat/tick turn queued behind it cannot start —
// and therefore cannot have its reply captured by the still-open app sink —
// until the app turn's sink is closed.

// Connection-health (Task 9) — buildPipelineDeps dereferences boot.health.health
// unconditionally (llmHealth mw dep), so every `boot` fixture below needs a
// minimal stand-in even though this file never exercises the health machine.
const fakeHealth = {
  health: { shouldSuspend: () => false, get: () => ({ consecutiveFailures: 0 }) },
} as unknown as Bootstrap['health']

describe('resolveOwnerSessionKey', () => {
  const baseDeps = {
    resolveProject: (chatId: string) => (chatId === 'chat1' ? { alias: 'proj1', path: '/tmp/proj1' } : null),
    defaultProviderId: 'claude',
  }

  it('solo mode → provider from mode.provider', () => {
    const getMode = (): Mode => ({ kind: 'solo', provider: 'codex' })
    expect(resolveOwnerSessionKey('chat1', { ...baseDeps, getMode })).toEqual({ alias: 'proj1', providerId: 'codex' })
  })

  it('primary_tool mode → provider from mode.primary', () => {
    const getMode = (): Mode => ({ kind: 'primary_tool', primary: 'cursor' })
    expect(resolveOwnerSessionKey('chat1', { ...baseDeps, getMode })).toEqual({ alias: 'proj1', providerId: 'cursor' })
  })

  it('parallel/chatroom mode → first participant, falling back to defaultProviderId', () => {
    const getModeWithParticipants = (): Mode => ({ kind: 'parallel', participants: ['codex', 'cursor'] })
    expect(resolveOwnerSessionKey('chat1', { ...baseDeps, getMode: getModeWithParticipants })).toEqual({ alias: 'proj1', providerId: 'codex' })

    const getModeNoParticipants = (): Mode => ({ kind: 'chatroom' })
    expect(resolveOwnerSessionKey('chat1', { ...baseDeps, getMode: getModeNoParticipants })).toEqual({ alias: 'proj1', providerId: 'claude' })
  })

  it('unresolvable project → null (nothing to guard; dispatch would also drop it)', () => {
    const getMode = (): Mode => ({ kind: 'solo', provider: 'claude' })
    expect(resolveOwnerSessionKey('unknown-chat', { ...baseDeps, getMode })).toBeNull()
  })
})

describe('companionConverse in-flight guard (buildPipelineDeps)', () => {
  let stateDir: string
  let db: Db

  beforeEach(() => {
    stateDir = mkdtempSync(join(tmpdir(), 'pipeline-deps-converse-test-'))
    mkdirSync(join(stateDir, 'companion'), { recursive: true })
    writeFileSync(join(stateDir, 'companion', 'config.json'), JSON.stringify({ enabled: true, default_chat_id: 'owner_chat' }))
    db = openTestDb()
  })

  afterEach(() => {
    rmSync(stateDir, { recursive: true, force: true })
  })

  function setup(opts: { inFlight: boolean; mode?: Mode; withMarkInboundActivity?: boolean; workbench?: WorkbenchService; appTurn?: AppTurn; stickers?: StickerLib }) {
    // `dispatch` (the LOCKING entry point) must never be called by
    // companionConverse — calling it from inside runExclusive would
    // self-deadlock (see pipeline-deps.ts). Failing loudly here catches a
    // regression back to the pre-Task-2 `coordinator.dispatch(synthetic)` call.
    const dispatch = vi.fn(async (_msg: InboundMsg) => {
      throw new Error('unexpected: companionConverse must call dispatchInner, not the locking dispatch')
    })
    const dispatchInner = vi.fn(async (_msg: InboundMsg) => {})
    // Pass-through runExclusive for the two guard-focused tests below — the
    // dedicated lock-spans-sink test further down uses a REAL makeChatMutex.
    const runExclusive = vi.fn(<T,>(_chatId: string, fn: () => Promise<T>) => fn())
    // D3: submitTurn owns the lock + dispatch. Mock the queue-policy path (solo
    // mode): runExclusive around the within hook, whose dispatch closure calls
    // dispatchInner (NOT the locking dispatch — see the guard above).
    const submitTurn = vi.fn(<T,>(msg: InboundMsg, o?: { within?: (d: () => Promise<void>) => Promise<T> }) =>
      runExclusive(msg.chatId, () => (o?.within ? o.within(() => dispatchInner(msg)) : dispatchInner(msg))))
    const isInFlight = vi.fn(() => opts.inFlight)
    const replySinksOpen = vi.fn((_chatId: string) => ({ close: () => 'reply text' }))
    const replySinks: ReplySinks = { open: replySinksOpen, capture: vi.fn(() => false) }
    // self-restart (spec 2026-08-03-daemon-self-restart-on-stale-code, Task 3
    // review finding #1) — companionConverse must mark inbound activity since
    // it dispatches straight through the coordinator, bypassing mw-messages
    // (the WeChat inbound pipeline's own activity mark point) entirely.
    const markInboundActivity = vi.fn()

    const ilink = {
      sendMessage: vi.fn(async () => ({ msgId: '1' })),
      sendFile: vi.fn(async () => {}),
      editMessage: vi.fn(async () => {}),
      broadcast: vi.fn(async () => ({ ok: 0, failed: 0 })),
      sharePage: vi.fn(async () => ({ url: '', slug: '' })),
      resurfacePage: vi.fn(async () => null),
      setUserName: vi.fn(async () => {}),
      resolveUserName: vi.fn(() => undefined),
      resolveAccountId: vi.fn(() => 'acct1'),
      voice: {} as PipelineWechat['voice'],
      companion: {} as unknown,
      askUser: vi.fn(async () => 'timeout' as const),
      lastActiveChatId: vi.fn(() => null),
      markChatActive: vi.fn(),
      captureContextToken: vi.fn(),
      sendTyping: vi.fn(async () => {}),
      getUpdatesForLoop: vi.fn(async () => ({})),
      handlePermissionReply: vi.fn(() => false),
      sessionState: {} as PipelineWechat['sessionState'],
      flush: vi.fn(async () => {}),
    } as unknown as PipelineWechat

    const boot = {
      sessionManager: { isInFlight } as unknown as Bootstrap['sessionManager'],
      sessionStore: {} as Bootstrap['sessionStore'],
      conversationStore: { upsertIdentity: vi.fn() } as unknown as Bootstrap['conversationStore'],
      registry: { get: vi.fn(), list: vi.fn(() => []), getCheapEval: vi.fn(() => null), has: vi.fn(() => false) } as unknown as Bootstrap['registry'],
      coordinator: {
        dispatch,
        dispatchInner,
        runExclusive,
        submitTurn,
        getMode: vi.fn((): Mode => opts.mode ?? { kind: 'solo', provider: 'claude' }),
        cancel: vi.fn(() => false),
      } as unknown as Bootstrap['coordinator'],
      resolve: vi.fn((chatId: string) => (chatId === 'owner_chat' ? { alias: 'proj1', path: '/tmp/proj1' } : null)),
      formatInbound: vi.fn() as unknown as Bootstrap['formatInbound'],
      sdkOptionsForProject: vi.fn() as unknown as Bootstrap['sdkOptionsForProject'],
      buildInstructions: vi.fn(() => ''),
      defaultProviderId: 'claude',
      agentProviderKind: 'claude',
      dispatchDelegate: vi.fn() as unknown as Bootstrap['dispatchDelegate'],
      a2aDeps: undefined,
      a2aServer: null,
      agentConfig: { bot_name: null } as unknown as Bootstrap['agentConfig'],
      health: fakeHealth,
      ...(opts.withMarkInboundActivity === false ? {} : { markInboundActivity }),
    } as unknown as Bootstrap

    const chatPrefs: ChatPrefsStore = { get: () => ({}), set: () => ({}), list: () => [] }
    const careLedger: CareLedger = { get: () => ({ noReplyCount: 0 }), claim: vi.fn(), claimHunt: vi.fn(), claimVisit: vi.fn(), claimMemory: vi.fn(), resetNoReply: vi.fn(), unclaim: vi.fn() }

    const { companionConverse, pipelineDeps } = buildPipelineDeps(
      {
        stateDir,
        db,
        ilink,
        boot,
        log: () => {},
        chatPrefs,
        careLedger,
        replySinks,
        workbench: opts.workbench,
        ...(opts.stickers ? { stickers: opts.stickers } : {}),
      },
      {
        polling: () => null,
        pipeline: () => null,
        ingestNudge: () => null,
        ...(opts.appTurn ? { appTurn: () => opts.appTurn! } : {}),
      },
    )

    return { companionConverse, pipelineDeps, ilink, dispatch, dispatchInner, runExclusive, isInFlight, replySinksOpen, markInboundActivity, careLedger }
  }

  // 2026-10-18:CC 主动找你可以落到 App,主人在 App(或桌面)里回话也算「回了」—— 清掉伙伴的无回复计数,
  // 不然学到的暂停(连着 2 条没回 ⇒ 安静)会把在 App 里聊着的主人当成不理人。
  it('主人在 App 里说话 ⇒ 清掉主人 chat 的无回复计数(与微信入站同一个记账)', async () => {
    const { companionConverse, careLedger } = setup({ inFlight: false })
    await companionConverse('还在面试呢', 'phone')
    expect(careLedger.resetNoReply).toHaveBeenCalledWith('owner_chat')
  })

  // 回复交付(spec 2026-10-03 §4.10「app 接收器」):daemon 模式的 provider 把整个 TurnReply 交给接收器;
  // 附件与旁白随回复一起交还给桌面 / 手机(不再漏到微信)。旧路径没有 extras ⇒ 返回值形状不变。
  it('app 轮把接收器里的附件与旁白一起交还;没有就不带这两个字段', async () => {
    const { companionConverse, replySinksOpen } = setup({ inFlight: false })
    replySinksOpen.mockImplementationOnce(() => ({ close: () => '晚安', extras: () => ({ attachments: [{ kind: 'voice' as const, text: '晚安' }], narration: ['看了下日程'] }) }) as never)
    expect(await companionConverse('睡了')).toEqual({ reply: '晚安', attachments: [{ kind: 'voice', text: '晚安' }], narration: ['看了下日程'] })
    expect(await companionConverse('在吗')).toEqual({ reply: 'reply text' })
  })

  // 2026-10-04:app 的形状 + 落库。表情标签解析一次(库里那张),桌面回包内联成 data URI;文件给名字 + 路径;
  // 回复那一行带 extras(手机从消息库拉);只有附件没有文字也写这一行。
  it('投成 app 形状:本地表情解析成文件并内联图片、联网表情只有 label、文件给名字;回复行落库带 extras', async () => {
    mkdirSync(join(stateDir, 'stickers'), { recursive: true })
    writeFileSync(join(stateDir, 'stickers', 'happy1.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]))
    const stickers = { resolve: vi.fn(() => join(stateDir, 'stickers', 'happy1.png')), list: () => [{ file: 'happy1.png', tags: ['开心'] }], allTags: () => ['开心'], save: vi.fn() } as unknown as StickerLib
    const { companionConverse, replySinksOpen } = setup({ inFlight: false, stickers })
    replySinksOpen.mockImplementationOnce(() => ({
      close: () => '好了',
      extras: () => ({
        attachments: [
          { kind: 'sticker' as const, ref: { tag: '开心' } },
          { kind: 'sticker' as const, ref: { mood: '加油', query: 'cheer' } },
          { kind: 'file' as const, path: '/tmp/x/report.pdf' },
          { kind: 'voice' as const, text: '晚安' },
        ],
        narration: ['  ', '我先看看日程。'],
      }),
    }) as never)
    const r = await companionConverse('帮我看看', 'phone')
    expect(r).toEqual({
      reply: '好了',
      attachments: [
        { kind: 'sticker', label: '开心', file: 'happy1.png', image: `data:image/png;base64,${Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64')}` },
        { kind: 'sticker', label: '加油' },
        { kind: 'file', name: 'report.pdf', path: '/tmp/x/report.pdf' },
        { kind: 'voice', text: '晚安' },
      ],
      narration: ['我先看看日程。'],
    })
    await vi.waitFor(async () => {
      const rows = await makeMessagesStore(db).listRange('owner_chat', { limit: 10 })
      const out = rows.find(m => m.direction === 'out')
      expect(out?.text).toBe('好了')
      // 落库的不带 data URI(只在回包里)。
      expect(JSON.parse(out!.extras!)).toEqual({
        attachments: [
          { kind: 'sticker', label: '开心', file: 'happy1.png' },
          { kind: 'sticker', label: '加油' },
          { kind: 'file', name: 'report.pdf', path: '/tmp/x/report.pdf' },
          { kind: 'voice', text: '晚安' },
        ],
        narration: ['我先看看日程。'],
      })
    })
  })

  it('只有附件、没有文字的一轮也写回复行(text 为空,extras 挂在上面)', async () => {
    const { companionConverse, replySinksOpen } = setup({ inFlight: false })
    replySinksOpen.mockImplementationOnce(() => ({ close: () => '', extras: () => ({ attachments: [{ kind: 'voice' as const, text: '嗯' }], narration: [] }) }) as never)
    expect(await companionConverse('在吗', 'desktop')).toEqual({ reply: '', attachments: [{ kind: 'voice', text: '嗯' }] })
    await vi.waitFor(async () => {
      const out = (await makeMessagesStore(db).listRange('owner_chat', { limit: 10 })).find(m => m.direction === 'out')
      expect(out).toMatchObject({ text: '', source: 'desktop' })
      expect(JSON.parse(out!.extras!).attachments).toEqual([{ kind: 'voice', text: '嗯' }])
    })
  })

  it('answers an explicit owner task query from the workbench without entering the companion session', async () => {
    const store=makeWorkbenchStore(db)
    const task=store.create({title:'合成周报',path:stateDir,providerId:'codex',ownerChatId:'owner_chat'})
    store.update(task.id,'completed'); store.addEvent(task.id,'text','合计为 500')
    const workbench=makeWorkbenchService({store,registry:createProviderRegistry(),stateDir,ownerChatId:()=> 'owner_chat'})
    const {pipelineDeps,dispatch,dispatchInner,ilink}=setup({inFlight:false,workbench})
    const msg={chatId:'owner_chat',text:`任务 ${task.id}`,userId:'owner_chat',accountId:'account',createTimeMs:1,msgType:'text'}
    await makeMwCommand(pipelineDeps.commands!)({msg,receivedAtMs:1,requestId:'request'},()=>pipelineDeps.dispatch.coordinator.dispatch(msg))
    expect(ilink.sendMessage).toHaveBeenCalledWith('owner_chat',expect.stringContaining('合计为 500'),{source:'workbench'})
    // 步 4:「任务 …」是命令表第一条(只有接了工作台才有)
    expect(pipelineDeps.commands!.registry.ids[0]).toBe('task-command')
    expect(setup({inFlight:false}).pipelineDeps.commands!.registry.ids).not.toContain('task-command')
    expect(dispatch).not.toHaveBeenCalled()
    expect(dispatchInner).not.toHaveBeenCalled()
    await workbench.shutdown()
  })

  it('第四步(d):App 说的话先过消费表 —— 消费者吃了就把截住的回话交还 App,不进会话、不开 sink', async () => {
    const seen: string[] = []
    const origins: unknown[] = []
    const appTurn: AppTurn = async (ctx) => { seen.push(ctx.msg.text); origins.push(ctx.origin); if (ctx.msg.text === '/帮助') { scopedReply()!.push('这里是帮助'); scopedReply()!.push('第二段'); ctx.consumedBy = 'mode'; return { consumed: true } } return { consumed: false } }
    const { companionConverse, dispatchInner, replySinksOpen, ilink } = setup({ inFlight: false, appTurn })
    await expect(companionConverse('/帮助', 'phone')).resolves.toEqual({ reply: '这里是帮助\n第二段', speaker: 'notice' })
    expect(dispatchInner).not.toHaveBeenCalled(); expect(replySinksOpen).not.toHaveBeenCalled(); expect(ilink.sendMessage).not.toHaveBeenCalled()
    // 没人吃 ⇒ 照常进会话
    await expect(companionConverse('how are you')).resolves.toEqual({ reply: 'reply text' })
    expect(dispatchInner).toHaveBeenCalledTimes(1); expect(seen).toEqual(['/帮助', 'how are you'])
    // App 一轮带出生地(这一轮里「任务」命令建的事不是微信来的):桌面 = desktop;手机在面板请求之外 ⇒ 分不清 = null
    expect(origins).toEqual([null, 'desktop'])
    await withPhoneClient('app', () => companionConverse('/帮助', 'phone'))
    expect(origins.at(-1)).toBe('app')
  })

  it('refuses the app turn (reply_sink_busy) when the owner session is already in flight (e.g. a WeChat turn), WITHOUT dispatching, locking, or opening a reply sink', async () => {
    const { companionConverse, dispatch, dispatchInner, runExclusive, isInFlight, replySinksOpen } = setup({ inFlight: true })

    await expect(companionConverse('how are you')).rejects.toThrow('reply_sink_busy')

    expect(isInFlight).toHaveBeenCalledWith({ alias: 'proj1', providerId: 'claude', chatId: 'owner_chat' })
    expect(dispatch).not.toHaveBeenCalled()
    expect(dispatchInner).not.toHaveBeenCalled()
    expect(runExclusive).not.toHaveBeenCalled()
    expect(replySinksOpen).not.toHaveBeenCalled()
  })

  it('proceeds to runExclusive → open the reply sink → dispatchInner when the owner session is NOT in flight', async () => {
    const { companionConverse, dispatch, dispatchInner, runExclusive, replySinksOpen } = setup({ inFlight: false })

    const result = await companionConverse('how are you')

    expect(result).toEqual({ reply: 'reply text' })
    expect(runExclusive).toHaveBeenCalledTimes(1)
    expect(runExclusive.mock.calls[0]![0]).toBe('owner_chat')
    expect(dispatchInner).toHaveBeenCalledTimes(1)
    expect(replySinksOpen).toHaveBeenCalledWith('owner_chat')
    // The locking `dispatch` is never used by companionConverse — only
    // runExclusive + dispatchInner (self-deadlock avoidance).
    expect(dispatch).not.toHaveBeenCalled()
  })

  it('rejects the app turn when the owner chat is in chatroom mode (D3 review follow-up) — no dispatch, no sink', async () => {
    const { companionConverse, dispatchInner, runExclusive, replySinksOpen } =
      setup({ inFlight: false, mode: { kind: 'chatroom', participants: ['claude', 'codex'] } })
    await expect(companionConverse('hi')).rejects.toThrow('owner_chat_in_chatroom_mode')
    expect(dispatchInner).not.toHaveBeenCalled()
    expect(runExclusive).not.toHaveBeenCalled()
    expect(replySinksOpen).not.toHaveBeenCalled()
  })

  // self-restart (spec 2026-08-03-daemon-self-restart-on-stale-code, Task 3
  // review finding #1, Critical) — companionConverse dispatches straight
  // through the coordinator and never passes through mw-messages (see this
  // file's own doc comment + wire.ts), so it's the ONE place that must call
  // boot.markInboundActivity itself. Without this, quietFor() would read
  // Infinity forever for an owner who only ever uses the desktop app — the
  // idle-tick self-restart check would then be free to fire mid-conversation
  // (owner reading a reply, about to type the next message) with zero UI.
  it('marks inbound activity on an app turn', async () => {
    const { companionConverse, markInboundActivity } = setup({ inFlight: false })
    await companionConverse('how are you')
    expect(markInboundActivity).toHaveBeenCalledTimes(1)
  })

  // The mark must sit BEFORE every early return, not just on the happy path:
  // a rejected turn is still the owner typing at the app. If it drifted below
  // this reject, a burst of 409s during a busy WeChat turn would leave
  // quietFor() reading Infinity and free the idle check to restart mid-use.
  // 2026-10-05:此刻里拖进 / 粘进来的截图 —— 落到 inbox(0600),当图片附件交给 CC;只有图也行;历史里记「[图片 ×N]」。
  it('desktop images land in the inbox and reach CC as image attachments', async () => {
    const { companionConverse, dispatchInner } = setup({ inFlight: false })
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3])
    await companionConverse('', 'desktop', [{ mime: 'image/png', bytes: png }, { mime: 'image/jpeg', bytes: new Uint8Array([0xff, 0xd8, 0xff]) }])
    const msg = dispatchInner.mock.calls.at(-1)![0] as InboundMsg
    expect(msg.msgType).toBe('image')
    expect(msg.attachments?.map(a => a.kind)).toEqual(['image', 'image'])
    const [first, second] = msg.attachments!
    expect(first!.path.startsWith(join(stateDir, 'inbox'))).toBe(true)
    expect(first!.path.endsWith('.png')).toBe(true)
    expect(second!.path.endsWith('.jpg')).toBe(true)
    expect(new Uint8Array(readFileSync(first!.path))).toEqual(png)
    if (process.platform !== 'win32') expect(statSync(first!.path).mode & 0o777).toBe(0o600)
    await vi.waitFor(async () => {
      const rows = await makeMessagesStore(db).listRange('owner_chat', { limit: 10 })
      expect(rows.find(m => m.direction === 'in')?.text).toBe('[图片 ×2]')
      const saved=rows.find(m=>m.direction==='in')!
      expect(ownerChatReadingEvent(saved,join(stateDir,'inbox')).replyExtras?.attachments).toHaveLength(2)
      const reader=makeOwnerChatFileReader({stateDir,ownerChatId:()=> 'owner_chat',inboxDir:join(stateDir,'inbox'),readChunk:fileChunkResponse,message:(chat,id)=>makeMessagesStore(db).get(chat,id)})
      const restored=await reader({id:saved.id,i:0,offset:0})
      expect(restored.status).toBe(200);expect(Buffer.from(restored.body.contentBase64 as string,'base64')).toEqual(Buffer.from(png))
    })
  })

  it('documents become file attachments named after the original, and history says [文件 ×N] (2026-10-06)', async () => {
    const { companionConverse, dispatchInner } = setup({ inFlight: false })
    await companionConverse('', 'desktop', [{ mime: 'application/pdf', bytes: new Uint8Array([37, 80, 68, 70]), name: '季度 报告/../x.pdf' }, { mime: 'image/png', bytes: new Uint8Array([1]) }])
    const msg = dispatchInner.mock.calls.at(-1)![0] as InboundMsg
    expect(msg.msgType).toBe('file')
    expect(msg.attachments?.map(a => a.kind)).toEqual(['file', 'image'])
    expect(msg.attachments![0]!.path.endsWith('.pdf')).toBe(true)
    expect(msg.attachments![0]!.path.startsWith(join(stateDir, 'inbox'))).toBe(true)
    expect(msg.attachments![0]!.path).not.toContain('..')
    await vi.waitFor(async () => {
      const rows = await makeMessagesStore(db).listRange('owner_chat', { limit: 10 })
      expect(rows.find(m => m.direction === 'in')?.text).toBe('[图片 ×1]\n[文件 ×1]')
    })
  })

  it('text with an image keeps msgType text and records both in history', async () => {
    const { companionConverse, dispatchInner } = setup({ inFlight: false })
    await companionConverse('看这个报错', 'desktop', [{ mime: 'image/png', bytes: new Uint8Array([1]) }])
    const msg = dispatchInner.mock.calls.at(-1)![0] as InboundMsg
    expect(msg.msgType).toBe('text')
    expect(msg.text).toBe('看这个报错')
    expect(msg.attachments).toHaveLength(1)
    await vi.waitFor(async () => {
      const rows = await makeMessagesStore(db).listRange('owner_chat', { limit: 10 })
      expect(rows.find(m => m.direction === 'in')?.text).toBe('看这个报错\n[图片 ×1]')
    })
  })

  it('marks inbound activity even when the turn is rejected as busy', async () => {
    const { companionConverse, markInboundActivity } = setup({ inFlight: true })
    await expect(companionConverse('how are you')).rejects.toThrow()
    expect(markInboundActivity).toHaveBeenCalledTimes(1)
  })

  it('marking inbound activity never blocks or throws when boot.markInboundActivity is absent (self-restart not wired)', async () => {
    const { companionConverse } = setup({ inFlight: false, withMarkInboundActivity: false })
    const result = await companionConverse('how are you')
    expect(result).toEqual({ reply: 'reply text' })
  })
})

// Session-serialization design, Task 2: the app turn now holds the per-chat
// mutex across the sink's ENTIRE open→dispatchInner→close lifetime. This
// suite wires a REAL makeChatMutex + REAL makeReplySinks (not mocks) so the
// serialization guarantee is exercised end to end, not merely asserted by
// call-order stubs: a same-chat WeChat turn fired mid-app-turn goes through
// the LOCKING `coordinator.dispatch` (exactly like a real inbound would) and
// must queue behind the app turn's runExclusive call.
describe('companionConverse lock spans the sink lifetime (real mutex + real replySinks)', () => {
  let stateDir: string
  let db: Db

  beforeEach(() => {
    stateDir = mkdtempSync(join(tmpdir(), 'pipeline-deps-converse-lock-test-'))
    mkdirSync(join(stateDir, 'companion'), { recursive: true })
    writeFileSync(join(stateDir, 'companion', 'config.json'), JSON.stringify({ enabled: true, default_chat_id: 'owner_chat' }))
    db = openTestDb()
  })

  afterEach(() => {
    rmSync(stateDir, { recursive: true, force: true })
  })

  it('a same-chat dispatch fired mid-app-turn does not start until the app sink is closed, and does not contaminate the app reply', async () => {
    const mutex = makeChatMutex()
    const replySinks = makeReplySinks()
    const order: string[] = []
    const ilinkSendMessage = vi.fn(async (_chatId: string, _text: string) => ({ msgId: '1' }))

    // eslint-disable-next-line prefer-const -- `coordinator` is referenced by
    // dispatchInnerImpl's closure but only ever CALLED after assignment below.
    let coordinator: Bootstrap['coordinator']
    // Captured so the test can await the fired-off WeChat turn to
    // completion (it's intentionally NOT awaited inside dispatchInnerImpl —
    // a real WeChat poll-loop inbound wouldn't block on it either).
    let wechatDispatchPromise: Promise<void> | undefined

    const dispatchInnerImpl = vi.fn(async (msg: InboundMsg) => {
      if (msg.text === 'how are you') {
        // This is the APP turn, running inside companionConverse's
        // runExclusive critical section. Simulate its agent calling the
        // `reply` tool (captured by the still-open app sink), THEN fire a
        // WeChat inbound racing on the SAME chat — via the LOCKING
        // `dispatch`, exactly like a real WeChat poll-loop turn would.
        order.push('app-turn-started')
        replySinks.capture(msg.chatId, 'app reply text')
        wechatDispatchPromise = coordinator.dispatch({ ...msg, text: 'wechat inbound', userId: 'someone_else' })
        order.push('app-turn-finishing')
        return
      }
      // This is the WeChat turn. If it starts before the app sink closes,
      // replySinks.capture would (wrongly) steal its reply into the app's
      // sink; the lock-spans-sink fix makes that impossible — it can only
      // ever observe the sink as already closed here.
      order.push('wechat-turn-started')
      if (!replySinks.capture(msg.chatId, 'wechat reply text')) {
        await ilinkSendMessage(msg.chatId, 'wechat reply text')
      }
      order.push('wechat-turn-finished')
    })

    coordinator = {
      dispatch: (msg: InboundMsg) => mutex.runExclusive(msg.chatId, () => dispatchInnerImpl(msg)),
      dispatchInner: dispatchInnerImpl,
      runExclusive: mutex.runExclusive.bind(mutex),
      // D3: submitTurn owns lock + dispatch (real mutex here) — the app turn's
      // within hook (sink open→dispatch→close) runs inside runExclusive, so the
      // mid-turn WeChat dispatch queues behind it exactly as before.
      submitTurn: (<T,>(msg: InboundMsg, o?: { within?: (d: () => Promise<void>) => Promise<T> }) =>
        mutex.runExclusive(msg.chatId, () => (o?.within ? o.within(() => dispatchInnerImpl(msg)) : dispatchInnerImpl(msg)) as Promise<T>)),
      getMode: vi.fn((): Mode => ({ kind: 'solo', provider: 'claude' })),
      cancel: vi.fn(() => false),
    } as unknown as Bootstrap['coordinator']

    const ilink = {
      sendMessage: ilinkSendMessage,
      sendFile: vi.fn(async () => {}),
      editMessage: vi.fn(async () => {}),
      broadcast: vi.fn(async () => ({ ok: 0, failed: 0 })),
      sharePage: vi.fn(async () => ({ url: '', slug: '' })),
      resurfacePage: vi.fn(async () => null),
      setUserName: vi.fn(async () => {}),
      resolveUserName: vi.fn(() => undefined),
      resolveAccountId: vi.fn(() => 'acct1'),
      voice: {} as PipelineWechat['voice'],
      companion: {} as unknown,
      askUser: vi.fn(async () => 'timeout' as const),
      lastActiveChatId: vi.fn(() => null),
      markChatActive: vi.fn(),
      captureContextToken: vi.fn(),
      sendTyping: vi.fn(async () => {}),
      getUpdatesForLoop: vi.fn(async () => ({})),
      handlePermissionReply: vi.fn(() => false),
      sessionState: {} as PipelineWechat['sessionState'],
      flush: vi.fn(async () => {}),
    } as unknown as PipelineWechat

    const boot = {
      sessionManager: { isInFlight: () => false } as unknown as Bootstrap['sessionManager'],
      sessionStore: {} as Bootstrap['sessionStore'],
      conversationStore: { upsertIdentity: vi.fn() } as unknown as Bootstrap['conversationStore'],
      registry: { get: vi.fn(), list: vi.fn(() => []), getCheapEval: vi.fn(() => null), has: vi.fn(() => false) } as unknown as Bootstrap['registry'],
      coordinator,
      resolve: vi.fn((chatId: string) => (chatId === 'owner_chat' ? { alias: 'proj1', path: '/tmp/proj1' } : null)),
      formatInbound: vi.fn() as unknown as Bootstrap['formatInbound'],
      sdkOptionsForProject: vi.fn() as unknown as Bootstrap['sdkOptionsForProject'],
      buildInstructions: vi.fn(() => ''),
      defaultProviderId: 'claude',
      agentProviderKind: 'claude',
      dispatchDelegate: vi.fn() as unknown as Bootstrap['dispatchDelegate'],
      a2aDeps: undefined,
      a2aServer: null,
      agentConfig: { bot_name: null } as unknown as Bootstrap['agentConfig'],
      health: fakeHealth,
    } as unknown as Bootstrap

    const chatPrefs: ChatPrefsStore = { get: () => ({}), set: () => ({}), list: () => [] }
    const careLedger: CareLedger = { get: () => ({ noReplyCount: 0 }), claim: vi.fn(), claimHunt: vi.fn(), claimVisit: vi.fn(), claimMemory: vi.fn(), resetNoReply: vi.fn(), unclaim: vi.fn() }

    const { companionConverse } = buildPipelineDeps(
      { stateDir, db, ilink, boot, log: () => {}, chatPrefs, careLedger, replySinks },
      { polling: () => null, pipeline: () => null, ingestNudge: () => null },
    )

    const result = await companionConverse('how are you')
    // Wait for the fired-off WeChat turn to finish too — it's intentionally
    // not awaited by the app turn (a real inbound wouldn't be either), but
    // the test needs it settled before asserting `order`/`ilinkSendMessage`.
    await wechatDispatchPromise

    // The app reply is exactly the app turn's own captured text — never the
    // WeChat turn's, because the WeChat turn cannot even start until the app
    // sink has already been closed.
    expect(result).toEqual({ reply: 'app reply text' })
    // Strict ordering: the WeChat turn's dispatchInner body runs strictly
    // AFTER the app turn's dispatchInner body has fully finished (which is
    // what lets companionConverse close the sink) — proving runExclusive's
    // lock spans the sink, not just the isInFlight pre-check.
    expect(order).toEqual(['app-turn-started', 'app-turn-finishing', 'wechat-turn-started', 'wechat-turn-finished'])
    // By the time the WeChat turn ran, the app sink was already closed, so
    // its reply correctly fell through to the real WeChat send path.
    expect(ilinkSendMessage).toHaveBeenCalledWith('owner_chat', 'wechat reply text')
  })
})
