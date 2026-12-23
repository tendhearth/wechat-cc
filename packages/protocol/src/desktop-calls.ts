/**
 * desktop-calls.ts —— 桌面(`/v1/*`)的类型化客户端(架构终态 F5):一张表 `DESKTOP_CALLS`,`命名空间.方法 → 路由键`
 * 外加查询参数 / 正文的类型。路由键只能是路由表(`routes.ts` 的 `ROUTES`)里登记过的 `/v1` 那半 —— 写错一个字编译就不过。
 *
 * 和手机那份(`phone-calls.ts`)共用 `calls.ts` 的拼法与传输接口。不同的是桌面的 webview 引不到这个包:
 * `bun run gen:routes` 把这张表写成 `apps/desktop/src/generated/daemon-calls.js`(纯数据,`命名空间.方法 → 路由键`
 * 外加两份宿主代理的名单),桌面的 `apps/desktop/src/daemon-client.js` 照 `calls.ts` 拼请求。
 * 守卫:`scripts/route-registry.guard.test.ts` 盯生成物与这张表一致,`scripts/client-paths.guard.test.ts` 盯桌面源码里
 * 一条手写的 `/v1/…` 都没有、两边拼出来的路径逐字一样。
 *
 * 返回形状桌面还没用上(`desktop-api.ts` 的 `RESPONSE_SCHEMAS` 键是 string,推不出来),`makeDesktopApi` 先回 unknown。
 * 桌面加一条调用 = 在这里加一行,跑 `bun run gen:routes`。
 */
import type { StandingGoalDefinition, StandingGoalAction } from './standing-goals'
import type { LabsRequestT, PlaceMapPinRequestT } from './places'
import type { CliActivityQuery } from './api'
import type { NotebookPageQueryT, NotebookPaperT } from './notebook'
import type { DeclaredRouteKey } from './routes'
import type { CalendarEnabledRequestT, SetupPermissionsRequestRequestT } from './desktop-api'
import { callSpec, makeApi, t, type CallArgs, type CallRequest, type CallSpec } from './calls'

/** 路由表里 `/v1` 那半的键。 */
export type DesktopRouteKey = Extract<DeclaredRouteKey, `${string} /v1/${string}`>

function call<K extends DesktopRouteKey, Q = void, B = void>(key: K, types?: { query?: Q; body?: B }): CallSpec<K, Q, B> {
  return callSpec(key, types)
}

type Body = Record<string, unknown>
const body = () => ({ body: t<Body>() })

