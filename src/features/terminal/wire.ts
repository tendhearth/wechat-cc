import {resolveTerminalParticipation} from './participation-input'
import {terminalCredentials} from './credentials'
import {readCliSession} from '../../adapters/store/cli-session-store'
import {makeTerminalParticipations,terminalParticipationKey} from '../../adapters/store/terminal-participations'
import type {InternalApiLifecycle} from '../../daemon/internal-api/lifecycle'
import { existsSync } from 'node:fs'
import { makeMessagesStore } from '../../lib/messages-store'
import { randomUUID as conversationReferenceId } from 'node:crypto'
/**
 * 终端会话的接线(重构第二批步 6c 从 main.ts 搬出来,架构终态 A5 搬进 src/features/terminal):终端 Claude Code / Codex 的
 * hook 事件登记处、权限中继(微信 y/n、手机、放行规则)、「这边 / 那边」的脑手转发、对终端会话说话(送进开着的窗口 / resume)、
 * 「今天」一眼看完、接上 hooks,以及微信「终端 / 看 码 / @码 / y 码」那条命令和手机上的拍板 / 说一句。
 *
 * 它要的(`WireTerminalDeps`)由同目录的 `module.ts`(接进 daemon 的那一份)从上游模块里填;给出去的(返回值)就是模块的值。
 * 路由不在这里挂:返回值里的 `routes` 交给 index.ts 去 `internalApi.mount('terminal', …)`。
 * 两样晚到的东西:工作台与手机 App 推送出口(wireMain 里才造),都是调用时现取的读口(模块容器的 `ctx.late`)。
 * 要停的东西经 `own` 登记(模块容器的 `ctx.own`,关机逆序)。
 */
import { makeTerminalTurnLog } from '../../adapters/store/terminal-turns'
import { makeMatterLog } from '../../adapters/store/matter-log'
import { makeMatterStore } from '../../adapters/store/matters-store'
import { makeTerminalStepStore } from '../../adapters/store/terminal-steps'
import { makeTerminalSteps, withTranscriptSteps } from './terminal-steps'
import { hostname as osHostname } from 'node:os'
import { randomUUID as claimUuid } from 'node:crypto'
import { log } from '../../lib/log'
import { loadAccess } from '../../lib/access'
import type { Db } from '../../lib/db'
import { machineIdleSeconds } from '../../lib/machine-idle'
import { notifyDesktop } from '../../lib/desktop-notify'
import { formatMissedCliItem, makeCliEventHub, makeProjectNamer, type CliEvent, type CliSessionInfo } from '../../app/cli-events'
import { makeCliSessionStore } from '../../adapters/store/cli-session-store'
import { makeAgyFollow } from './agy-follow'
import { CLI_PERMISSION_MAX_WAIT_MS, makeCliPermissionRelay, type CliPermissionRequest as CliPermissionRequestT } from '../../app/cli-permission-relay'
import { actionableSessions, withReplyRefs } from '../../domain/cli-session-digest'
import { makeExecutionClaims } from '../../adapters/workbench/execution-claims'
import type { TodayJobs } from '../../domain/overseer-today'
import { defaultTerminalHooksDeps } from '../../cli/terminal-hooks'
import { resolveAdminChatId } from '../../daemon/bootstrap/index'
import { resolveClaudeBinary } from '../../daemon/bootstrap/claude-env'
import { loadCompanionConfig } from '../../lib/companion-config'
import { ensureStarterRules, makePermissionGate, makeTerminalDecide, terminalRememberAsk, terminalAskAsync, STARTER_NOTICE } from '../../daemon/permission-gate'
import { makePendingNotices } from '../../daemon/speech/pending-notices'
import { makePermissionDecisionsStore } from '../../daemon/permission-decisions-store'
import { defaultRunner, makeCliReplyCore, makeCliReplyHandler, makeHandReplyExecutor, readHead, readTail } from './reply-handler'
import { turnTimeoutMsFromEnv } from '../../lib/turn-timeout'
import { makeOverseerTodaySource, TODAY_TERMINAL_LIMIT, type TodayWorkbench } from './today'
import { makeTerminalHooksService } from './hooks'
import { findLiveWindow, liveSessionIds, relayToWindow, transcriptStartCwd, type LiveWindow } from './live-window'
import { makeTerminalSay } from './terminal-say'
import { currentStepOf, makeCliPhoneActions } from './phone-actions'
import { phoneCliSessionRows } from './phone-sessions'
import { makeAwayFiles, makeAwaySay, makeAwaySayHandler } from './away-say'
import { keepSaidPictures, saidPicturesRoot } from './said-pictures'
import { makeAwayImage, makeAwayImageHandler } from './away-picture'
import { makeRemoteReply } from './remote-reply'
import { CLI_PERMISSION_POLL_CAP_MS, type TerminalRoutesDeps } from './routes'
import { scopedSend } from '../../daemon/inbound/reply-scope'
import { makeCliHubAppPush, makeCliPermissionAsk, type AppPushOutlet } from './app-push'
import { makeBrainForwarder } from './brain-forward'
import { CliEventRequest, CliPermissionPoll, CliPermissionRequest } from '../../daemon/internal-api/schema'
import type { WechatLinkStatus, WechatPages, WechatPermissions, WechatSend } from '../../ports/wechat'
import type { Bootstrap } from '../../daemon/bootstrap/index'
import type { NetworkGate } from '../../lib/network-gate'
import { makeProjectMemory, type ProjectMemoryRequest } from './project-memory'
import { makeTerminalFocus } from './focus'
import { makeSessionPages } from './session-pages'
import { makeFollowHome } from './follow-home'
import { makeFollowHand, sendsStep } from './follow-hand'
import { makeHandProjectMemory } from './follow-memory'
import { makeHoldOf, makeLookAt } from './keeps-local'
import { makeKeptLocal } from '../../adapters/store/kept-local'
import { makeOwnComputers } from '../../adapters/store/own-computers'
import { loadAgentConfig } from '../../lib/agent-config'
import { islandRow, makeSessionTopic } from './session-topic'
import { matterFeed } from '../../adapters/store/matter-feed'
import { onWriteHint } from '../../lib/write-hints'
import type { CliSessionIdentity } from '../../ports/cli-session'
import { discoverPresessions } from './presession'
import { findTranscript } from './transcript-file'
import { makeHelpers } from './helpers'
import type { LocalHistoryRoots } from '../../daemon/local-import'

