/**
 * 设置面板(手机页 / 随身 CC 的那一层,重构第二批步 6c,从 pipeline-deps.ts 搬出来):把 daemon 里各处的读写面
 * (工作台、「一件事」、记忆、信、定时、对话、模型、知识库、表情、伙伴的一天 ……)收成 makeSettingsPanel 要的那一份。
 * 只是装配,不建环 —— 推送 / 主人对话 / 手机对话由手机那一簇(wirePhone)建好交进来。
 */
import { join } from 'node:path'
import type { Db } from '../../lib/db'
import { loadAccess } from '../../lib/access'
import { isPhoneRemoteEnabled, loadAgentConfig, modelForProvider } from '../../lib/agent-config'
import { isKnownProviderId } from '../../lib/provider-ids'
import type { Bootstrap } from '../bootstrap'
import type { WechatContacts, WechatVoice } from '../../ports/wechat'
import type { ChatPrefsStore } from '../chat-prefs'
import type { makeMessagesStore } from '../../lib/messages-store'
import type { MattersService } from '../../app/matters/service'
import { memoryPhoneRoutes, type MemoryNightlyRuntime } from '../../features/memory'
import { stickerPhoneRoutes } from '../../features/stickers'
import type { PipelineDepsOpts } from './pipeline-deps-opts'
import { jobsView, jobsAction, mobileJobsRoutes } from '../../features/jobs'
import { makeJobsStore } from '../../adapters/store/scheduled-jobs-store'
import { loadCompanionConfig } from '../../lib/companion-config'
import { pickJobExecutor, readPlanLogDays } from '../../features/companion'
import { readJournalSeen } from '../../adapters/store/journal-seen'
import { resolveAdminChatId } from '../companion/resolve-admin'
import { makeSettingsPanel, phoneMayOpenMatter, makeRemoteToggle, relayV2Configured, type makePhoneOwner, type makePhoneChat, makePhoneInsight, makeApprovalExplainer, makeProgressSummarizer } from '../../features/phone'
import { wrapCheapEvalWithAuthFailCheck } from '../bootstrap/wire-coordinator'
import { letterDeliveries, letterPagePath, listLetters, mobileLettersRoutes } from '../../features/letters'
import { ccActsFor } from '../../adapters/store/cc-acts'
import { makeEventsStore } from '../events/store'
import { hasLlmKey } from '../llm-keys'
import { configuredYiHandRecords } from '../bootstrap/wire-yi'
import { mintRelayHandInvite, revokeHand } from '../../cli/hand-pairing'
import type { OwnComputerControls } from './wire-own-computers'
import { makePaiSkillsProgress } from './pai-skills-progress'

export interface WireSettingsPanelDeps {
  /** 面板直接读的那几项 opts(只有这些)。 */
  opts: Pick<PipelineDepsOpts, 'activity' | 'cliActions' | 'journal' | 'llmHealth' | 'matters' | 'panelDispatch' | 'panelTokens' | 'presence' | 'requestRestart' | 'stickers' | 'turns' | 'workbench'>
  stateDir: string
  db: Db
  boot: Bootstrap
  /** 面板的「试听 / 语音转文字」和称呼。 */
  ilink: WechatContacts & { voice: WechatVoice }
  log: (tag: string, line: string) => void
  chatPrefs: ChatPrefsStore
  messagesStore: ReturnType<typeof makeMessagesStore>
  ownerChatId(): string | null
  mattersService: MattersService | null
  memoryNightly: MemoryNightlyRuntime
  /** 手机那一簇建好的几样(没开中继 / 没接 matters ⇒ null)。 */
  phone: {
    joinApprovals: Parameters<typeof makeSettingsPanel>[0]['phoneJoinApprovals']
    remoteCfg: { remote_tunnel?: boolean; relay_v2_url?: string }
    remoteTunnel: NonNullable<Parameters<typeof makeSettingsPanel>[0]['remoteInfo']> extends () => infer R ? R | null : never
    push: Parameters<typeof makeSettingsPanel>[0]['push'] | null
    owner: ReturnType<typeof makePhoneOwner> | null
    chat: ReturnType<typeof makePhoneChat> | null
    hubHa?: import('../hub-ha').HubHaRuntime
    continuity?: import('../../features/continuity').ContinuityService
    ownComputers?: OwnComputerControls
  }
}