export const DESKTOP_CALLS = {
  model: {
    get: call('GET /v1/model', { query: t<{ catalog?: '1'; scope?: 'owner'; status?: '1'; provider?: string }>() }),
    set: call('POST /v1/model', { query: t<{ settings: '1' }>(), body: t<{ provider: string; model: string | null; scope?: 'conversation' | 'owner-provider' | 'provider'; chatId?: string }>() }),
  },
  standingGoals: {
    list: call('GET /v1/standing-goals', {query:t<{cursor?:number; projectId?:string; state?:string}>()}),
    read: call('GET /v1/standing-goal', {query:t<{id:number;requestId?:string}|{matterId:string}>()}),
    create: call('POST /v1/standing-goal/create', {body:t<{requestId:string; original:string; definition:StandingGoalDefinition; projectId:string}>()}),
    update: call('POST /v1/standing-goal/update', {body:t<{id:number; expectedVersion:number; requestId:string; patch:Partial<StandingGoalDefinition>}>()}),
    control: call('POST /v1/standing-goal/control', {body:t<{id:number; expectedVersion:number; requestId:string; action:StandingGoalAction; roundRequestId?:string; writerExited?:boolean; fingerprint?:string}>()}),
  },
  roster: { get: call('GET /v1/roster') },
  account: {
    status: call('GET /v1/account'),
    login: call('POST /v1/account/login'),
    cancel: call('POST /v1/account/login/cancel'),
    logout: call('POST /v1/account/logout'),
    join: call('POST /v1/account/join'),
    phoneJoins: call('GET /v1/account/phone-joins'),
    resolvePhoneJoin: call('POST /v1/account/phone-joins/resolve'),
  },
  calendar: {
    status: call('GET /v1/calendar/status'),
    setEnabled: call('POST /v1/calendar/enabled', { body: t<CalendarEnabledRequestT>() }),
  },
  terminal: {
    search: call('GET /v1/terminal/search', { query: t<{ q: string; limit?: number }>() }),
  },
  places: {
    get: call('GET /v1/places'),
    recapSettings: call('GET /v1/settings/recap'),
    setRecap: call('POST /v1/settings/recap', { body: t<{ recap: boolean }>() }),
    labs: call('POST /v1/labs', { body: t<LabsRequestT>() }),
    map: call('GET /v1/places/map', { query: t<{ key: string; outline?: '1' }>() }),
    mapOutline: call('POST /v1/places/map/outline', { body: t<{ key: string }>() }),
    mapPin: call('POST /v1/places/map/pin', { body: t<PlaceMapPinRequestT>() }),
    move: call('POST /v1/places/move', { body: t<{ key: string; to: number }>() }),
    hide: call('POST /v1/places/hide', { body: t<{ key: string; hidden: boolean }>() }),
    seen: call('POST /v1/places/seen', { body: t<{ key: string }>() }),
    answer: call('POST /v1/places/answer', { body: t<{ id: number; answer: 'yes' | 'yes_rename' | 'no' | 'later' }>() }),
  },
  checkup: {
    get:call('GET /v1/checkup'),
    estimate:call('POST /v1/checkup/estimate',body()),
    run:call('POST /v1/checkup/run',body()),
    cancel:call('POST /v1/checkup/cancel',body()),
    settings:call('POST /v1/checkup/settings',body()),
  },
  notebook: {
    get: call('GET /v1/notebook', { query: t<NotebookPageQueryT>() }),
    unseen: call('GET /v1/notebook/unseen', {}),
    deletions: call('GET /v1/notebook/deletions', { query: t<{ after: number }>() }),
    seen: call('POST /v1/notebook/seen', { body: t<{ ids: string[] }>() }),
    write: call('POST /v1/notebook/write', { body: t<{ body: string; clientId: string }>() }),
    delete: call('POST /v1/notebook/delete', { body: t<{ id: string }>() }),
    strike: call('POST /v1/notebook/strike', { body: t<{ id: string; struck: boolean }>() }),
    paper: call('POST /v1/notebook/paper', { body: t<{ paper: NotebookPaperT }>() }),
  },
  permissions: {
    pending: call('GET /v1/permissions/pending'),
    // 设置时的系统权限(屏幕录制 / 文件夹):读状态、叫 daemon 弹授权框
    setup: call('GET /v1/permissions'),
    request: call('POST /v1/permissions/request', { body: t<SetupPermissionsRequestRequestT>() }),
  },
  conversation: {
    events: call('GET /v1/matter/owner-chat/events', {query:t<{since?:number}>()}),
    stop: call('POST /v1/matter/owner-chat/stop', {body:t<{turnId:string}>()}),
    setMode: call('POST /v1/conversation/set-mode', body()),
    window: call('GET /v1/matter/owner-chat/window', { query: t<{ anchor?: string; before?: string; after?: string; q?: string; limit?: number }>() }),
    work: call('GET /v1/matter/owner-chat/work',{query:t<{cursor?:string;limit?:number}>()}),
  },
  protocol: { capabilities: call('GET /v1/protocol/capabilities') },
  topics: {
    rename: call('POST /v1/memory/topics/rename', { body: t<{ id: string; title: string }>() }),
    merge: call('POST /v1/memory/topics/merge', { body: t<{ id: string; into: string }>() }),
    delete: call('POST /v1/memory/topics/delete', { body: t<{ id: string }>() }),
    wrong: call('POST /v1/memory/topics/entry/wrong', { body: t<{ id: string }>() }),
    unmerge: call('POST /v1/memory/topics/unmerge', { body: t<{ id: number }>() }),
    moveFolder: call('POST /v1/memory/topics/folder/move', { body: t<{ id: string; root: string; to: string }>() }),
    list: call('GET /v1/memory/topics', { query: t<{ view?: 'recent' | 'all'; q?: string; limit?: number; cursor?: string }>() }),
    detail: call('GET /v1/memory/topics/detail', { query: t<{ id: string; section?: 'entries' | 'matters' | 'messages'; cursor?: string; limit?: number }>() }),
    open: call('POST /v1/memory/topics/open', { body: t<{ id: string; requestId: string }>() }),
    subscribe: call('GET /v1/subscribe/topics', { query: t<{ since?: string; wait_ms?: number }>() }),
  },
  access: { list: call('GET /v1/access/list') },
  avatar: {
    info: call('GET /v1/avatar/info', { query: t<{ key: string }>() }),
    set: call('POST /v1/avatar/set', body()),
    remove: call('POST /v1/avatar/remove', body()),
  },
  a2a: {
    list: call('GET /v1/a2a/list'),
    info: call('GET /v1/a2a/info'),
    activity: call('GET /v1/a2a/activity', { query: t<{ agent_id: string; limit: number }>() }),
    preview: call('POST /v1/a2a/preview', body()),
    install: call('POST /v1/a2a/install', body()),
    remove: call('POST /v1/a2a/remove', body()),
    pause: call('POST /v1/a2a/pause', body()),
    test: call('POST /v1/a2a/test', body()),
  },
  atelier: {
    modelStatus: call('GET /v1/atelier/model-status'),
    share: call('POST /v1/atelier/share', body()),
    works: call('GET /v1/atelier/works', { query: t<{ limit: number }>() }),
  },
  cli: {
    detach:call('POST /v1/cli/detach',{body:t<{participationId:string}>()}),
    stop:call('POST /v1/cli/session-stop',{body:t<{session_id:string;run_id:string;confirmed:true}>()}),
    activity:call('GET /v1/cli/activity',{query:t<CliActivityQuery>()}),
    sessionSay:call('POST /v1/cli/session-say',body()),
    decide:call('POST /v1/cli/decide',body()),
    hooksInstall: call('POST /v1/cli/hooks/install', body()),
    focus: call('POST /v1/cli/focus', { body: t<{ session_id: string }>() }),
    sessions: call('GET /v1/cli/sessions', { query: t<{ limit?: number; owner?:1; session_id?:string; unhooked?:'1' }>() }),
  },
  companion: {
    presence: call('GET /v1/companion/presence'),
    status: call('GET /v1/companion/status'),
    thoughts: call('GET /v1/companion/thoughts'),
  },
  connections: { get: call('GET /v1/connections') },
  hands: { setOwn: call('POST /v1/hands/own', { body: t<{ id: string; active: boolean }>() }) },

  conversations: { list: call('GET /v1/conversations/list') },
  dialogue: {
    timeline: call('GET /v1/dialogue/timeline', { query: t<{ chat_id: string; limit: number; before?: string }>() }),
    threads: call('GET /v1/dialogue/threads', { query: t<{ chat_id: string; facet: string; include_private?: number }>() }),
    thread: call('GET /v1/dialogue/thread', { query: t<{ id: string }>() }),
    search: call('GET /v1/dialogue/search', { query: t<{ chat_id: string; q: string }>() }),
    unlock: call('POST /v1/dialogue/unlock', body()),
  },
  events: { list: call('GET /v1/events/list', { query: t<{ chat_id: string; limit: number }>() }) },
  health: {
    get: call('GET /v1/health'),
    incidents: call('GET /v1/health/incidents'),
  },
  journal: {
    list: call('GET /v1/journal', { query: t<{ limit: number }>() }),
    favorite: call('POST /v1/journal/favorite', body()),
    postcards: call('GET /v1/journal/postcards', { query: t<{ limit: number; offset: number; favorites: string }>() }),
    remove: call('POST /v1/journal/remove', body()),
    seen: call('POST /v1/journal/seen'),
    status: call('POST /v1/journal/status', body()),
  },
  knowledge: {
    findFacts: call('POST /v1/knowledge/facts/find_facts', body()),
    setFactStatus: call('POST /v1/knowledge/facts/set_fact_status', body()),
    topContacts: call('POST /v1/knowledge/graph/top_contacts', body()),
  },
  license: {
    status: call('GET /v1/license/status'),
    activate: call('POST /v1/license/activate', body()),
    deactivate: call('POST /v1/license/deactivate'),
  },
  llm: {
    health: call('GET /v1/llm/health', { query: t<{ fresh?: number; scope?: string; provider?: string }>() }),
    setup: call('GET /v1/llm/setup'),
    keys: call('POST /v1/llm/keys', body()),
  },
  matter: {
    permissionScript:call('GET /v1/matter/permission-script',{query:t<{id:string;requestId:string;path:string;sha256:string;offset:number}>()}),
    get:call('GET /v1/matter',{query:t<{id:string}>()}),
    seen: call('POST /v1/matter/seen', { body: t<{ id: string; surface?: 'desktop' }>() }),
    ownerChatFile: call('GET /v1/matter/owner-chat/file', { query: t<{ id:string; i:number; offset:number; sha256?:string; size?:number }>() }),
    ownerChat: call('GET /v1/matter/owner-chat'),
    ownerChatSearch: call('GET /v1/matter/owner-chat/search', { query: t<{ q: string; limit: number }>() }),
  },
  memory: {
    edit: call('POST /v1/memory/edit', body()),
    retractions: call('GET /v1/memory/retractions'),
    restore: call('POST /v1/memory/retractions/restore', body()),
    file: call('GET /v1/memory/file', { query: t<{ user_id: string; path: string }>() }),
    fileWrite: call('POST /v1/memory/file/write', body()),
    files: call('GET /v1/memory/files'),
    profile: call('GET /v1/memory/profile', { query: t<{ chat_id: string }>() }),
    profileStatus: call('GET /v1/memory/profile/status', { query: t<{ chat_id: string }>() }),
    projects: call('GET /v1/memory/projects'),
    view: call('POST /v1/memory/view', body()),
    portrait: call('GET /v1/memory/portrait'),
    portraitGenerate: call('POST /v1/memory/portrait/generate', body()),
    profileGenerate: call('POST /v1/memory/profile/generate', body()),
    source: call('GET /v1/memory/source', { query: t<URLSearchParams>() }),
    sourceReview: call('POST /v1/memory/source/review', body()),
    synthesize: call('POST /v1/memory/synthesize'),
  },
  milestones: { list: call('GET /v1/milestones/list', { query: t<{ chat_id: string }>() }) },
  net: { probe: call('POST /v1/net/probe', body()) },
  observations: {
    list: call('GET /v1/observations/list', { query: t<{ chat_id: string }>() }),
    archive: call('POST /v1/observations/archive', body()),
  },
  pair: {
    accept: call('POST /v1/pair/accept', body()),
    start: call('POST /v1/pair/start'),
  },
  penpal: {
    channels: call('GET /v1/penpal/channels'),
    letters: call('GET /v1/penpal/letters', { query: t<{ channel_id: string }>() }),
    send: call('POST /v1/penpal/letters', body()),
    read: call('POST /v1/penpal/letters/read', body()),
    resend: call('POST /v1/penpal/letters/resend', body()),
  },
  phone: {
    devices: call('GET /v1/phone/devices'),
    link: call('POST /v1/phone/link', body()),
    enableRelay: call('POST /v1/phone/enable-relay'),
  },
  plugins: {
    list: call('GET /v1/plugins/list'),
    registry: call('GET /v1/plugins/registry'),
    toggle: call('POST /v1/plugins/toggle', body()),
    install: call('POST /v1/plugins/install', body()),
    upgrade: call('POST /v1/plugins/upgrade', body()),
  },
  sessions: {
    projects: call('GET /v1/sessions/projects', { query: t<{ chat?: string }>() }),
    chats: call('GET /v1/sessions/chats'),
    delete: call('POST /v1/sessions/delete', body()),
  },
  reminders: { schedule: call('POST /v1/reminders/schedule', body()) },
  social: {
    enable: call('POST /v1/social/enable', body()),
    inbound: call('GET /v1/social/inbound'),
    setInbound: call('POST /v1/social/inbound', body()),
    introAccept: call('POST /v1/social/intro/accept', body()),
    introDecline: call('POST /v1/social/intro/decline', body()),
    introOffers: call('GET /v1/social/intro/offers'),
    introRequest: call('POST /v1/social/intro/request', body()),
    relationships: call('GET /v1/social/relationships'),
    visit: call('POST /v1/social/visit', body()),
    wish: call('POST /v1/social/wish', body()),
    wishCancel: call('POST /v1/social/wish/cancel', body()),
    wishSend: call('POST /v1/social/wish/send', body()),
    wishes: call('GET /v1/social/wishes'),
  },
  // 桌宠订的 presence 主题(S5):since=<cursor>&wait_ms= 长轮询,和一起做详情同一种传输。
  // 小岛订的终端会话主题(2026-12-14):同一种传输,行是终端会话登记处桌面口径的那一份。
  subscribe: {
    presence: call('GET /v1/subscribe/presence', { query: t<{ since?: number; wait_ms?: number }>() }),
    terminal: call('GET /v1/subscribe/terminal', { query: t<{ since?: number; wait_ms?: number }>() }),
  },
  // 一件事上的动作(停下、批准、回答、成果、交给另一位、工作区、撤掉 / 回到某一轮、改动与审阅、交办与回执)P3e-3 起调 /v1/matter/*
  // (同一个处理器;旧的 /v1/workbench/* 是 daemon 那边的别名,给还装着上一版的 .app)。方法名不变,桌面代码不用改。
  workbench: {
    list: call('GET /v1/workbench', { query: t<URLSearchParams | { limit: number }>() }),
    answer: call('POST /v1/matter/answer', body()),
    approve: call('POST /v1/workbench/approve', body()),
    archive: call('POST /v1/workbench/archive', body()),
    artifact: call('GET /v1/matter/artifact', { query: t<{ id: string; artifactId: string }>() }),
    attachment: call('GET /v1/workbench/attachment', { query: t<{ taskId: string; id: string }>() }),
    uploadAttachment: call('POST /v1/workbench/attachment', body()),
    attention: call('GET /v1/workbench/attention'),
    cancel: call('POST /v1/matter/stop', body()),
    continue: call('POST /v1/workbench/continue', body()),
    create: call('POST /v1/workbench/create', body()),
    createEntry: call('POST /v1/matter/create', body()),
    discardAttachment: call('POST /v1/workbench/discard-attachment', body()),
    entryOptions: call('GET /v1/workbench/entry-options'),
    entryReceipt: call('GET /v1/matter/create-receipt', { query: t<{ requestId: string }>() }),
    handoff: call('POST /v1/workbench/handoff', body()),
    handoffStatus: call('GET /v1/workbench/handoff', { query: t<{ taskId: string; handoffId: string }>() }),
    handoffPreview: call('POST /v1/workbench/handoff-preview', body()),
    import: call('POST /v1/workbench/import', body()),
    input: call('POST /v1/workbench/input', body()),
    models: call('GET /v1/workbench/models', { query: t<URLSearchParams>() }),
    permission: call('POST /v1/matter/permission', body()),
    prepareContinuation: call('POST /v1/workbench/prepare-continuation', body()),
    prepareResume: call('POST /v1/workbench/prepare-resume', body()),
    project: call('POST /v1/workbench/project', body()),
    quotaHandoff: call('POST /v1/matter/handoff', body()),
    review: call('GET /v1/matter/changes', { query: t<{ id: string }>() }),
    reviewComment: call('POST /v1/matter/review-comment', body()),
    reviewCommentsSend: call('POST /v1/matter/review-comments-send', body()),
    reviewHunk: call('POST /v1/workbench/review-hunk', body()),
    reviewMark: call('POST /v1/matter/review-mark', body()),
    reviewReturn: call('POST /v1/matter/review-return', body()),
    reviewRevert: call('POST /v1/workbench/review-revert', body()),
    rewind: call('POST /v1/matter/rewind', body()),
    rewindPreview: call('GET /v1/matter/rewind', { query: t<{ id: string; artifactId: string; to: string }>() }),
    rewindResolve: call('POST /v1/workbench/rewind-resolve', body()),
    scriptApprove: call('POST /v1/workbench/script-approve', body()),
    session: call('GET /v1/workbench/session', { query: t<URLSearchParams>() }),
    sessions: call('GET /v1/workbench/sessions', { query: t<URLSearchParams>() }),
    task: call('GET /v1/workbench/task', { query: t<{ id: string; since?: number; since_cursor?: number; wait_ms?: number }>() }),
    unattendedAck: call('POST /v1/workbench/unattended-ack'),
    withdrawInput: call('POST /v1/workbench/withdraw-input', body()),
    worktree: call('POST /v1/matter/worktree', body()),
    writerExited: call('POST /v1/workbench/writer-exited', body()),
  },
} as const

export type DesktopCallRequest = CallRequest<DesktopRouteKey>
export type DesktopTransport = (req: DesktopCallRequest) => Promise<unknown>
export type DesktopCallFn<S> = Record<string, never> extends CallArgs<S>
  ? (args?: CallArgs<S>) => Promise<unknown>
  : (args: CallArgs<S>) => Promise<unknown>
type Calls = typeof DESKTOP_CALLS
export type DesktopApi = { readonly [NS in keyof Calls]: { readonly [M in keyof Calls[NS]]: DesktopCallFn<Calls[NS][M]> } }

/** 类型化客户端:`api.workbench.task({ query: { id } })` …,底下是可换的传输。 */
export function makeDesktopApi(send: DesktopTransport): DesktopApi {
  return makeApi(DESKTOP_CALLS, send as (req: CallRequest) => Promise<unknown>) as DesktopApi
}