const MISSED_HINT = '这几条当时微信发不出去,手机 App 也没连上,所以没送到你那儿。在 App 里重新连一下,以后就能及时收到。'

/** 工作台里这一块用到的两样:有没有跟外部会话撞文件夹、「今天」里那一节。 */
export type CliSessionsWorkbench = TodayWorkbench & {matterApprovalStatus?(tool:string,input:unknown,caller:import('../../adapters/workbench/matter-plan-input').PlanCaller):boolean;matterApprovalConsume?(tool:string,input:unknown,caller:import('../../adapters/workbench/matter-plan-input').PlanCaller):void} & { conflictsExternal(cwd: string, source: string, sessionId: string): boolean; takeChatImages?(staged: { draftId: string; attachmentIds: string[] }, context: { ownerKey: string; surface: 'phone' }): Array<{ mime: string; bytes: Uint8Array }> }

export interface WireTerminalDeps {
  places?: () => import('../../ports/places').PlacesReader | null
  stateDir: string
  transcriptRoots?: LocalHistoryRoots
  dangerously: boolean
  db: Db
  /** 微信那一侧(src/ports/wechat.ts 的几口):推送 / 分享页 / 主人那一路关没关 / 拍板卡与待批登记处。 */
  ilink: Pick<WechatSend, 'sendMessage'> & Pick<WechatPages, 'sharePage'> & Pick<WechatLinkStatus, 'proactiveClosedSince'>
    & Pick<WechatPermissions, 'askUser' | 'registerPendingPermission' | 'sweepPendingPermissions' | 'pendingPermissionCodeOf'>
  /** 项目登记(别名 → 文件夹),给终端会话起项目名用。 */
  projects: Pick<import('../../daemon/projects').Projects, 'list'>
  /** 登记一个要停的资源(模块容器的 ctx.own)。 */
  own(name: string, stop: () => unknown): void
  /** 只认主人(微信「终端 / 看 码 / @码」)。 */
  isOwner(chatId: string): boolean
  /** 手机拍板等批准的那一项:与微信「y/n 码」、桌宠权限卡同一份待批(ilink.resolvePermission,拍板了记一次接触)。 */
  resolvePermission(hash: string, decision: 'allow' | 'deny' | 'allow_always'): boolean | string
  boot: Bootstrap
  /** CC 开口那道门(第三批 3a),懒取(这里比门早接线)。取不到 ⇒ 终端汇总不发微信(桌面 / App 照旧),规则通知不发。 */
  speech: () => Pick<import('../../daemon/speech/policy').SpeechPolicy, 'tell' | 'keep'> | null
  networkGate: NetworkGate
  /** 工作台在后面才建:调用时取,没就绪 ⇒ null。 */
  workbench(): CliSessionsWorkbench | null
  /** 手机 App 推送出口(wireMain 里才造):调用时取,没就绪 ⇒ null。 */
  appPush(): AppPushOutlet | null
  /** 「今天」里定时那一节(定时的存储归 jobs 那块,这里只读汇总)。 */
  jobsSince(since: number): TodayJobs
}

/** 小岛一次最多画这么多条会话(设计稿 §4.2)。 */
export const ISLAND_SESSION_LIMIT = 30