export function wireSettingsPanel(d: WireSettingsPanelDeps) {
  const { opts, stateDir, db, boot, ilink, log, chatPrefs, messagesStore, ownerChatId, mattersService, memoryNightly } = d
  const { remoteCfg, remoteTunnel, push: phonePush, owner: phoneOwner, chat: phoneChat } = d.phone
  // Wave 5:主权技能库(createFsSkillsVault(stateDir))+ 远程手最近几步(boot.yiHub.recentProgress(undefined, 10))。
  const paiSkills = makePaiSkillsProgress({ stateDir, ...(boot.yiHub ? { yiHub: boot.yiHub } : {}), log })
return makeSettingsPanel({
  // 执行者叫什么(收敛清单 ⑥):唯一出处 registry;App 读行里的 displayName,不存名字表。
  executorName: (id: string) => boot.registry.namesOf(id).name,
  // 在手机上接着做电脑上的会话:预览不缓存(「正在跑」不能晚 15 秒才知道),接成一件事幂等。
  ...(opts.workbench ? { sessionContinue: { preview: (k: string) => opts.workbench!.previewNativeContinue(k), adopt: (k: string) => opts.workbench!.adoptNativeSession(k) } } : {}),
  // 分享一件事给合伙人:能看什么、令牌还有效没有,都问工作台服务。
  ...(opts.workbench ? { shares: { create: (id: string, name: unknown, mode?: unknown) => opts.workbench!.shareCreate(id, name, mode ?? 'discuss'), say: (token: string, text: unknown) => opts.workbench!.shareSay(token, text), view: (token: string) => opts.workbench!.shareView(token), output: (token: string, ref: string, offset: number) => opts.workbench!.shareOutput(token, ref, offset), tokens: () => opts.workbench!.shareTokens(), valid: (token: string) => opts.workbench!.shareTokenValid(token) } } : {}),
  stateDir,
  ownerChatId,
  phoneJoinApprovals: d.phone.joinApprovals,
  relayV2Configured: () => relayV2Configured(stateDir),
  remoteAtBoot: isPhoneRemoteEnabled(remoteCfg),
  // 手机洞察(批准说明 + 进展概括):explainer / summarizer 各建一个实例(内含缓存),不是每请求一建。
  ...(mattersService ? (() => {
    const cheap = () => wrapCheapEvalWithAuthFailCheck(boot.registry.getCheapEval(), (tag, line) => log(tag, line)) ?? null
    const budgetMs = () => boot.registry.getCheapEvalBudgetMs()
    return { insight: makePhoneInsight({
      // 手机「解读」同详情一条规矩:别人的聊天不拿去给模型总结、也不回给手机
      detail: async (id: string) => {
        const detail = await mattersService.detail(id)
        if (!phoneMayOpenMatter(detail.matter, ownerChatId())) throw new Error('matter_not_found')
        return detail
      },
      explainer: makeApprovalExplainer({ cheapEval: cheap, budgetMs, log: (tag, line) => log(tag, line) }),
      summarizer: makeProgressSummarizer({ cheapEval: cheap, budgetMs, now: () => Date.now(), log: (tag, line) => log(tag, line) }),
    }) }
  })() : {}),
  // 改动与逐文件审阅、行评论(P3e 起):/v1/matter/changes、review-*(内部 API 那一个处理器,MattersService 那一层)。
  ...(opts.workbench?{uploads:{
    chunk:(input:Parameters<typeof opts.workbench.uploadAttachmentChunk>[0])=>opts.workbench!.uploadAttachmentChunk(input,{ownerKey:ownerChatId()??'',surface:'phone'}),
    status:(input:{id:string;draftId:string})=>opts.workbench!.attachmentUploadStatus(input,{ownerKey:ownerChatId()??'',surface:'phone'}),
  }}:{}),
  // 交办与回执(P3e 起):POST /v1/matter/create、GET /v1/matter/create-receipt(内部 API 那一个处理器,MattersService.createEntry / entryReceipt)。
  ...(mattersService && opts.matters ? { matters: { list: (f) => mattersService.list(f), withActs: (rows) => mattersService.withActs(rows), detail: (id) => mattersService.detail(id), inputReceipt:mattersService.inputReceipt, say: (id, text, input) => mattersService.say(id, text, 'phone',input), seenOnPhone: (id) => opts.matters!.bind(id, 'phone', 'pwa') } } : {}),
  // 「CC 的信」(2026-10-18):只读存档,寄出去了的才列。
  ...(opts.activity ? { activity: opts.activity } : {}),
  // 信、定时、终端会话、记忆、表情的手机处理器归它们自己的功能(各自 index.ts 导出),这里只填 deps 交给面板。
  featureRoutes: [
    // 终端会话:看着它跑 / 拍板 / 接着说一句(P3d-3 从面板搬回 features/terminal)
    // 「CC 记得你」:整理好的那份 + 逐条纠错(P3d-3 从面板搬回 features/memory)
    memoryPhoneRoutes({ curated: () => memoryNightly.curatedView(), correct: (id, verdict) => memoryNightly.correct(id, verdict) }),
    // 表情原图(P3d-3 从面板搬回 features/stickers);面板自己的 stickers 只给首屏 state 列库用
    stickerPhoneRoutes(opts.stickers ? { list: () => opts.stickers!.list(), dir: join(stateDir, 'stickers') } : undefined),
    mobileLettersRoutes({ list: () => listLetters(stateDir, letterDeliveries(ccActsFor(db, log))), pagePath: (id: string, page: number) => letterPagePath(stateDir, letterDeliveries(ccActsFor(db, log)), id, page) }),
    // 定时在手机上看得见(对标 B7):与微信「定时」、runner 读写同一个 scheduled-jobs.json。
    mobileJobsRoutes((() => {
      const store = makeJobsStore(stateDir)
      return {
        view: () => jobsView({ store, timezone: loadCompanionConfig(stateDir).timezone ?? 'Asia/Shanghai', executor: pickJobExecutor(id => boot.registry.has(id as never)) }),
        action: (id: string, action: import('../../features/jobs').JobsActionKind) => jobsAction(store, id, action),
      }
    })()),
  ],
  ...(phoneOwner && phoneChat ? { chat: {
    owner: () => phoneOwner.peek(),
    inboxDir: join(stateDir,'inbox'),
    history: (chatId: string, o: { beforeTs?: string; limit: number }) => messagesStore.listRange(chatId, o),
    chat: phoneChat,
    message: (chatId: string, id: string) => messagesStore.get(chatId, id),
    speak: (text: string) => ilink.voice.synthesizeSpeech(text),
    // 按住说话(2026-10-18):这里只给「配没配」;录音转成字走 POST /v1/companion/transcribe(语音模块那一条,P3c-1)。
    ...(ilink.voice?.sttStatus ? { transcribeStatus: () => ({ configured: ilink.voice.sttStatus!().configured }) } : {}),
    // 与微信 `/api <模型>` 同一处:Mode.solo 按对话钉,下一句生效(同后端换模型时协调器自己释放旧会话)。
    model: {
      ownerChatId: phoneOwner.chatId,
      current: (chatId: string) => {
        const mode = boot.coordinator.getMode(chatId), cfg = loadAgentConfig(stateDir)
        const provider = mode.kind === 'solo' ? mode.provider : cfg.provider
        return {
          mode: mode.kind, provider,
          model: mode.kind === 'solo' ? mode.model ?? null : null,
          globalModel: modelForProvider(cfg, provider)
            ?? (isKnownProviderId(provider) ? boot.currentModelFor?.(provider) : undefined)
            ?? (provider === 'codex' ? process.env.CODEX_MODEL || null : null),
          providers: boot.registry.list().map(id => ({ id, name: boot.registry.namesOf(id).settings })),
        }
      },
      set: (chatId: string, provider: string, model: string | null) => boot.coordinator.setMode(chatId, { kind: 'solo', provider, ...(model ? { model } : {}) }),
    },
  } } : {}),
  ...(remoteTunnel ? { remoteInfo: () => remoteTunnel } : {}),
  ...(phonePush ? { push: phonePush } : {}),
  // 「默认大脑」改完自己重启(与远程开关同一条路)。
  ...(opts.requestRestart ? { requestRestart: (reason: string) => opts.requestRestart!(reason) } : {}),
  ...(opts.requestRestart ? { remote: makeRemoteToggle(stateDir, () => opts.requestRestart!('remote-toggle')) } : {}),
  // 随身 CC 数据面 — facts/graph 来自 boot.knowledge(缺则手机页对应区留白)
  ...(boot.knowledge?.facts ? {
    todos: {
      facts: {
        findFacts: (k, pr, q2, st, li) => boot.knowledge!.facts!.findFacts(k, pr, q2, st, li),
        // 改状态(完成 / 捞回 / 不对)走 POST /v1/knowledge/facts/set_fact_status(P3c-3):「不对」一路收回的那一层在 bootstrap/module.ts。
      },
      names: () => {
        try { return (boot.knowledge?.graph?.topContacts('closeness', 500, 'person') ?? []) as Array<{ username: string; display: string }> } catch { return [] }
      },
    },
  } : {}),
  ...(opts.stickers ? { stickers: { list: () => opts.stickers!.list(), dir: join(stateDir, 'stickers') } } : {}),
  // 随身 CC 首屏「伙伴的一天」三源(spec 2026-09-06-mobile-home-feed §5.4)。
  // journal 缺 ⇒ 整个 feed 不接(三项 degraded),不半接。
  ...(opts.journal ? {
    feed: {
      journal: { list: (n?: number) => opts.journal!.list(n) },
      planLogDays: (d: number) => readPlanLogDays(stateDir, d),
      // M4:不接线时抛(collectSources 的 try/catch 把它记成
      // sources_degraded),而不是悄悄给 [] —— [] 会被读成「接了,今天没
      // 聊天」而不是「这一源读不到」,rule 4 的区分就在这一步丢了。
      turnsRecent: (n: number) => {
        if (!opts.turns) throw new Error('turns 未接线')
        return opts.turns.recent(n)
      },
      timezone: () => loadCompanionConfig(stateDir).timezone,
    },
  } : {}),
  ...(opts.presence ? { presence: opts.presence } : {}),
  // 推水位走 POST /v1/journal/seen(P3c-3,日志模块那一条);这里只读,首屏算未读。
  seen: { read: () => readJournalSeen(stateDir) },
  // 「模型与后端」:注册表 + 体检缓存 + key 有无(只回 boolean)。
  llm: {
    registered: () => boot.registry.list(),
    cached: () => opts.llmHealth?.cached() ?? null,
    hasKey: (p) => hasLlmKey(stateDir, p),
  },
  chatPrefs: {
    get: (c) => ({ ...chatPrefs.get(c) }),
    set: (c, patch) => ({ ...chatPrefs.set(c, patch as Parameters<typeof chatPrefs.set>[1]) }),
  },
  getUserName: (c) => ilink.resolveUserName(c) ?? null,
  setUserName: (c, n) => ilink.setUserName(c, n),
  audit: (reasoning) => {
    const auditChat = resolveAdminChatId(loadAccess(), loadCompanionConfig(stateDir), null) ?? '_operator'
    makeEventsStore(db, auditChat).append({ kind: 'config_changed', trigger: 'settings_panel', reasoning })
      .catch(() => { /* audit is best-effort — same posture as routes-config */ })
  },
  log: (tag, line) => log(tag, line),
  // 内部 API 同一个 token-registry(梳理第 6 步);没接上(测试)⇒ 面板自建。
  ...(opts.panelTokens ? { tokens: opts.panelTokens } : {}),
  // `/v1/*` 交给内部 API 同一个分发(P3b);没接上(测试)⇒ 面板上的 `/v1` 一律 404。
  ...(opts.panelDispatch ? { v1: opts.panelDispatch } : {}),
  // 「多机协同与容灾」(Wave 4A):主备状态、加密延续快照、已配对中继手与一键邀请/接管微信。
  pai: {
    readState: () => {
      const cfg = loadAgentConfig(stateDir)
      const st = d.phone.hubHa?.state()
      const hubHaState = st
        ? {
          configured: true,
          role: st.role,
          epoch: st.epoch,
          primaryOnline: st.primaryOnline,
          appPromoted: st.appPromoted,
          wechatPromoted: st.wechatPromoted,
          canConfirmWechatTakeover: st.role === 'standby' || (st.role === 'primary' && st.appPromoted && !st.wechatPromoted),
        }
        : null
      const cs = cfg.continuity_sync
      const cont = d.phone.continuity
      const ls = cont?.lastSync() ?? null
      const continuityState = cont && cs
        ? {
          configured: true,
          clusterId: cont.clusterId,
          targetSummary: cs.target.kind === 'dir'
            ? `目录 ${cs.target.dirPath}`
            : `S3 ${cs.target.endpoint}/${cs.target.bucket}${cs.target.prefix ? `/${cs.target.prefix}` : ''}`,
          publishingEnabled: cont.publishingEnabled(),
          lastSync: ls
            ? {
              at: ls.at,
              ok: ls.ok,
              ...(ls.pointer ? { epoch: ls.pointer.epoch } : {}),
              ...(ls.error ? { error: ls.error } : {}),
            }
            : null,
        }
        : null
      const liveHands = new Map((boot.yiHub?.listHands() ?? []).map(h => [h.handId, h]))
      const hands = configuredYiHandRecords(cfg).map(r => {
        const live = liveHands.get(r.id)
        return {
          id: r.id,
          name: r.name,
          online: live?.connected ?? (boot.yiHub?.isConnected(r.id) ?? false),
          ...(live?.reconnecting ? { reconnecting: true } : {}),
          ...(d.phone.ownComputers ? { own: d.phone.ownComputers.isActive(r.id) } : {}),
          capabilities: live?.capabilities ?? [],
          seats: live?.seats ?? [],
        }
      })
      const skills = paiSkills.skills()
      const recentProgress = paiSkills.recentProgress()
      return {
        hubHa: hubHaState, continuity: continuityState, hands,
        ...(skills ? { skills } : {}),
        ...(recentProgress ? { recentProgress } : {}),
      }
    },
    confirmWechatTakeover: async () => {
      if (!d.phone.hubHa) return { ok: false, error: 'unavailable' }
      await d.phone.hubHa.confirmWechatTakeover()
      return { ok: true, steps: d.phone.hubHa.state().wechatPromoted ? ['wechat'] : [] }
    },
    syncContinuityNow: async () => {
      if (!d.phone.continuity) return { ok: false, error: 'unavailable' }
      const ptr = await d.phone.continuity.syncOnce()
      return { ok: true, epoch: ptr.epoch }
    },
    mintHandInvite: async (o) => {
      const inv = mintRelayHandInvite(stateDir, o)
      return { ok: true, uri: inv.uri, handId: inv.handId }
    },
    revokeHand: async (id) => {
      revokeHand(stateDir, id)
      return { ok: true }
    },
    ...(d.phone.ownComputers ? { setOwnComputer: (id: string, active: boolean) => d.phone.ownComputers!.setOwn(id, active) } : {}),
    // 只在家做(面板在 apply 处理器里挡 _via=tunnel):铺到 ~/.agents/skills 与 ~/.claude/skills,不是我们铺的同名目录不动。
    syncSkillsVault: () => paiSkills.syncSkillsVault(),
  },
})
}