export function wireTerminal(d: WireTerminalDeps) {
  let sweepCredentials:(()=>void)|undefined
  const { stateDir, dangerously, db, ilink, own, boot } = d
  // 终端 claude / codex 会话的 hook 事件(spec 2026-09-09-cli-hook-push):压一段
  // 再推给主人,同会话再敲一句就撤。发到哪:与权限卡、A2A notify 同一个主人
  // chat;怎么发:经 CC 开口那道门,投递走 boot.sendAssistantText —— 同一条外发,断线时它自己退避、这里不重试。
  // 手机 app 推送出口:pipeline-deps(wireMain)里才造,调用时现取(features/terminal/app-push.ts)。
  const cliAppPush = (): AppPushOutlet | null => d.appPush()
  // CC 代主人对终端会话说一句、等它回话(terminal_say,2026-10-24):replyCore 在下面才建,这里先占位
  let terminalSay: ReturnType<typeof makeTerminalSay> | null = null
  const participations=makeTerminalParticipations(db)
  participations.restart()
  const matterLog = makeMatterLog(db), matterStore = makeMatterStore(db)
  const terminalTurns = makeTerminalTurnLog({ db, log: matterLog, matters: matterStore })
  try { terminalTurns.interruptAll() } catch (err) { log('CLI_TURNS', `interruptAll failed: ${err instanceof Error ? err.message : String(err)}`) }
  // 记录增量读进这件事的步(M4b):钩子事件来了读新增的那一段;手机「看着它跑」、列表那一步、微信「看 码」只从这里拿(M6d)。
  // 钩子没来过的老会话:第一次有人来看时当场建那件事、导入一次(turns.ensure + ingest,只在看的这条路上)。
  const terminalSteps = makeTerminalSteps({ store: makeTerminalStepStore({ db, log: matterLog, matters: matterStore }), turns: terminalTurns, pictures: saidPicturesRoot(stateDir) })
  let lookupSession: (id: string) => CliSessionInfo | null = () => null
  const turnsWithSteps = withTranscriptSteps({ turns: terminalTurns, steps: terminalSteps, localMachine: osHostname(), lookup: (id) => lookupSession(id), log: (l) => log('CLI_TURNS', l) })
  const localProjectMemory = makeProjectMemory({ db, places: d.places, config: () => {
    const cfg = loadCompanionConfig(stateDir)
    return { enabled: cfg.project_memory_into_sessions !== false, owner: cfg.default_chat_id }
  }, log: line => log('PROJECT_MEMORY', line) })
  const cliSessionStore = makeCliSessionStore(db)
  const follow = makeFollowHome({ db, own: makeOwnComputers(db), sessions: cliSessionStore, projectMemory: localProjectMemory, credential: (id) => {
    const hand = loadAgentConfig(stateDir).yi_hands?.find(h => h.handId === id)
    return hand ? { token: hand.authToken, name: hand.name?.trim() || id } : null
  }, known: (id) => {
    const cfg = loadAgentConfig(stateDir)
    return !!cfg.yi_hands?.some(h => h.handId === id) || !!cfg.a2a_agents?.some(a => a.id === id)
  } })
  const terminalFocus = makeTerminalFocus({
    lookup: id => db.query<
      Pick<NonNullable<ReturnType<typeof readCliSession>>, 'machine' | 'cwd' | 'terminal_json' | 'origin_agent'>, [string]
    >('SELECT machine, cwd, terminal_json, origin_agent FROM cli_sessions WHERE session_id = ?').get(id),
    onHostName: () => sessionTopic.poke(),
  })
  const sessionPages = makeSessionPages({ lookup: id => db.query<{ machine: string | null; cwd: string; origin_agent: string | null }, [string]>('SELECT machine, cwd, origin_agent FROM cli_sessions WHERE session_id = ?').get(id) })
  const rememberLocation = (event: CliSessionIdentity) => {
    if (!event.terminal) return
    try { cliSessionStore.touch(event, Date.now()) }
    catch { /* A location is optional even when a hook is waiting on an answer. */ }
  }
  const cliEvents = makeCliEventHub({
    // 经 CC 开口那道门(cli_session,report;汇总里可能带 y/n 码 ⇒ expiring,不进待说队列),
    // 投递仍走 sendAssistantText;没说出去 ⇒ 'rejected',hub 照旧落到 App 推送 / 桌面通知。
    send: async (text, ctx) => {
      const owner = resolveAdminChatId(loadAccess(), loadCompanionConfig(stateDir), null)
      const sat = boot.sendAssistantText
      if (!owner || !sat) return 'no_target'
      // 微信的主动推送窗口已知关着(上一次被 errcode=-2 拒了,主人还没说话)、已经交给手机推送 ⇒ 不再去撞一定被拒的那一次。
      // 跟伙伴的主动通道同一个判断(proactive-channel.ts wechatUsable)。主人一说话,CC 回他那一句成功,窗口就标回开着。
      // 10-23 self discover:两天里同一件事被拒 ~80 次,每次在日志里记三行(RETRY_FAIL / FALLBACK_REPLY_FAIL / CLI_PUSH)。
      if (ctx?.appDelivered && ilink.proactiveClosedSince(owner)) return 'skipped'
      const speech = d.speech()
      if (!speech) return 'rejected'
      return await speech.tell('cli_session', owner, text, (c, t) => sat(c, t)) ? 'sent' : 'rejected'
    },
    // 微信拒了、手机也没收到:去掉码、一条一行进待说队列,主人那边能收到时补说;这一段先说一次为什么。
    keepMissed: (items, episode) => {
      const owner = resolveAdminChatId(loadAccess(), loadCompanionConfig(stateDir), null)
      const speech = d.speech()
      if (!owner || !speech) return
      if (episode.first) speech.keep({ kind: 'cli_missed', chatId: owner, text: MISSED_HINT })
      for (const item of items) speech.keep({ kind: 'cli_missed', chatId: owner, text: formatMissedCliItem(item) })
    },
    // 第二个出口:同一批、同一套在场判断,微信拒了手机照样收到。
    pushApp: makeCliHubAppPush({ push: cliAppPush, log: (t, l) => log(t, l) }),
    projectName: makeProjectNamer(() => d.projects.list()),
    log: (t, l) => log(t, l),
    // 在场的主信号:这台电脑上次键鼠输入距今多久。人在 ⇒ 系统通知;走了 ⇒ 微信。
    machineIdle: () => machineIdleSeconds(),
    notifyDesktop: (title, body) => notifyDesktop(title, body),
    // 超长的最后一句:全文进 share_page,微信里只放前一段 + 链接。
    sharePage: async (title, markdown) => {
      const owner = resolveAdminChatId(loadAccess(), loadCompanionConfig(stateDir), null)
      const r = await ilink.sharePage(title, markdown, owner ? { chat_id: owner } : undefined)
      return r.url
    },
    localMachine: osHostname(),
    // 终端会话登记处(v76):状态落库,重启后「看 码」「@码」照样认得;GET /v1/cli/sessions、手机都读它。
    store: cliSessionStore,
    // 终端会话成为一件事(M4a):钩子事件同时写进这件事的轮与步(和登记处并行;读的人 M4b 再切过来)
    turns: turnsWithSteps,
  })
  lookupSession = (id) => cliEvents.lookup(id)
  // terminal_say 的票(下面才建)随登记处一起收:放掉还持着的 busy、叫醒还在等的(启停只许一种写法,不另登记一行)
  own('cli-events', async () => { terminalSay?.dispose(); cliEvents.dispose() })
  // 终端会话的权限 → 微信 y/n(同 spec §6.3)。复用 ilink.askUser,所以微信「y 码」、
  // 桌宠权限卡都能拍板 —— 一个权限,几个呈现面。主人在场(3 分钟内敲过字)就不问。
  // 放行规则(spec 2026-10-19-permission-rules-design):终端会话与一起做在问主人之前先问它。
  // 规则文件默认没有 / 关着 ⇒ 每条都是 ask,各入口照旧。初审走 registry 的 cheapEval(自带网络守护)。
  // 主人自己的对话(2026-10-25)也用这同一个 permissionGate:bootstrap 经模块表里的 chatOwnerRules 现取它。
  const permissionDecisions = makePermissionDecisionsStore(db)
  // 放行 v2 G1:主人 10-23 拍板三层生效 ⇒ 全空默认值的规则文件开机时装一次起步规则(装过 / 改过就不动)
  if (ensureStarterRules(stateDir, log)) {
    // 主人第一次碰到的变化是「问得少了」—— 说一次为什么(整合者审 #615)。进待说队列,由 SpeechPolicy 挑时候说(免打扰 / 断线照规矩推后)
    const owner = resolveAdminChatId(loadAccess(), loadCompanionConfig(stateDir), null)
    if (owner) {
      try { makePendingNotices({ db, log }).add({ kind: 'rules_notice', chatId: owner, text: STARTER_NOTICE, at: new Date().toISOString() }) }
      catch (err) { log('PERMISSION_RULES', `starter notice not queued: ${err instanceof Error ? err.message : String(err)}`) }
    }
  }
  const permissionGate = makePermissionGate({
    stateDir,
    store: permissionDecisions,
    cheapEval: () => boot.registry.getCheapEval(),
    // 放行规则出了问题、退回逐条问(rules_notice,report):经门,推后 / 没发出去进待说队列
    notifyOwner: (text) => {
      const owner = resolveAdminChatId(loadAccess(), loadCompanionConfig(stateDir), null)
      const speech = d.speech()
      if (owner && speech) void speech.tell('rules_notice', owner, text)
      else if (owner) log('PERMISSION_GATE', 'rules notice not sent: speech policy not wired yet')
    },
    log: (t, l) => log(t, l),
  })
  const cliPermissions = makeCliPermissionRelay({
    // 先推手机、再发微信卡;手机够得着 ⇒ 微信卡没送到(errcode=-2)也不作废码,手机照样拍板。
    ask: makeCliPermissionAsk({
      ownerChatId: () => resolveAdminChatId(loadAccess(), loadCompanionConfig(stateDir), null),
      askUser: (c, p, h, ms, o) => ilink.askUser(c, p, h, ms, o),
      registerPending: (h, ms, meta, opts) => ilink.registerPendingPermission(h, ms, meta, opts),
      sweepPending: () => ilink.sweepPendingPermissions(),
      push: cliAppPush,
      localMachine: osHostname(),
      log: (t, l) => log(t, l),
    }),
    presence: (s, idle) => cliEvents.presence(s, idle),
    projectName: makeProjectNamer(() => d.projects.list()),
    onRelayed: (s) => cliEvents.notePermissionRelay(s),
    // 卡片和放行规则照用那台电脑报来的路径;落进登记处和那件事的换成家里的说法
    onAsked: (req, hash) => { const shown = follow.relabel(req); if (shown) cliEvents.permissionAsked({ ...shown, hash }) },
    onExpired: () => ilink.sweepPendingPermissions(),
    onRuleAdded: (sessionId, line) => {
      const matter = matterStore.findBySurface('cli', sessionId)
      if (matter) matterLog.writeItem({ matterId: matter.id, kind: 'system', status: 'completed', payload: { text: line, ownerPermission: { ruleAdded: line } } })
    },
    onSettled: (s, status, ownerPermission, hash) => cliEvents.permissionSettled(s, status, ownerPermission, hash),
    remember: async req => {
      const initial = await terminalAskAsync(req)
      let first = true
      return permissionGate.remember?.(() => {
        if (first) { first = false; return initial }
        return terminalRememberAsk(req)
      })
    },
    log: (t, l) => log(t, l),
    localMachine: osHostname(),
    // 判定在 domain/authorize.ts(架构终态 C2),经 makeTerminalDecide:面是 terminal ⇒ 先过放行规则,规则没拿主意就问主人。
    decide: makeTerminalDecide(permissionGate),
  })
  own('cli-permissions', async () => cliPermissions.dispose())
  // 配了主脑就只走手的加密流。没配才用 A2A 留下的回叫地址。
  const a2a = boot.a2aDeps
  const callback = a2a ? { registry: a2a.registry, client: a2a.client, selfId: boot.selfId } : null
  const transport = boot.agentConfig?.yi_brain ? { ...callback, relay: boot.yiCli ?? null } : callback
  const keptLocal = makeKeptLocal(db)
  const look = makeLookAt(), holdOf = makeHoldOf(keptLocal, look)
  const forwarder = transport ? makeBrainForwarder({
    ...transport,
    keepsLocal: (cwd) => { const hold = holdOf(cwd); return hold instanceof Promise ? hold.then(h => !!h?.active) : !!hold?.active },
    onSettled: (id, status, hash) => cliEvents.permissionSettled(id, status, undefined, hash),
    notifyDesktop: (t, b) => notifyDesktop(t, b),
    projectName: makeProjectNamer(() => d.projects.list()),
    log: (t, l) => log(t, l),
  }) : null
  if (forwarder) own('cli-forward', () => forwarder.dispose())
  // 主人自己的电脑:会话跟到家里(①),项目近况从家里回流到本机只读缓存(②)。家里没点头就一条不送、一份不给。
  let followSweep: (() => Promise<void>) | null = null
  let followsHome = async () => false
  const handProjectMemory = boot.agentConfig?.yi_brain
    ? makeHandProjectMemory({
      db,
      client: boot.yiCli ?? null,
      config: () => ({ enabled: loadCompanionConfig(stateDir).project_memory_into_sessions !== false }),
      holdOf,
      look,
      hasKeptLocal: () => !keptLocal.empty(),
      isProjectHeld: (project) => {
        if (!keptLocal.list().length) return false
        if (!project.repo) return true
        return !!keptLocal.hold({ paths: [], key: null, repo: project.repo, marks: [], own: [], unclear: false })?.active
      },
      log: line => log('PROJECT_MEMORY', line),
    })
    : null
  if (boot.agentConfig?.yi_brain && boot.yiCli) {
    const followHand = makeFollowHand({
      db,
      client: boot.yiCli,
      machine: osHostname(),
      holdOf,
      look,
      onNotOwn: () => handProjectMemory?.revoke(),
      onConnected: () => { void handProjectMemory?.refreshRecent() },
      log: l => log('FOLLOW', l),
    })
    own('follow-hand', () => followHand.dispose())
    followSweep = followHand.flush
    followsHome = followHand.confirm
  }
  // 登记处列表 + 等批准那一项在微信里怎么回(中继开的 5 位码与卡片上的两位数码)。微信「终端」、
  // GET /v1/cli/sessions(桌面「此刻」、CC 的只读工具 terminal_sessions)都读这一份。
  const cliSessionViews = (opts?: import('../../ports/cli-session').CliSessionListOptions) =>
    withReplyRefs(actionableSessions(cliEvents.list(opts)), (id, ask) => cliPermissions.pendingHash(id, ask), (h) => ilink.pendingPermissionCodeOf(h))
  // CC 代主人对终端会话说一句、等它回话(terminal_say,2026-10-24):送话用下面「@码」同一个 replyCore,
  // 回话是这条会话 hooks 报来的下一个 Stop(ingest 那一口转给它)。晚绑定:replyCore 在下面才建。
  const cliEventsRoute: TerminalRoutesDeps['cliEvents'] = {
    // 转给脑的事件本机登记处也记一笔(observe 只记不推):这台机自己的列表也看得到。
    ingest: (ev) => {
      if(ev.kind==='session_end'){participations.endSession(ev.session_id);sweepCredentials?.()}
      let handed = false
      try { handed = terminalSay?.noteEvent(ev) ?? false } catch (err) { log('TERMINAL_SAY', `noteEvent failed: ${err instanceof Error ? err.message : String(err)}`) }
      // 会话又有了动静(Stop / 新 prompt / 结束)⇒ 终端已自己答过,挂着的码作废(评审 10-15 #5)。
      if (ev.kind === 'stop' || ev.kind === 'prompt' || ev.kind === 'session_end') {
        cliPermissions.expireSession(ev.session_id)
        forwarder?.expireSession(ev.session_id)
      }
      // 这个 Stop 正是 CC 在等的回话,CC 这就转给主人 ⇒ 只登记、不再照常推一遍「做完了」(否则主人同一句收两次)。
      // CC 已经不等了(工具超时)⇒ handed=false,照常推。
      if (handed) { cliEvents.observe(ev); return 'noop' }
      if (!forwarder?.ready()) {
        const action = cliEvents.ingest(ev)
        // 这个 Stop 照常排了终端完成推送 ⇒ 记下主人会收到它,CC 之后再看到这份回话就别重复转述(评审 #662 二轮 #3)
        if (ev.kind === 'stop' && action === 'scheduled') { try { terminalSay?.markPushed(ev.session_id) } catch { /* 只少一句提示 */ } }
        return action
      }
      cliEvents.observe(ev)
      return forwarder.event(ev)
    },
    // displayName(收敛清单 ⑥):桌面「此刻」画终端会话时读它,不存名字表。
    list: (opts) => cliSessionViews(opts).map(v => ({ ...v, displayName: boot.registry.namesOf(v.source).name })),
    // CC 的 terminal_sessions 要的两样:开没开着窗口(读一遍 Claude 的会话登记)、此刻在做哪一步(同手机列表的判法)。
    detail: (ids) => {
      let live = new Set<string>()
      try { live = liveSessionIds() } catch { /* 读不到登记 ⇒ 都当没开着 */ }
      const out: Record<string, { live_window: boolean; now_step: string | null }> = {}
      for (const id of ids) {
        const s = cliEvents.lookup(id)
        const step = s && s.session_id === id ? currentStepOf(s, { localMachine: osHostname(), steps: terminalSteps }) : null
        out[id] = { live_window: live.has(id), now_step: step?.text ?? null }
      }
      return out
    },
  }
  const cliPermissionsRoute: TerminalRoutesDeps['cliPermissions'] = {
    open: async (req, opts) => {
      rememberLocation(req)
      if (opts?.ownerHook) req = { ...req, deadline_at: Math.min(req.deadline_at ?? Infinity, Date.now() + CLI_PERMISSION_MAX_WAIT_MS) }
      if (!forwarder?.ready()) return cliPermissions.open(req, opts)
      const fwd = await forwarder.permissionOpen(req)
      if (!fwd) return cliPermissions.open(req, opts)
      // 只有脑那边真开了码才记 waiting;主人在场(owner_present)就留给终端,不挂「等你批准」(评审 10-15 #1)。
      if (fwd.status === 'pending' && forwarder.waiting(fwd.hash)) cliEvents.permissionAsked({ ...req, hash: fwd.hash })
      return fwd
    },
    status: (h) => cliPermissions.status(h),
    expire: (h) => forwarder?.ownsHash(h) ? forwarder.expire(h) : cliPermissions.expire(h),
    wait: (h, ms) => forwarder?.ownsHash(h) ? forwarder.permissionWait(h, ms) : cliPermissions.wait(h, ms),
  }
  const legacyClaims=makeExecutionClaims()
  // 工作台在后面才接上(wireWorkbench):调用时经 getter 取,没就绪 ⇒ 不算冲突
  const executionConflict=(s:CliSessionInfo)=>d.workbench()?.conflictsExternal(s.cwd,s.source,s.session_id)??false
  const reserveExecution=(s:CliSessionInfo)=>{
    const release=legacyClaims.acquire({owner:claimUuid(),path:s.cwd,providerId:s.source,nativeId:s.session_id})
    // A legacy runner's early pipe return is not proof that its writer exited.
    return(closed:boolean)=>{if(closed)release()}
  }
  // 开在电脑窗口里的 Claude 会话(2026-10-18):说一句送进那个窗口,不另起 resume 副本;不开着时 resume 在会话起点的文件夹里起。
  // daemon 由 launchd 起,PATH 里没有 ~/.local/bin:发信小进程 / resume 用启动时解析出的 claude(device-e2e 10-20 真机)
  const claudeCli = resolveClaudeBinary()
  const liveWindow = {
    find: (s: CliSessionInfo) => findLiveWindow(s.session_id),
    // noBypass(terminal_say,评审 #662 二轮 #4):发信小进程也不带免审 —— 话是模型写的;只 --allowedTools SendMessage。
    relay: (w: LiveWindow, text: string, o?: { header?: string; noBypass?: boolean }) => relayToWindow(w, text, { run: defaultRunner, cwd: stateDir, dangerously, ...(o?.noBypass ? { noBypass: true } : {}), ...(claudeCli ? { bin: claudeCli } : {}), ...(o?.header !== undefined ? { header: o.header } : {}) }),
  }
  const startCwd = (s: CliSessionInfo) => s.transcript_path ? transcriptStartCwd(readHead(s.transcript_path, 64 * 1024)) : null
  // 手机经家里对这台的会话说的那一句:没开窗口时是另起一轮接着跑,它的钩子是静默的 ⇒ 开跑 / 跑完由这里替它告诉家里
  const saidFromHome = new Set<string>()
  const observeReply = (ev: CliEvent) => {
    cliEvents.observe(ev)
    if (!saidFromHome.has(ev.session_id)) return
    if (ev.kind === 'stop') saidFromHome.delete(ev.session_id)
    if (!forwarder?.ready()) return
    // 人就在这台前 ⇒ 停下来那一声不推到手机(同钩子);开跑的不用问,立刻报,免得落在跑完后面
    void (ev.kind === 'stop' ? machineIdleSeconds().catch(() => null) : Promise.resolve(null))
      .then(idle => forwarder.event({ ...ev, ...(ev.text ? { text: ev.text.slice(0, 4000) } : {}), ...(typeof idle === 'number' ? { idle_s: idle } : {}) }))
      .catch(err => log('CLI_FORWARD', `reply event failed: ${err instanceof Error ? err.message : String(err)}`))
  }
  const replyCore = makeCliReplyCore({ executionConflict,reserveExecution,hub: { lookup: cliEvents.lookup, sessions: cliEvents.sessions, observe: observeReply }, holdBusy: (l) => boot.holdBusy(l), log: (t, l) => log(t, l), dangerously, ...(claudeCli ? { claudeBin: claudeCli } : {}), networkGate: d.networkGate, liveWindow, startCwd, steps: terminalSteps })
  terminalSay = makeTerminalSay({
    hub: cliEvents, core: replyCore, holdBusy: (l) => boot.holdBusy(l), localMachine: osHostname(), log: (t, l) => log(t, l),
    // 没人领的终局(CC 那一轮早结束了,比如 resume 跑了好几分钟):经 CC 开口那道门告诉主人,同终端完成推送(cli_session,report)。
    notifyOwner: async (text) => {
      const owner = resolveAdminChatId(loadAccess(), loadCompanionConfig(stateDir), null)
      const sat = boot.sendAssistantText
      const speech = d.speech()
      if (!owner || !sat || !speech) { log('TERMINAL_SAY', 'unclaimed reply not sent: no owner / speech not wired'); return }
      await speech.tell('cli_session', owner, text, (c, t) => sat(c, t))
    },
    sharePage: async (title, markdown) => {
      const owner = resolveAdminChatId(loadAccess(), loadCompanionConfig(stateDir), null)
      return (await ilink.sharePage(title, markdown, owner ? { chat_id: owner } : undefined)).url
    },
    readTranscript: (path) => readTail(path, 256 * 1024),
    turnTimeoutMs: turnTimeoutMsFromEnv(process.env),
  })
  const terminalSayRoute: TerminalRoutesDeps['terminalSay'] = {
    say: (code, text) => terminalSay!.say(code, text),
    wait: (ticket, ms, signal) => terminalSay!.wait(ticket, ms, signal),
    claim: (ticket) => terminalSay!.claim(ticket),
    // 只认主人那条聊天(同微信「@码」的 isOwner)
    isOwnerChat: (chatId) => resolveAdminChatId(loadAccess(), loadCompanionConfig(stateDir), null) === chatId,
  }
  const handExecutor = makeHandReplyExecutor(replyCore, {
    hub: cliEvents,
    notifyBrain: async (text) => {
      const link = forwarder?.brain()
      if (!link || !a2a) throw new Error('no brain to notify')
      const r = await a2a.client.send({ url: `${link.url}/a2a/notify`, bearer: link.key, body: { agent_id: boot.selfId, text } })
      if (!r.ok) throw new Error(r.error ?? `http_${r.http_status ?? '?'}`)
    },
    log: (t, l) => log(t, l),
  })
  // 两条路共用校验、登记和待批码。只认接入处验过的身份，报文里自称是谁不算。
  type Origin = { id: string; name: string }
  // 登记处按会话号存，同号的另一只手不能换掉卡片内容或收掉原来的卡。
  const accepts = (agent: Origin, sessionId: string) => {
    const row = cliSessionStore.get(sessionId)
    return row ? row.origin_agent === agent.id : follow.ownsUnregistered(agent.id, sessionId)
  }
  const incoming = (via: 'yi' | 'a2a') => ({
    onEvent: async (agent: Origin, raw: unknown) => {
      const parsed = CliEventRequest.safeParse(raw)
      if (!parsed.success || !accepts(agent, parsed.data.session_id)) return { ok: false, error: 'invalid_body' }
      const ev: CliEvent | null = follow.relabel<CliEvent>({ ...parsed.data, origin_agent: agent.id, machine: parsed.data.machine || agent.name })
      if (!ev) return { ok: false, error: 'invalid_body' }
      if (ev.kind === 'stop' || ev.kind === 'prompt' || ev.kind === 'session_end') {
        cliPermissions.expireSession(ev.session_id, `${via}:${agent.id}`)
      }
      return { ok: true, action: cliEvents.ingest(ev) }
    },
    onPermissionOpen: async (agent: Origin, raw: unknown) => {
      const parsed = CliPermissionRequest.safeParse(raw)
      if (!parsed.success || !accepts(agent, parsed.data.session_id)) return { error: 'invalid_body' }
      const req: CliPermissionRequestT = { ...parsed.data, origin_agent: agent.id, machine: parsed.data.machine || agent.name }
      // 判在场要等一下。先登记来源，即使没带终端位置，同时到的另一只手也不能抢同一个会话号。
      const shown = follow.relabel(req)
      if (!shown) return { error: 'invalid_body' }
      cliSessionStore.touch(shown, Date.now())
      return cliPermissions.open(req, { forwarded: true, owner: `${via}:${agent.id}` })
    },
    onPermissionWait: async (agent: Origin, hash: string, waitMs: number, abandon = false) => {
      // 那头不等了(多半是主人回到那台电脑前了)⇒ 手机和微信上的卡马上收掉。只能收自己开的那张,也只能收、不能拍板。
      if (abandon) cliPermissions.expire(hash, `${via}:${agent.id}`)
      return { hash, status: await cliPermissions.wait(hash, waitMs, `${via}:${agent.id}`) }
    },
  })
  boot.a2aServer?.setCliHandlers({
    ...incoming('a2a'),
    onReply: async (_agent, req) => handExecutor(req),
  })
  const fromHand = incoming('yi')
  const origin = (id: string) => ({ id, name: boot.agentConfig?.yi_hands?.find(h => h.handId === id)?.name || id })
  boot.yiHub?.setCliHandlers({
    onEvent: (id, raw) => fromHand.onEvent(origin(id), raw),
    onSync: async (id, raw) => follow.apply(id, raw),
    onProjectMemory: (id, raw) => follow.projectMemory(id, raw),
    async onPermission(id, raw) {
      if (!raw || typeof raw !== 'object' || !('hash' in raw)) return fromHand.onPermissionOpen(origin(id), raw)
      const poll = CliPermissionPoll.safeParse(raw)
      if (!poll.success) return { error: 'invalid_body' }
      const { hash, wait_ms = 0, abandon } = poll.data
      const { status } = await fromHand.onPermissionWait(origin(id), hash, Math.min(wait_ms, CLI_PERMISSION_POLL_CAP_MS), abandon === '1')
      return { hash, status: status === 'timeout' || status === 'undelivered' ? 'unknown' : status }
    },
  })
  // 「今天」一眼看完(2026-10-14):终端登记处 + 一起做,过去 24 小时。微信「日报」、GET /v1/overseer/today、
  // 手机 /m/api/today 读同一个函数。工作台在下面才建 ⇒ 晚绑定(调用时它早已就绪)。只读,只在被问时算。
  const overseerToday = makeOverseerTodaySource({
    terminal: () => cliSessionViews({ includeEnded: true, limit: TODAY_TERMINAL_LIMIT }),
    workbench: () => d.workbench(),
    ccDecided: (since) => ({ ...permissionDecisions.countsSince(since), recent: permissionDecisions.since(since, 20), rulesAdded: permissionDecisions.rulesAddedSince(since) }),
    jobs: (since) => d.jobsSince(since),
    localMachine: osHostname(),
    log: (t, l) => log(t, l),
  })
  // 接上终端里的 Claude Code / Codex(2026-10-14):「CC 现在怎么样」那一行 + 桌面「接上」/「修复」的路由。
  // 只在主人点了确认时写 hook 配置,绝不自动装。
  const terminalHooks = makeTerminalHooksService({ deps: defaultTerminalHooksDeps, sessions: () => cliEvents.list({ includeEnded: true, limit: 500 }) })
  // 微信「终端」「看 码」「@码 …」「y 码」(命令表里 'cli' 那一项,owner-commands 按优先级排进去)。
  const command = makeCliReplyHandler({
    executionConflict, reserveExecution,
    hub: cliEvents,
    isOwner: d.isOwner,
    sendMessage: scopedSend((c: string, t: string) => ilink.sendMessage(c, t)),
    sharePage: async (title, md, chatId) => (await ilink.sharePage(title, md, { chat_id: chatId })).url,
    holdBusy: (l) => boot.holdBusy(l),
    log: (t, l) => log(t, l),
    dangerously,
    networkGate: d.networkGate,
    liveWindow, startCwd, steps: terminalSteps,
    localMachine: osHostname(),
    listSessions: () => cliSessionViews({ limit: 50 }),
    today: overseerToday,
    ...(a2a ? { remote: makeRemoteReply({ registry: a2a.registry, client: a2a.client, selfId: boot.selfId }) } : {}),
  })
  // 手机拍板 / 说一句:拍板与微信「y/n 码」、桌宠权限卡同一份待批;说一句与微信「@码」同一个 core。
  const phoneActions = makeCliPhoneActions({
    recordReference:(sessionId,text)=>{
      const owner=loadCompanionConfig(stateDir).default_chat_id,matter=matterStore.findBySurface('cli',sessionId)
      if(!owner||!matter||matter.ownerChatId!==owner)return
      db.transaction(()=>{
        if(db.query('SELECT 1 FROM conversation_work_references WHERE chat_id=? AND matter_id=?').get(owner,matter.id))return
        const id=`terminal:${conversationReferenceId()}`
        makeMessagesStore(db).appendSync!({id,chatId:owner,ts:new Date().toISOString(),direction:'in',kind:'text',text,source:'phone'})
        db.query('INSERT INTO conversation_work_references VALUES(?,?,?)').run(owner,matter.id,id)
      })()
    },
    exactSession: cliSessionStore.get, helpers: makeHelpers(),
    ...(d.transcriptRoots ? { transcriptOf: s => findTranscript(s, d.transcriptRoots!) } : {}),
    reopen: s => {
      const path = d.transcriptRoots ? findTranscript(s, d.transcriptRoots) : s.transcript_path
      if (d.transcriptRoots && !path && s.source !== 'cursor') return { ok: false, error: 'cli_session_gone' }
      const session = path ? { ...s, transcript_path: path } : s
      // 两家都要在原来的文件夹里才接得回去
      const cwd = (s.source === 'claude' && startCwd(session)) || s.cwd
      return cwd && existsSync(cwd) ? { ok: true, session } : { ok: false, error: 'cli_folder_gone' }
    },
    hub: cliEvents, relay: cliPermissions, core: replyCore, localMachine: osHostname(), log: (t, l) => log(t, l), liveIds: () => liveSessionIds(), steps: terminalSteps,
    resolve: (h, dec) => d.resolvePermission(h, dec),
    pictures: staged => () => {
      const bench = d.workbench(), ownerKey = resolveAdminChatId(loadAccess(), loadCompanionConfig(stateDir), null)
      if (!bench?.takeChatImages || !ownerKey) throw new Error('invalid_attachment')
      return keepSaidPictures(stateDir, bench.takeChatImages(staged, { ownerKey, surface: 'phone' }))
    },
    ...(boot.yiHub ? { away: makeAwaySay({ hub: boot.yiHub, mine: follow.mine }), awayImage: makeAwayImage({ hub: boot.yiHub, mine: follow.mine }) } : {}),
  })
  const awayFiles = makeAwayFiles(images => keepSaidPictures(stateDir, images))
  if (boot.agentConfig?.yi_brain) boot.yiCli?.onFile?.(awayFiles.receive)
  if (boot.agentConfig?.yi_brain) boot.yiCli?.onSay?.(makeAwaySayHandler({
    actions: phoneActions, files: awayFiles,
    // 上一句还在跑、这一句被拒了:别把上一句的收尾也撤掉
    starting: id => { if (saidFromHome.has(id)) return () => {}; saidFromHome.add(id); return () => { saidFromHome.delete(id) } },
  }))
  if (boot.agentConfig?.yi_brain) boot.yiCli?.onImage?.(makeAwayImageHandler({
    image: phoneActions.image!,
    ready: () => followsHome(),
    allowed: (id, key) => sendsStep(db, id, key, { machine: osHostname(), holdOf, look, kept: keptLocal.stamp }),
  }))
  /** 这条终端会话的那件事(M4c:列表行带上,App 点进 /matter/<id>);还没有 ⇒ null。 */
  const terminalMatterOf = (sessionId: string): string | null => { try { return matterStore.findBySurface('cli', sessionId)?.id ?? null } catch { return null } }
  // 手机令牌读 GET /v1/cli/sessions 的那一份(P3c-2,原 /m/api/cli/sessions 的处理器;接线原在 daemon/wiring/module.ts):
  // 登记处 50 条 + 每行那件事,再按手机口径挑字段(phone-sessions.ts)。
  const phoneSessions = (sessionId?:string, frameBudget?:number, includeUnhooked = false) => phoneCliSessionRows({
    frameBudget,
    list: () => cliEvents.list({ includeUnhooked, ...(sessionId ? { sessionId } : { limit: 50 }) }).map(v => { const m = v.unhooked ? null : terminalMatterOf(v.session_id); return m ? { ...v, matter_id: m } : v }),
    actions: phoneActions,
    executorName: (id: string) => boot.registry.namesOf(id).name,
  })
  const projectMemory = handProjectMemory ? handProjectMemory.read : localProjectMemory
  const scanPresessions = async () => {
    if (!d.transcriptRoots) return
    try {
      const sessions = await discoverPresessions({
        roots: d.transcriptRoots, registered: cliSessionStore.registeredIds(),
        log: line => log('CLI_PRESESSION', line),
      })
      cliSessionStore.discover(sessions)
    } catch { log('CLI_PRESESSION', 'scan failed') }
  }
  const sessionStart = (request: ProjectMemoryRequest) => {
    if (request.terminal) {
      // touch saves the location and clears the discovery marker in the same write.
      rememberLocation({ ...request, machine: osHostname() })
    } else {
      try { cliSessionStore.connectDiscovered(request, Date.now()) }
      catch { log('CLI_PRESESSION', 'could not mark SessionStart connected') }
    }
    return projectMemory(request)
  }
  // 小岛订的主题:行就是桌面读登记处那一份(带能不能跳回终端)。登记处的行、终端那件事的轮和步有写入就戳一下。
  const sessionTopic = makeSessionTopic<object>({
    list: () => cliEventsRoute.list({ limit: ISLAND_SESSION_LIMIT }).map(row =>
      // 放久了的不数:小岛不画它们
      islandRow(row, terminalFocus.metadata(row.session_id), row.stale || row.status === 'ended' ? 0 : phoneActions.helpersRunning?.(row.session_id))),
  })
  const topicOffs = [
    onWriteHint(db, hint => { if (hint.kind === 'cli' || hint.kind === 'matter') sessionTopic.poke() }),
    matterFeed(db).onChange(() => sessionTopic.poke()),
  ]
  own('terminal-session-topic', () => { for (const off of topicOffs) off(); sessionTopic.dispose() })
  // agy 没有钩子:每分钟读一次它的对话库,记成同样的终端事(装了 agy 的机器上才有事做)
  // 只在真机上读(main.ts 给 defaultLocalRoots);测试、沙盒没给路径 ⇒ 不读主人的真库
  const agyPath = d.transcriptRoots?.agyConversations
  const agyFollow = agyPath ? makeAgyFollow({ path: agyPath, log: matterLog, matters: matterStore, sessions: cliSessionStore, turns: terminalTurns, machine: osHostname() }) : null
  const agySweep = agyFollow && (async () => {
    try { const r = agyFollow.run(); if (r.recorded) log('AGY_FOLLOW', `recorded ${r.recorded}`) }
    catch (err) { log('AGY_FOLLOW', `failed: ${err instanceof Error ? err.message : String(err)}`) }
  })
  const routes: TerminalRoutesDeps = { sessionTopic, scanPresessions, projectMemory: sessionStart, terminalFocus, sessionPages, cliEvents: cliEventsRoute, cliPermissions: cliPermissionsRoute, terminalSay: terminalSayRoute, cliHooks: terminalHooks, overseerToday, phoneSessions, ownerActions:phoneActions, recap: id => d.places?.()?.recap?.(id) }
  return {
    followSweep,
    agySweep,
    clearFollowedProjectMemory: () => { handProjectMemory?.revoke() },
    focusMetadata: (id: string) => terminalFocus.metadata(id),
    cliEvents, cliPermissions, replyCore, permissionDecisions, permissionGate, cliSessionViews, terminalSay,
    participationConflict:(path:string)=>participations.conflicts(path),
    legacyClaims, executionConflict, reserveExecution, liveWindow, startCwd, overseerToday, terminalHooks,
    command, phoneActions, routes, scanPresessions,
    terminalMatterOf,
    participation(api:Pick<InternalApiLifecycle,'mintSessionToken'|'invalidateSession'|'baseUrl'>){
      const credentials=terminalCredentials(stateDir,db,api)
      sweepCredentials=credentials.sweep
      return {
        resolve:(action:'attach'|'detach',input:unknown,owner:string)=>resolveTerminalParticipation(db,action,input,owner),
        owner:()=>resolveAdminChatId(loadAccess(),loadCompanionConfig(stateDir),null),
        approved:(tool:string,input:unknown,caller:import('../../adapters/workbench/matter-plan-input').PlanCaller)=>d.workbench()?.matterApprovalStatus?.(tool,input,caller)??false,
        consume:(tool:string,input:unknown,caller:import('../../adapters/workbench/matter-plan-input').PlanCaller)=>{d.workbench()?.matterApprovalConsume?.(tool,input,caller)},
        attach:(sessionId:string,matterId:string,owner:string)=>{
          const session=readCliSession(db,sessionId)
          if(!session||!d.workbench()||d.workbench()!.conflictsExternal(session.cwd,session.source,session.session_id))throw Error('workbench_busy')
          const p=participations.attach(sessionId,matterId,owner)
          try{
            const token=api.mintSessionToken('trusted',terminalParticipationKey(p),{routeAllow:new Set(['GET /v1/matter/notes','POST /v1/matter/note'])})
            const result=credentials.issue(p,token,matterStore.get(matterId)!.title)
            matterLog.touch(matterId)
            return result
          }
          catch(error){participations.detach(p.id,'mint_failed');throw error}
        },
        detach:(id:string,owner:string)=>{
          const p=db.query<{matterId:string},[string]>('SELECT matter_id AS matterId FROM terminal_participations WHERE id=?').get(id)
          const row=p&&participations.list(p.matterId).find(p=>p.id===id)
          if(!row||!db.query('SELECT 1 FROM matters WHERE id=? AND owner_chat_id=?').get(row.matterId,owner))throw Error('forbidden')
          const changed=participations.detach(id)
          api.invalidateSession(terminalParticipationKey(row))
          credentials.remove(id)
          return changed
        },
      }
    },
  }
}
