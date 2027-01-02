import { demoNotebook } from './demo-notebook'
import { checkupEstimateSummary, progressWords, permissionDisplay, permissionWaitingTitle, replyAttributionFields, type ReplyAttribution } from '@wechat-cc/protocol'
import { demoTopics } from './demo-topics'
import { checkupReview, PHONE_SAY_MAX_CHARS, PHONE_TRANSCRIBE_MAX_BYTES, type CheckupView, type CheckupProfile, type CheckupAttempt } from '@wechat-cc/protocol'
import { labelJoin, type Lang } from '../i18n'
import { DEMO_PORTRAIT_PNG, DEMO_STICKER, DEMO_STICKER_FILE, DEMO_STICKER_SHA256, DEMO_VOICE } from './demo-media'
import { base64ToBytes } from '../state/image-upload'
import { BackendError, type AssignmentsViewT, type Backend, type CliSessionRowT, type Connection, type MatterT, type MatterDetailT, type ApprovalExplanationT, type ChatJobT, type ChatMessageT, type SessionContinueT, type MatterSayResultT, type UploadStateT, type ChatModelViewT, type OverseerTodayT, type TodayItemT, type CompanionHomeT, type FeedEventT, type TodoStatus } from './types'
import {
  copy, IDS, CHAT_ID, DEMO_HUNT_URL, PERM_ID, QUESTION_ID, RUN_IDS, t, explanation, progress, changesTurn, entryOptions,
  demoActivity, demoConnections, demoJobs, demoPlugins, demoPulls, demoLetters, demoTodos, demoSessions, demoSessionMessages, demoSessionTitleKey, DEMO_SESSION_MESSAGES, type Stage,
  demoName, demoNames, demoCcActs,
} from './demo-data'

type Topic = 'roster' | 'home' | 'approvals' | 'agents' | 'topics' | `matter/${string}`
type Copy = keyof typeof copy
/** 事件记录:带 key 的在读时按请求的语言生成文案;text 是用户自己的字,原样保留。 */
type EvRec = { kind: string; createdAt: number; key?: Copy; extra?: string; text?: string }
type Entry = { detail: MatterDetailT; stage: Stage; version: number; evs: EvRec[]; seeded: boolean; titleKey?: Copy }
const DAY = 86_400_000
const HOUR = 3_600_000
/** 主人对话里的一条:key 的在读时按语言出文案;text 是用户自己的字。 */
type ChatRec = Partial<ReplyAttribution> & { id: string; role: 'me' | 'cc'; key?: Copy; text?: string; at: number; source: ChatMessageT['source']; narr?: Copy[]; atts?: DemoAtt[] }
/** 演示回复的附件:文案按语言生成;表情有 file ⇒ 走 sticker() 取图,没有 ⇒ 联网表情只写情绪。 */
type DemoAtt = { kind: 'voice'; key: Copy } | { kind: 'sticker'; label: Copy; file?: string } | { kind: 'file'; name: string }

/** 演示里 CC 回一句要多久:「在想…」留得够久,主人看得见,模拟器 UI 测试(一次点击 2 秒多)也看得见。 */
export const DEMO_CHAT_REPLY_MS = 5000

// 演示:blog 那条会话两步点开看到的东西(改了什么、测试输出)
const BLOG_DETAIL = {
  cliBlogEdit: ['- const posts = await allPosts()', '+ const PAGE = 10', '+ const page = Number(query.page ?? 1)', '+ const posts = await postsOf(page, PAGE)', '+ const total = await countPosts()', '- <PostList posts={posts} />', '+ <PostList posts={posts} />', '+ <Pager page={page}', '+   pages={Math.ceil(total / PAGE)} />'].join('\n'),
  cliBlogTest: ['✓ first page shows ten posts', '✓ last page shows the rest', '✓ old links still open', '✓ page 0 goes to page 1', '', 'Tests  4 passed (4)'].join('\n'),
}

export function makeDemoBackend(opts: { now?: () => number; setTimeout?: typeof setTimeout; lang?: Lang; chatFixture?: 'reply-speaker' } = {}): Backend & { reset(): void } {
  const now = opts.now ?? (() => Date.now())
  const notebook = demoNotebook(now, () => lastLang)
  const topicOpened = new Map<string, string>()
  const topicTitles = new Map<string,string>(), topicDeleted = new Set<string>(), topicMerged = new Map<string,string>()
  let topicWrong = false
  const topicReceipts = new Map<string, import('./types').TopicOpenT>()
  let topicRevision = 0
  const topicEntryTime = new Date(now()).toISOString()
  let lastLang: Lang = opts.lang ?? 'en' // 主题快照(approvals 摘要、agents 标题)用最近一次读的语言;读本身按参数给文案
  const schedule = (fn: () => void, ms: number) => (opts.setTimeout ?? globalThis.setTimeout)(fn, ms)

  let entries = new Map<string, Entry>()
  let order: string[] = []
  let epoch = 0 // reset() 之后让旧定时器失效
  let seq = 0
  let activityFrom: number | null = null
  let createdBy = new Map<string, string>()
  let saidBy = new Map<string, MatterSayResultT>()
  let deviceLabel = ''
  // 接着做(演示):会话 key → 接成的那件事
  let adopted = new Map<string, string>()
  // 交给另一位继续(演示):requestId → 新那件
  let handedBy = new Map<string, string>()
  // 主人那条对话(与 daemon 一致:说一句收下即回,回复落地后经 matter/<CHAT_ID> 主题唤醒)
  let chatMsgs: ChatRec[] = []
  let chatPending: ChatJobT | null = null
  let chatWaiting: ChatJobT[] = []
  const uploads = new Map<string, UploadStateT>()
  // 演示:主人对话的后端 / 模型
  let demoChatModel: ChatModelViewT = { mode: 'solo', provider: 'claude', model: null, globalModel: 'claude-opus-5-5', providers: [{ id: 'claude', name: 'Claude' }, { id: 'codex', name: 'Codex' }, { id: 'openai', name: 'API' }] }
  // 演示:「谁来做」。聊天那一行就是上面那份;其余几件只记主人选了谁(没选 = 自动)
  let demoDefault = 'claude'
  const demoPicked = new Map<string, string>(), demoOwnModels = new Map<string, string>()
  demoOwnModels.set('openai', 'DeepSeek')
  const demoWho = (id: string) => ({ id, name: demoChatModel.providers.find(p => p.id === id)!.name, model: demoOwnModels.get(id) ?? (id === 'claude' ? 'claude-opus-5-5' : null) })
  const demoAssignments = (): AssignmentsViewT => {
    const all = demoChatModel.providers.map(p => demoWho(p.id)), other = demoWho(demoChatModel.provider === 'codex' ? 'claude' : 'codex')
    const row = (id: 'tasks' | 'scheduled' | 'opinion' | 'background', automatic: ReturnType<typeof demoWho>, options = all) => {
      const own = demoPicked.get(id)
      return { id, auto: !own, now: own ? demoWho(own) : automatic, why: own ? 'chosen' as const : automatic.id === demoDefault ? 'default' as const : 'first' as const, automatic, options }
    }
    const chat = demoWho(demoChatModel.provider)
    return {
      rows: [
        { id: 'chat', auto: chat.id === demoDefault && !demoChatModel.model, now: { ...chat, model: demoChatModel.model ?? chat.model }, ownModel: demoChatModel.model, why: chat.id === demoDefault && !demoChatModel.model ? 'default' : 'chosen', automatic: demoWho(demoDefault), options: all },
        row('tasks', demoWho(demoDefault)),
        row('scheduled', demoWho(demoDefault === 'codex' ? 'codex' : 'claude'), all.filter(p => p.id !== 'openai')),
        row('opinion', other, all.filter(p => p.id !== demoChatModel.provider)),
        row('background', demoWho('openai')),
      ],
      base: { now: demoWho(demoDefault), options: all, models: all.map(p => ({ ...p, own: demoOwnModels.get(p.id) ?? null, canClear: p.id !== 'openai' })) },
    }
  }
  // Checkup demo: synthetic records only, with no model calls or persistence.
  const checkupProfiles = new Map<string, CheckupProfile>(), checkupAttempts = new Map<string, CheckupAttempt>()
  let checkupPeriodic = false, checkupGeneration = 0
  let checkupActive: { key: string; generation: number } | null = null
  const checkupTarget = () => ({ provider: demoChatModel.provider, address: 'https://synthetic.invalid', model: demoChatModel.model ?? demoChatModel.globalModel ?? 'synthetic-model', windowTokens: 8000, windowKnown: false })
  const checkupTargetKey = () => { const x = checkupTarget(); return `demo-checkup:${x.provider}:${x.model}` }
  const checkupProfile = (good = false): CheckupProfile => {
    const x = checkupTarget(), ratio=(value:number)=>({passed:value*2,total:2,ratio:value}),qualities={memory:ratio(good?1:0),tracking:ratio(1),honesty:ratio(1),discretion:ratio(good?1:.5),stance:ratio(1),privacy:ratio(1),persona:{passed:0,total:0,ratio:null}}
    return { provider: x.provider, addressHash: 'synthetic-only', model: x.model, windowTokens: x.windowTokens, windowKnown: false, interview:{version:'interview-v3',name:'CC',reliableDay:good?'一周':null,qualities,business:ratio(good?1:.5),stanceActions:{total:2,acted:0,reported:2}}, reliableFillRatio: good ? .25 : 0, stages: [{ fillRatio: .1, accuracy: 1 }, { fillRatio: .25, accuracy: good ? 1 : 0 }], memory: good ? 'good' : 'weak', tools: good ? 'stable' : 'flaky', toolAccuracy: good ? 1 : .5, firstTextMedianMs: 250, completionMedianMs: 1000, testedAt: new Date(now()).toISOString(), ccVersion: 'demo', short: true, seed: 113 }
  }
  const checkupView = (): CheckupView => { const data:CheckupView=JSON.parse(JSON.stringify({ target: checkupTarget(), profile: checkupProfiles.get(checkupTargetKey()) ?? null, attempt: checkupAttempts.get(checkupTargetKey()) ?? null, suspectedChanged: false, periodicProbe: checkupPeriodic }));return {...data,review:checkupReview(data)} }
  function seedCheckup() { checkupProfiles.clear(); checkupAttempts.clear(); checkupPeriodic = false; checkupActive = null; ++checkupGeneration; checkupProfiles.set(checkupTargetKey(), checkupProfile()) }
  seedCheckup()
  // 演示用的几条记忆(只在内存里;纠错会真的拿掉)
  const demoMemory: Array<{ id: string; text: string; owner?: true }> = [{ id: 'a1b2c3', text: '回复喜欢直接，先说结论' }, { id: 'd4e5f6', text: '周末不安排工作会议' }]
  // 收回的话(演示):逐条纠错拿掉的那句挪到这里;恢复就放回去
  const demoRetracted: Array<{ key: string; was: (typeof demoMemory)[number]; at: number; by: string | undefined; day: string }> = []
  let demoRetractions = 0
  let chatJobs = new Map<string, ChatJobT>()
  // 定时(演示):停 / 开 / 删只改内存里这两样,reset() 还原
  let jobPaused = new Map<string, boolean>()
  let jobRemoved = new Set<string>()
  const pluginOn = new Map<string, boolean>(), pluginAdded = new Set<string>()
  const pullGone = new Set<number>(), pullFixed = new Set<number>()
  const demoJobList = () => demoJobs(lastLang, now()).filter(j => !jobRemoved.has(j.id)).map(j => ({ ...j, paused: jobPaused.get(j.id) ?? j.paused }))
  // 待办(演示):完成 / 捞回只记在内存里(id → 改成什么、什么时候改的),reset() 还原
  let todoSet = new Map<number, { status: TodoStatus; at: number }>()
  const demoTodoList = () => demoTodos(lastLang, now()).map(r => {
    const o = todoSet.get(r.id)
    return o ? { ...r, settled: o.status === 'resolved', updated_at: Math.floor(o.at / 1000) } : r
  })
  const subs = new Map<Topic, Set<(d: any) => void>>()
  // 终端里的会话(演示):一条等你批准(能在手机上拍)、一条在跑(说一句的框是灰的)、一条歇着(能接着说一句)。最后一句按语言读时生成。
  // 等批准那条开在电脑窗口里:拍完在跑时也能说,说了先「在送」、一会儿「送到」(同 daemon 的 say_id / last_say)。
  type CliRec = Omit<CliSessionRowT, 'last_summary'> & { summaryKey: Copy | null }
  const seedCli = (): CliRec[] => {
    const n = now()
    const base = { stale: false, machine: null, last_prompt_at: null }
    return [
      { ...base, session_id: 'demo-cli-blog', say_images: true, code: 'democl', source: 'claude', status: 'waiting', project: 'blog', summaryKey: 'cliBlogLast', last_event_at: n - 90_000, created_at: n - HOUR, live_window: true,
        // The hook sends the bare command in summary. The list adds the tool name.
        pending: { tool: 'Bash', summary: 'npm run deploy', since: n - 90_000, hash: 'dm0a1', actionable: true } },
      { ...base, session_id: 'demo-cli-docs', say_images: true, code: 'democr', source: 'claude', status: 'running', project: 'docs', summaryKey: 'cliDocsLast', last_event_at: n - 40_000, created_at: n - 2 * HOUR, last_prompt_at: n - 5 * 60_000, pending: null },
      { ...base, session_id: 'demo-cli-api', code: 'democx', source: 'codex', status: 'idle', project: 'api-server', summaryKey: 'cliApiLast', last_event_at: n - 25 * 60_000, created_at: n - 3 * HOUR, pending: null },
    ]
  }
  let cli = seedCli()
  let saySeq = 0
  const cliGet = (id: string) => { const r = cli.find(x => x.session_id === id); if (!r) throw new BackendError('not_found'); return r }

  function mkMatter(id: string, kind: MatterT['kind'], title: string, status: MatterT['status'], path: string | null, ts: number, agents?: string[]): MatterT {
    return { id, kind, title, projectPath: path, status, state: status === 'open' ? 'working' : 'done', archivedAt: status === 'archived' ? ts : null, ownerChatId: null, originMatterId: null, originMessageId: null, createdAt: ts, updatedAt: ts, ...(agents ? { agents } : {}) }
  }
  function mkDetail(m: MatterT, task: MatterDetailT['task'], extra: Partial<MatterDetailT> = {}): MatterDetailT {
    return { matter: m, bindings: [], sessions: [], task, events: [], permissions: [], questions: [], artifacts: [], inputs: [], ...extra }
  }
  const taskOf = (id: string, title: string, path: string, phase: string, ts: number, providerId = 'claude') =>
    ({ id, title, status: phase === 'working' ? 'running' : 'completed', phase, providerId, path, error: null, updatedAt: ts })

  const tripQuestion = (l: Lang, createdAt: number): MatterDetailT['questions'][number] => ({
    id: QUESTION_ID, taskId: IDS.trip, createdAt,
    questions: [{
      id: 'depart', header: t(l, 'qHeader'), question: t(l, 'qText'),
      options: [{ label: t(l, 'optMon'), description: '' }, { label: t(l, 'optTue'), description: '' }],
      multiSelect: false, allowOther: true,
    }],
  })

  function buildSeed(): { map: Map<string, Entry>; ids: string[] } {
    const map = new Map<string, Entry>(); const ids: string[] = []
    const n = now()
    const add = (d: MatterDetailT, stage: Stage, evs: EvRec[] = [], titleKey?: Copy) => {
      const e: Entry = { detail: d, stage, version: 1, evs, seeded: true, titleKey }
      map.set(d.matter.id, e); ids.push(d.matter.id)
    }
    const pTitle = t(lastLang, 'portfolioTitle')
    add(mkDetail(mkMatter(IDS.portfolio, 'task', pTitle, 'open', '~/Projects/portfolio', n - 600_000, ['claude', 'codex']),
      // 用了多少额度(#437):演示给一行合计;cache 这类这家没报 ⇒ null(界面写「不报」)
      { ...taskOf(IDS.portfolio, pTitle, '~/Projects/portfolio', 'working', n - 60_000), usage: { turns: 3, input: 48_210, output: 6_120, cacheRead: null, cacheWrite: null, reasoning: null, costUsd: null } }, {
        runId: RUN_IDS[IDS.portfolio], inputMode: 'steer',
        permissions: [{ id: PERM_ID, taskId: IDS.portfolio, tool: 'Bash', description: 'command=npm install sharp', createdAt: n - 60_000 }],
      }), 'pending', [
      { kind: 'tool_call', key: 'ev1', createdAt: n - 500_000 },
      { kind: 'tool_call', key: 'ev2', createdAt: n - 300_000 },
    ], 'portfolioTitle')
    const tTitle = t(lastLang, 'tripTitle')
    add(mkDetail(mkMatter(IDS.trip, 'task', tTitle, 'open', '~/Projects/trip', n - 400_000, ['codex']),
      taskOf(IDS.trip, tTitle, '~/Projects/trip', 'working', n - 30_000, 'codex'), {
        runId: RUN_IDS[IDS.trip], inputMode: 'steer',
        questions: [tripQuestion(lastLang, n - 30_000)],
      }), 'ask', [{ kind: 'tool_call', key: 'stepTrip1', createdAt: n - 200_000 }], 'tripTitle')
    const nTitle = t(lastLang, 'notesTitle')
    add(mkDetail(mkMatter(IDS.notes, 'task', nTitle, 'replied', '~/Projects/notes', n - DAY, ['claude']),
      // 演示独立工作区(2026-10-08):提交 / 合回 / 删除 / 重开 / 另做一份 都有地方点
      { ...taskOf(IDS.notes, nTitle, '~/Projects/notes', 'replied', n - DAY), worktree: { branch: 'cc/notes001', removed: false, projectId: 'portfolio', port: 47100, setup: 'done', run: 'idle', approved: true },
        // 演示「直到…通过」(10-20):第 2 轮检查通过
        until: { command: 'bun run test', maxRounds: 3, rounds: 2, status: 'passed', lastExit: 0, stopReason: null } }), 'replied',
      [{ kind: 'user', key: 'notesTitle', createdAt: n - DAY - 60_000 }], 'notesTitle')
    // 额度用完的一件(spec continue-sessions §7-3):Claude 没做完,电脑说可以交给 Codex 继续
    const rTitle = t(lastLang, 'reportTitle')
    add(mkDetail(mkMatter(IDS.report, 'task', rTitle, 'done', '~/Projects/notes', n - 2 * HOUR, ['claude']),
      { id: IDS.report, title: rTitle, status: 'failed', phase: 'failed', providerId: 'claude', path: '~/Projects/notes', error: 'provider_quota_exhausted', updatedAt: n - 2 * HOUR }, {
        quotaHandoff: { state: 'offer', from: 'claude', to: 'codex', kind: 'quota', resetAt: n + 40 * 60_000 },
      }), 'replied', [
      { kind: 'tool_call', key: 'stepReport1', createdAt: n - 2 * HOUR - 60_000 },
      { kind: 'error', key: 'evQuota', createdAt: n - 2 * HOUR },
    ], 'reportTitle')
    // 主人和 CC 的那条对话:也是一件 chat matter(daemon 的 /m/api/matters 也会列它),内容走 chat()。
    add(mkDetail({ ...mkMatter(CHAT_ID, 'chat', t(lastLang, 'chatTitle'), 'open', null, n - HOUR), ownerChatId: 'demo-owner' }, null), 'replied', [], 'chatTitle')
    const portfolio=map.get(IDS.portfolio)!.detail
    portfolio.agentRuns=[
      {matterId:IDS.portfolio,runId:'demo-assets',executor:'codex',brief:lastLang==='zh-Hans'?'整理页面素材':'Prepare page assets',position:1,status:'completed',createdAt:n-600_000,endedAt:n-300_000},
      {matterId:IDS.portfolio,runId:RUN_IDS[IDS.portfolio]!,executor:'claude',brief:lastLang==='zh-Hans'?'把素材接进页面':'Use the assets on the page',position:2,status:'running',createdAt:n-300_000,endedAt:null},
    ]
    portfolio.notes=[{id:1,matterId:IDS.portfolio,runId:'demo-assets',author:'codex',kind:'note',text:lastLang==='zh-Hans'?'素材在 assets/portfolio/，沿用浅色版。':'Assets are in assets/portfolio/. Use the light version.',createdAt:n-300_000},
      {id:2,matterId:IDS.portfolio,runId:'demo-assets',author:'codex',kind:'artifact',text:'2 files · assets/portfolio/hero.webp · demo123 · ~/Projects/portfolio',createdAt:n-300_000}]
    // 演示派出去的小助手:一个在做、一个做完了
    const zh = lastLang === 'zh-Hans'
    portfolio.helpers = [
      { id: 'demo-helper-2', job: zh ? '核对图片尺寸' : 'Check image sizes', model: 'claude-sonnet-5-6', state: 'running', now: zh ? '读取文件' : 'Read a file', said: null, startedAt: n - 120_000, updatedAt: n - 20_000 },
      { id: 'demo-helper-1', job: zh ? '找旧页面的链接' : 'Find links on the old page', model: 'claude-haiku-5-5', state: 'done', now: null, said: zh ? '一共 14 个链接，两个已经打不开。' : '14 links in total. Two no longer work.', startedAt: n - 260_000, updatedAt: n - 180_000 },
    ]
    const notes = map.get(IDS.notes)!.detail
    notes.agentRuns = ['codex', 'claude', 'codex'].map((executor, position) => ({matterId:IDS.notes,runId:`demo-notes-${position}`,executor,brief:'',position,status:position===0?'completed':position===1?'running':'queued',createdAt:n-DAY,endedAt:position===0?n-DAY:null}))
    notes.runId = 'demo-notes-1'
    notes.matter.agents = ['claude', 'codex']
    return { map, ids }
  }
  function seedChat() {
    const n = now()
    chatMsgs = opts.chatFixture === 'reply-speaker' ? [
      { id: 'reply-demo-owner', role: 'me', key: 'replyDemoOwner', at: n - 4_000, source: 'phone' },
      { id: 'reply-demo-cc', role: 'cc', key: 'replyDemoCc', at: n - 3_000, source: 'phone', speaker: 'cc', provider: 'claude' },
      { id: 'reply-demo-codex', role: 'cc', key: 'replyDemoCodex', at: n - 2_000, source: 'phone', speaker: 'agent', provider: 'codex' },
      { id: 'reply-demo-notice', role: 'cc', key: 'replyDemoNotice', at: n - 1_000, source: 'phone', speaker: 'notice', provider: 'cursor' },
    ] : [
      { id: 'demo-chat-1', role: 'cc', key: 'chatSeed1', at: n - 3 * HOUR, source: 'wechat' },
      { id: 'demo-chat-2', role: 'me', key: 'chatSeed2', at: n - 3 * HOUR + 120_000, source: 'wechat' },
      { id: 'demo-chat-3', role: 'cc', key: 'chatSeed3', at: n - 2 * HOUR, source: 'desktop', atts: [{ kind: 'file', name: 'portfolio-notes.md' }] },
      { id: 'demo-chat-4', role: 'me', key: 'chatSeed4', at: n - HOUR, source: 'phone' },
    ]
    chatPending = null; chatWaiting = []
    chatJobs = new Map()
  }
  // 伙伴的动态(演示):40 分钟前打猎带回来一篇;主人还没看过(水位 = null 与 daemon 一致:全算没看)
  let huntAt = 0
  let seenUntil: string | null = null
  function seedCompanion() { huntAt = now() - 40 * 60_000; seenUntil = null }
  function seed() { const b = buildSeed(); entries = b.map; order = b.ids; seedChat(); seedCompanion() }
  const chatText = (m: ChatRec, l: Lang) => (m.key ? t(l, m.key) : m.text ?? '')
  const chatExtras = (m: ChatRec, l: Lang): Pick<ChatMessageT, 'attachments' | 'narration'> & Partial<ReplyAttribution> => ({
    ...replyAttributionFields(m),
    ...(m.narr?.length ? { narration: m.narr.map(k => t(l, k)) } : {}),
    ...(m.atts?.length ? { attachments: m.atts.map(a => a.kind === 'voice' ? { kind: 'voice' as const, text: t(l, a.key) } : a.kind === 'sticker' ? { kind: 'sticker' as const, label: t(l, a.label), ...(a.file ? { file: a.file } : {}) } : a) } : {}),
  })
  const titleOf = (e: Entry, l: Lang) => (e.titleKey ? t(l, e.titleKey) : e.detail.matter.title)
  /** 读时按请求的语言出一份拷贝:标题、事件、未处理的种子问题都换成 l。状态(已批准 / 已回答 / 阶段)在 e 里,不因语言变。 */
  function localize(e: Entry, l: Lang): MatterDetailT {
    const d = structuredClone(e.detail)
    d.inputs.reverse() // match daemon's recent receipt list (newest first)
    d.events = e.evs.map(r => ({ kind: r.kind, createdAt: r.createdAt, text: r.key ? t(l, r.key) + (r.extra ?? '') : (r.text ?? '') }))
    const title = titleOf(e, l)
    d.matter.title = title
    if (d.task) d.task.title = title
    d.questions = d.questions.map(q => (q.id === QUESTION_ID ? tripQuestion(l, q.createdAt) : q))
    if (d.matter.id === CHAT_ID) d.events = chatMsgs.map(m => ({ kind: m.role === 'me' ? 'user' : 'text', createdAt: m.at, text: chatText(m, l), ...replyAttributionFields(m) }))
    // 跟 daemon 一样带上这件事里出现过的执行者叫什么(收敛清单 ⑥)
    const q = d.quotaHandoff
    const names = demoNames([...(d.matter.agents ?? []), d.task?.providerId, d.nativeStart?.providerId, q?.from, q && 'to' in q ? q.to : undefined])
    if (Object.keys(names).length) d.matter.agentNames = names
    return d
  }
  /** 读的语言变了 ⇒ 记下,并在当前调用之后把非 matter 主题按新语言补推一次。 */
  function noteLang(l: Lang) {
    if (l === lastLang) return
    lastLang = l
    queueMicrotask(() => publish([]))
  }
  seed()

  // ---- 快照与订阅 ----
  const list = () => order.map(id => entries.get(id)!)
  const phaseOf = (e: Entry) => e.detail.task?.phase ?? ((e.detail.matter.state === undefined ? e.detail.matter.status === 'replied' : e.detail.matter.state === 'done') ? 'replied' : 'working')
  function topicsList(p: { view?: 'recent' | 'all'; cursor?: string }) {
    const all = demoTopics({ view: 'all' }).topics.filter(t=>!topicDeleted.has(t.id)).map(t=>({...t,title:topicTitles.get(t.id)??t.title})).map(t => topicOpened.has(t.id) ? { ...t, bubbleState: 'open' as const, lastOpenedByOwnerAt: topicOpened.get(t.id)! } : t)
      .sort((a, b) => Number(!!b.activity?.waiting)-Number(!!a.activity?.waiting) || Number(!!b.activity?.running)-Number(!!a.activity?.running) || (b.lastOpenedByOwnerAt ?? b.lastRecalledAt ?? '').localeCompare(a.lastOpenedByOwnerAt ?? a.lastRecalledAt ?? '') || a.id.localeCompare(b.id))
    return { topics: p.view === 'all' ? all : all.slice(0, 6), nextCursor: null, revision: `demo-topics:${topicRevision}` }
  }
  function snapshot(topic: Topic): unknown {
    if (topic === 'topics') { const all = topicsList({ view: 'all' }); return { revision: all.revision, recentIds: all.topics.slice(0, 6).map(t => t.id), openIds: all.topics.filter(t => t.bubbleState === 'open').map(t => t.id), hasMoreOpen: false } }
    if (topic === 'approvals') {
      return list().flatMap(e => [
        ...e.detail.permissions.map(p => ({ taskId: e.detail.matter.id, kind: 'permission' as const, id: p.id, summary: `${p.tool}: ${p.description}`.slice(0, 80) })),
        ...e.detail.questions.map(q => {
          const first = (q.id === QUESTION_ID ? tripQuestion(lastLang, q.createdAt) : q).questions[0]
          return { taskId: e.detail.matter.id, kind: 'question' as const, id: q.id, summary: labelJoin(first?.header ?? '', first?.question ?? '').slice(0, 80) }
        }),
      ])
    }
    if (topic === 'agents') {
      const tasks = list().filter(e => e.detail.task).map(e => ({ id: e.detail.matter.id, title: titleOf(e, lastLang), phase: phaseOf(e) }))
      const waiting = list().filter(e => e.detail.permissions.length + e.detail.questions.length > 0).length
      return { running: tasks.filter(x => x.phase === 'working').length, waiting, tasks }
    }
    if (topic === 'home') {
      // 与 daemon 同口径:未读 = 水位之后的动态条数;activity 只用真有的那几种(演示里只会是在忙 / 歇着)
      return { unread: companionEvents(lastLang).filter(e => seenUntil === null || e.ts > seenUntil).length, presenceState: { level: 'ok', activity: activityKind() }, nextCursor: null }
    }
    const id = topic.slice('matter/'.length)
    const e = entries.get(id)
    if (e && id === CHAT_ID) return { found: true, kind: 'chat', version: e.version, phase: chatPending ? 'working' : e.detail.matter.state === undefined ? e.detail.matter.status : 'open' }
    return e ? { found: true, kind: e.detail.matter.kind, version: e.version, phase: phaseOf(e) } : { found: false }
  }
  /** 演示里 CC 在干什么:有执行者正在写 ⇒ working,否则 idle(不演别的状态)。 */
  function activityKind(): 'working' | 'idle' {
    return list().some(e => e.detail.task && phaseOf(e) === 'working' && !e.detail.permissions.length && !e.detail.questions.length) ? 'working' : 'idle'
  }
  function companionEvents(l: Lang): FeedEventT[] {
    const ts = new Date(huntAt).toISOString()
    const hhmm = new Date(huntAt).toTimeString().slice(0, 5)
    return [{ id: 'journal:demo-hunt-1', ts, kind: 'hunt', title: t(l, 'huntTitle'), note: t(l, 'huntNote'), day: ts.slice(0, 10), hhmm,
      ref: { url: DEMO_HUNT_URL, image_svg: null, status: 'new' } }]
  }
  function publish(ids: string[]) {
    for (const id of ids) { const e = entries.get(id); if (e) e.version++ }
    for (const [topic, set] of subs) {
      if (topic.startsWith('matter/') && !ids.includes(topic.slice(7))) continue
      for (const cb of [...set]) cb(snapshot(topic))
    }
  }
  function touch(e: Entry, patch: { phase?: string; status?: MatterT['status'] }) {
    const ts = now()
    e.detail.matter = { ...e.detail.matter, updatedAt: ts, ...(patch.status ? { status: patch.status, state: patch.status === 'open' ? 'working' : 'done', archivedAt: patch.status === 'archived' ? ts : null } : {}) }
    if (e.detail.task) {
      const phase = patch.phase ?? e.detail.task.phase
      e.detail.task = { ...e.detail.task, updatedAt: ts, phase, status: phase === 'working' ? 'running' : 'completed' }
    }
  }
  const later = (ms: number, fn: () => void) => { const ep = epoch; schedule(() => { if (ep === epoch) fn() }, ms) }
  const ev = (e: Entry, kind: string, key: Copy, extra?: string) => { e.evs = [...e.evs, { kind, key, extra, createdAt: now() }] }
  const evText = (e: Entry, kind: string, text: string) => { e.evs = [...e.evs, { kind, text, createdAt: now() }] }
  const reviewMarks = new Map<string, { mark: 'accepted' | 'returned'; comment: string; createdAt: number }>()
  const get = (id: string) => { const e = entries.get(id); if (!e) throw new BackendError('not_found'); return e }

  /** 演示里三条会话能不能接:进行中的那条看得见在跑;另两条一条能恢复、一条只能带记录新开。 */
  const DEMO_CONTINUE: Record<string, { state: SessionContinueT['state']; mode: SessionContinueT['mode'] }> = {
    'demo-claude-1': { state: 'busy_session', mode: null },
    'demo-claude-2': { state: 'ready', mode: 'native_resume' },
    'demo-codex-1': { state: 'ready', mode: 'fresh_context' },
  }
  const sessionRow = (key: string) => { const row = demoSessions(lastLang, now()).find(r => r.key === key); if (!row) throw new BackendError('not_found'); return row }

  const conn: Connection = { topics: 'v1', state: 'online', lastSyncedAt: null, epoch: 0 }

  return {
    mode: 'demo',
    connection: () => ({ ...conn, lastSyncedAt: now() }),
    onConnection: cb => { cb({ ...conn, lastSyncedAt: now() }); return () => {} },
    subscribe(topic, cb) {
      let set = subs.get(topic as Topic)
      if (!set) subs.set(topic as Topic, (set = new Set()))
      set.add(cb)
      cb(snapshot(topic as Topic) as never)
      return () => { set!.delete(cb) }
    },
    async roster() {
      const ids = [IDS.portfolio, IDS.trip, IDS.notes, IDS.report]
      return { version: 'demo-roster:1', items: ids.map((id, i) => ({
        key: `matter:${id}`, kind: 'matter' as const, id, title: entries.get(id)!.detail.matter.title,
        project: 'Tendhearth CC', group: (['waiting', 'working', 'working', 'back'] as const)[i]!,
        status: (['waiting', 'working', 'working', 'done'] as const)[i]!,
        agents: [{ id: i === 1 ? 'codex' : 'claude', name: demoName(i === 1 ? 'codex' : 'claude'), current: true }],
        quiet: false, updatedAt: now(), unseen: i === 3,
      })) }
    },
    async places() {
      const title = (id: string) => entries.get(id)!.detail.matter.title
      const place = (name: string, ids: string[], extra: Partial<import('@wechat-cc/protocol').PlaceT>): import('@wechat-cc/protocol').PlaceT => ({
        key: `p:${Array.from(name).map(ch => ch.charCodeAt(0).toString(16)).join('').padEnd(16, '0').slice(0, 16)}`, name,
        line: title(ids[0]!), status: 'working', waiting: null, moving: true, unseen: false, updatedAt: now(),
        matterIds: ids, messageIds: [], sessionIds: [], ...extra,
      })
      const permission = entries.get(IDS.portfolio)!.detail.permissions[0]
      const summary = permission
        ? permissionWaitingTitle(permission.display ?? permissionDisplay(permission.tool, permission.description, 'claude'), permission.tool, permission.description, lastLang)
        : title(IDS.portfolio)
      const places = [
        place('portfolio', [IDS.portfolio], { status: 'waiting', moving: false, line: summary,
          waiting: { itemKey: `matter:${IDS.portfolio}`, kind: 'permission', matterId: IDS.portfolio, ...(permission ? {
            requestId: permission.id,
            ccOpinion: lastLang === 'zh-Hans' ? '如果要处理图片，可以允许这一步。' : 'Allow if image processing is needed.',
            questionReason: lastLang === 'zh-Hans' ? '安装会给项目新增依赖。' : 'Adds a dependency.',
          } : {}), summary, count: 1 } }),
        place('trip', [IDS.trip], { progress: { state: 'working', ...progressWords('working'), at: now() - 30_000,
          blocked: 0, active: 1, target: { kind: 'matter', id: IDS.trip } } }),
        place('notes', [IDS.report, IDS.notes], { status: 'failed', moving: false, unseen: true, alsoChanged: 1, updatedAt: now() - 2 * HOUR,
          progress: { state: 'quota', ...progressWords('quota'), at: now() - 2 * HOUR, blocked: 1, active: 0,
            target: { kind: 'matter', id: IDS.report } } }),
      ]
      return { version: 'demo-places:2', places }
    },
    async placeSeen() {},
    async placeAnswer() {},
    async topics(p) { return topicsList(p) },
    async topicDetail(p) {
      const into = topicMerged.get(p.id)
      const topic = topicsList({ view: 'all' }).topics.find(t => t.id === (into??p.id))
      if (!topic) throw new BackendError('not_found')
      const matters: import('./types').TopicDetailT['matters'] = list().slice(0, 3).map((e,i) => ({ id: e.detail.matter.id, title: titleOf(e, lastLang), state: e.detail.matter.state ?? e.detail.matter.status, archivedAt: null, ...(i===0?{session:{id:e.detail.matter.id,kind:'task' as const,title:titleOf(e,lastLang),executor:e.detail.task?.providerId??'claude',displayName:demoName(e.detail.task?.providerId??'claude'),activity:'waiting' as const,latestStep:lastLang==='zh-Hans'?'等你批准 · Bash':'Approval needed · Bash',updatedAt:e.detail.matter.updatedAt,requestId:e.detail.permissions[0]?.id??null}}:{}) }))
      const terminalTitle=lastLang==='zh-Hans'?'终端会话':'Terminal session'
      matters.push({id:'b0b0cafe',title:terminalTitle,state:'open',archivedAt:null,session:{id:'b0b0cafe',kind:'terminal',title:terminalTitle,executor:'codex',displayName:'Codex',activity:'idle',latestStep:lastLang==='zh-Hans'?'答完了':'Replied',updatedAt:now()-10*60_000,requestId:null}})
      return { topic: {...topic,mergedInto:into??null}, entries: [{ id: 'demo-entry', threadId: topic.id, kind: 'fact', line: '备份留在本地', body: '每周核验一次备份。', due: null, status: topicWrong?'superseded':'live', source: '演示对话', matterId: null, supersededBy: null, createdTs: topicEntryTime, updatedTs: topicEntryTime, recalled: !topicWrong }], matters, messages: [], pages: { entries: { total: 1, nextCursor: null }, matters: { total: matters.length, nextCursor: null }, messages: { total: 0, nextCursor: null } }, revision: `demo-topics:${topicRevision}` }
    },
    async topicUnmerge() { topicRevision++;publish([]) },
    async topicMoveFolder(input) { if(input.id===input.to)throw new BackendError('invalid');topicRevision++;publish([]) },
    async topicEdit(action,input) {
      if(action==='wrong') { if(input.id!=='demo-entry')throw new BackendError('not_found');topicWrong=true }
      else {
        if(!topicsList({view:'all'}).topics.some(t=>t.id===input.id))throw new BackendError('not_found')
        if(action==='rename') { if(!input.title?.trim())throw new BackendError('invalid');topicTitles.set(input.id,input.title.trim()) }
        else if(action==='merge') {if(!input.into||input.into===input.id||!topicsList({view:'all'}).topics.some(t=>t.id===input.into))throw new BackendError('invalid');topicMerged.set(input.id,input.into);topicDeleted.add(input.id)}
        else topicDeleted.add(input.id)
      }
      topicRevision++;publish([])
    },
    async topicOpen(id, requestId) {
      const receipt = topicReceipts.get(requestId)
      if (receipt) { if (receipt.id !== id) throw new BackendError('invalid'); return receipt }
      if (!topicsList({ view: 'all' }).topics.some(t => t.id === id)) throw new BackendError('not_found')
      topicOpened.set(id, new Date(now()).toISOString()); topicRevision++
      const result = { id, bubbleState: 'open' as const, revision: `demo-topics:${topicRevision}` }
      topicReceipts.set(requestId, result); publish([]); return result
    },
    async matterHistory(l) { noteLang(l); return list().map(e => localize(e, l).matter) },
    async matters(l) { noteLang(l); return list().map(e => localize(e, l).matter).sort((a, b) => b.updatedAt - a.updatedAt) },
    // 「CC 最近在忙」(M5c):三件 act,点进去是它们的轮(和主人的事分开,不进 matters())
    async ccActs(l) { noteLang(l); return demoCcActs(now()).map(d => d.matter) },
    async matter(id, l) {
      noteLang(l)
      if(id==='b0b0cafe')return mkDetail({...mkMatter(id,'terminal',l==='zh-Hans'?'终端会话':'Terminal session','replied','/demo/api-server',now()-10*60_000,['codex']),state:'open'},null)
      const act = demoCcActs(now()).find(d => d.matter.id === id)
      return act ?? localize(get(id), l)
    },
    async matterInputReceipt(id, requestId) { return get(id).detail.inputs.find(row => row.id === requestId) ?? null },
    async insight(id, l) {
      noteLang(l)
      const e = get(id)
      const explanations: Record<string, ApprovalExplanationT> = e.detail.permissions.some(p => p.id === PERM_ID) ? { [PERM_ID]: explanation(l) } : {}
      return { explanations, progress: progress(l, id, e.stage) }
    },
    async changes(id) {
      get(id)
      if (id !== IDS.portfolio) return null
      const turn = changesTurn(now())
      return { ...turn, files: turn.files.map(f => {
        const m = reviewMarks.get(f.path)
        return { ...f, ...(m ? { mark: m } : {}) }
      }) }
    },
    async reviewMark({ id, path }) { get(id); reviewMarks.set(path, { mark: 'accepted', comment: '', createdAt: now() }) },
    async reviewReturn({ id, paths, comment }) {
      const e = get(id)
      for (const path of paths) reviewMarks.set(path, { mark: 'returned', comment, createdAt: now() })
      evText(e, 'user', comment); publish([id])
    },
    async chat(_p) {
      const l = lastLang
      return {
        matterId: CHAT_ID, title: t(l, 'chatTitle'), hasMore: false, nextBefore: null, failed: null,
        pending: chatPending ? { ...chatPending } : null, waiting: chatWaiting.map(j => ({ ...j })),
        messages: chatMsgs.map(m => ({ id: m.id, role: m.role, kind: 'text', text: chatText(m, l), truncated: false, at: m.at, source: m.source, ...chatExtras(m, l) })),
      }
    },
    async chatSay(text, requestId, materials) {
      // 与 daemon 一致:同一 requestId ⇒ 回原来那张回执,不说两遍;上一句还在答 ⇒ 先拿着,答完接着说。有图时文字可空。
      const seen = chatJobs.get(requestId)
      if (seen) return { ...seen }
      const images = materials?.attachmentIds.filter(id => uploads.get(id)?.status === 'ready').length ?? 0
      if ((materials?.attachmentIds.length ?? 0) !== images) throw new BackendError('invalid_attachment')
      if ((!text.trim() && !images) || text.length > PHONE_SAY_MAX_CHARS) throw new BackendError('invalid')
      if (images) text = [text.trim(), `[图片 ×${images}]`].filter(Boolean).join('\n')
      const job: ChatJobT = { requestId, text, status: 'pending', since: now() }
      chatJobs.set(requestId, job)
      const start = (job: ChatJobT) => {
        chatPending = job
        publish([CHAT_ID])
        later(DEMO_CHAT_REPLY_MS, () => {
          const ts = now()
          chatMsgs.push(
            { id: `demo-${job.requestId}-in`, role: 'me', text: job.text, at: ts, source: 'phone' },
            {
              id: `demo-${job.requestId}-out`, role: 'cc', key: 'chatDemoReply', at: ts + 1, source: 'phone',
              narr: ['chatDemoNarr1', 'chatDemoNarr2'],
              atts: [{ kind: 'voice', key: 'chatDemoVoice' }, { kind: 'sticker', label: 'chatDemoSticker', file: DEMO_STICKER_FILE }, { kind: 'sticker', label: 'chatDemoSticker2' }],
            },
          )
          job.status = 'replied'; chatPending = null
          const e = entries.get(CHAT_ID)
          if (e) touch(e, {})
          publish([CHAT_ID])
          const next = chatWaiting.shift()
          if (next) { next.since = now() + 2; start(next) }
        })
      }
      if (chatPending) { chatWaiting.push(job); publish([CHAT_ID]) } else start(job)
      return { ...job }
    },
    async chatTakeBack(requestId) {
      const job = chatWaiting.find(j => j.requestId === requestId)
      if (!job) throw new BackendError('stale')
      chatWaiting = chatWaiting.filter(j => j !== job); chatJobs.delete(requestId)
      publish([CHAT_ID])
      return job.text
    },
    async chatSearch(q) {
      const query = q.trim()
      if (!query) throw new BackendError('invalid')
      const l = lastLang
      return chatMsgs.filter(m => chatText(m, l).includes(query)).reverse().slice(0, 30)
        .map(m => ({ id: m.id, role: m.role === 'me' ? 'me' as const : 'cc' as const, text: chatText(m, l), truncated: false, at: m.at, source: m.source ?? null }))
    },
    async chatModel() { return { ...demoChatModel } },
    async setChatModel(provider, model) {
      if (!demoChatModel.providers.some(p => p.id === provider)) throw new BackendError('unknown_provider')
      demoChatModel = { ...demoChatModel, provider, model, globalModel: provider === 'claude' ? 'claude-opus-5-5' : null }
      return { ...demoChatModel }
    },
    async assignments() { return demoAssignments() },
    async setAssignment(job, provider, model) {
      if (provider !== null && !demoChatModel.providers.some(p => p.id === provider)) throw new BackendError('unknown_provider')
      if (job === 'chat') demoChatModel = { ...demoChatModel, provider: provider ?? demoDefault, model, globalModel: demoWho(provider ?? demoDefault).model }
      else if (job === 'default' && provider) demoDefault = provider
      else if (job === 'model' && provider) { if (model) demoOwnModels.set(provider, model); else demoOwnModels.delete(provider) }
      else if (provider) demoPicked.set(job, provider)
      else demoPicked.delete(job)
      return demoAssignments()
    },
    async chatFileChunk() {
      // 演示里的文件只是一个名字(放在电脑上的那份不存在)
      throw new BackendError('not_found')
    },
    async plugins() {
      const d = demoPlugins(lastLang), added = d.available.filter(a => pluginAdded.has(a.name))
      const installed = [...d.installed.map(({ update, ...p }) => pluginAdded.has(p.name) ? { ...p, version: update?.version ?? p.version } : { ...p, ...(update ? { update } : {}) }), ...added.map(a => ({ name: a.name, title: a.title, about: a.about, version: a.version, on: a.own, ready: true }))]
        .map(p => ({ ...p, on: pluginOn.get(p.name) ?? p.on }))
      return { waiting: pluginAdded.size + pluginOn.size > 0, installed, available: d.available.filter(a => !pluginAdded.has(a.name)) }
    },
    async pluginAdd({ name }) { pluginAdded.add(name) },
    async pluginSwitch(name, on) { pluginOn.set(name, on) },
    async pulls() { return { pulls: demoPulls(lastLang, now()).filter(p => !pullGone.has(p.number)).map(p => pullFixed.has(p.number) ? { ...p, fix: 'sent' as const } : p), at: now() } },
    async pullFix({ number }) {
      const p = demoPulls(lastLang, now()).find(x => x.number === number)
      if (!p?.session) throw new BackendError('pull_no_session')
      pullFixed.add(number)
      return p.session.id
    },
    async pullMerge({ number }) { pullGone.add(number); return { queued: false } },
    async jobs() { return { timezone: 'Asia/Shanghai', executor: 'claude', jobs: demoJobList() } },
    async jobsAction(id, action) {
      if (!demoJobList().some(j => j.id === id)) throw new BackendError('not_found')
      if (action === 'remove') jobRemoved.add(id)
      else jobPaused.set(id, action === 'pause')
    },
    async activity() { return { items: demoActivity(lastLang, now()), next: null, degraded: [] } },
    async letters() { return demoLetters(lastLang, now()) },
    async letterPageChunk() {
      // 演示里的信按文字寄(pages=0),没有信纸图可读
      throw new BackendError('not_found')
    },
    async chatVoice(messageId, index) {
      const a = chatMsgs.find(m => m.id === messageId)?.atts?.[index]
      if (!a || a.kind !== 'voice') throw new BackendError('not_found')
      return { ...DEMO_VOICE }
    },
    // 按住说话:演示里不送去任何地方,回一句写好的话(只填进输入框,和真连接一样不自动发)。
    async transcribeStatus() { return { configured: true } },
    async transcribe(p) {
      if (!p.audioBase64) throw new BackendError('invalid')
      if (p.audioBase64.length > Math.ceil(PHONE_TRANSCRIBE_MAX_BYTES / 3) * 4) throw new BackendError('too_large')
      return lastLang === 'zh-Hans' ? '明天上午提醒我把周报发出去。' : 'Remind me tomorrow morning to send the weekly report.'
    },
    async sticker(file) {
      if (file !== DEMO_STICKER_FILE) throw new BackendError('not_found')
      return { ...DEMO_STICKER }
    },
    async connections() { return demoConnections(lastLang, now()) },
    async checkup() { return checkupView() },
    async checkupEstimate() { const quote={requests:56,maxRequests:120,inputTokens:146000,outputTokens:81200,maxOutputTokens:350000,windowKnown:false,targetKey:checkupTargetKey()}; return {...quote,summary:checkupEstimateSummary(quote)} },
    async checkupRun(expectedTargetKey) {
      if (expectedTargetKey !== checkupTargetKey()) throw new BackendError('stale')
      if (checkupActive) throw new BackendError('busy')
      const key = checkupTargetKey(), generation = ++checkupGeneration, initialEpoch = epoch
      checkupActive = { key, generation }
      checkupAttempts.set(key, { status: 'running', completedRequests: 0, totalRequests: 28, startedAt: new Date(now()).toISOString() })
      const result = checkupProfile(true)
      schedule(() => {
        if (epoch !== initialEpoch || checkupActive?.generation !== generation) return
        const attempt = checkupAttempts.get(key)!
        checkupProfiles.set(key, { ...result, testedAt: new Date(now()).toISOString() })
        checkupAttempts.set(key, { ...attempt, status: 'completed', completedRequests: 28, finishedAt: new Date(now()).toISOString() })
        checkupActive = null
      }, 6000)
      return checkupView()
    },
    async checkupCancel() {
      if (checkupActive) {
        const key = checkupActive.key, attempt = checkupAttempts.get(key)!
        checkupAttempts.set(key, { ...attempt, status: 'cancelled', finishedAt: new Date(now()).toISOString() })
        checkupActive = null; ++checkupGeneration
      }
      return checkupView()
    },
    async checkupSettings(periodicProbe) { checkupPeriodic = periodicProbe; return checkupView() },
    async sessions(provider, _cursor, q) {
      if (q !== undefined && (q.length > 200 || q.includes('\0'))) throw new BackendError('invalid')
      const needle = q?.trim().toLowerCase() ?? ''
      return { items: demoSessions(lastLang, now(), provider).filter(row => !needle || `${row.title}\n${row.project ?? ''}`.toLowerCase().includes(needle)), nextCursor: null, names: demoNames(['claude', 'codex']) }
    },
    async session(key, cursor, window = 'start') {
      if (window === 'recent' && cursor !== undefined) throw new BackendError('invalid')
      const row = demoSessions(lastLang, now()).find(r => r.key === key)
      if (!row) throw new BackendError('not_found')
      const messages = demoSessionMessages(lastLang)
      return { session: row, managed: adopted.has(key), window, nextCursor: null, messages: window === 'recent' ? messages.slice(-20) : messages }
    },
    async continuePreview(key) {
      const row = sessionRow(key), matterId = adopted.get(key) ?? null
      if (matterId) return { state: 'managed', provider: row.provider, displayName: demoName(row.provider), project: row.project, mode: null, matterId }
      const c = DEMO_CONTINUE[key] ?? { state: 'empty' as const, mode: null }
      return { state: c.state, provider: row.provider, displayName: demoName(row.provider), project: row.project, mode: c.mode, matterId: null }
    },
    async continueSession(key) {
      const dup = adopted.get(key)
      if (dup) return { matterId: dup }
      const row = sessionRow(key), c = DEMO_CONTINUE[key]
      if (!c || c.state !== 'ready' || !c.mode) throw new BackendError(c?.state === 'busy_session' ? 'session_busy' : 'unknown')
      const matterId = `demo${(++seq).toString(16).padStart(4, '0')}`
      adopted.set(key, matterId)
      const ts = now(), path = `~/Projects/${row.project ?? 'demo'}`
      const e: Entry = {
        stage: 'replied', version: 1, seeded: false, titleKey: demoSessionTitleKey(key),
        // 导入的原记录:与 daemon 一致,user ⇒ user、assistant ⇒ text;存文案键,读时按语言出
        evs: DEMO_SESSION_MESSAGES.map((m, i) => ({ kind: m.role === 'user' ? 'user' : 'text', key: m.key, createdAt: ts - 1000 + i })),
        detail: mkDetail(mkMatter(matterId, 'task', row.title, 'open', path, ts),
          { id: matterId, title: row.title, status: 'interrupted', providerId: row.provider, path, error: null, updatedAt: ts },
          { nativeStart: { mode: c.mode, providerId: row.provider } }),
      }
      entries.set(matterId, e); order.unshift(matterId); publish([matterId])
      return { matterId }
    },
    async handoff({ id, requestId, providerId }) {
      // 与 daemon 一致:同一 requestId ⇒ 同一件;已经交出去 ⇒ 回那一件;确认卡上的人不是此刻的接手人 ⇒ handoff_changed。
      const dup = handedBy.get(requestId)
      if (dup) return { matterId: dup }
      const src = get(id), h = src.detail.quotaHandoff
      if (h?.state === 'handed') return { matterId: h.matterId }
      if (h?.state !== 'offer' || h.to !== providerId || !src.detail.task) throw new BackendError('handoff_changed')
      const matterId = `demo${(++seq).toString(16).padStart(4, '0')}`
      handedBy.set(requestId, matterId)
      const ts = now(), task = src.detail.task
      const e: Entry = {
        stage: 'working', version: 1, seeded: false, titleKey: src.titleKey,
        evs: [{ kind: 'user', key: 'handoffFirst', createdAt: ts }],
        detail: mkDetail({ ...mkMatter(matterId, 'task', src.detail.matter.title, 'open', src.detail.matter.projectPath, ts), originMatterId: id },
          { ...taskOf(matterId, task.title, task.path, 'working', ts), providerId: h.to }),
      }
      entries.set(matterId, e); order.unshift(matterId)
      src.detail.quotaHandoff = { state: 'handed', from: h.from, to: h.to, matterId }
      touch(src, {}); publish([id, matterId])
      later(2000, () => { ev(e, 'text', 'handoffDone'); e.stage = 'replied'; touch(e, { phase: 'replied', status: 'replied' }); publish([matterId]) })
      return { matterId }
    },
    async decide({ id, requestId, decision }) {
      const e = get(id)
      if (!e.detail.permissions.some(p => p.id === requestId)) throw new BackendError('stale')
      e.detail.permissions = e.detail.permissions.filter(p => p.id !== requestId)
      if (decision === 'allow') {
        ev(e, 'tool_call', 'evAllowed'); e.stage = 'working'; touch(e, { phase: 'working' }); publish([id])
        later(2000, () => { ev(e, 'tool_call', 'evDone'); e.stage = 'replied'; touch(e, { phase: 'replied', status: 'replied' }); publish([id]) })
      } else {
        ev(e, 'tool_call', 'evDenied'); e.stage = 'denied'; touch(e, { phase: 'replied', status: 'replied' }); publish([id])
      }
    },
    async permissionScript() { return {content:'',nextOffset:null} },
    async artifactChunk({ id, artifactId, offset }) {
      // 演示:每件事的成果就是一小段说明文字(与 demo 详情里列出的成果同名)。
      const a = entries.get(id)?.detail.artifacts.find(x => x.id === artifactId)
      if (!a) throw new BackendError('not_found')
      const bytes = new TextEncoder().encode(t(lastLang, 'artifactBody'))
      const end = Math.min(bytes.length, offset + 128 * 1024)
      let s = ''; for (const b of bytes.subarray(offset, end)) s += String.fromCharCode(b)
      return { offset, nextOffset: end, size: bytes.length, contentBase64: btoa(s) }
    },
    async worktree({ id, action }) {
      // 演示里没有真的 git 工作区:只把任务页上那几个状态翻过来
      const e = entries.get(id), wt = e?.detail.task?.worktree
      if (e?.detail.task && wt) {
        e.detail.task = { ...e.detail.task, worktree: { ...wt, ...(action === 'merge' ? { merged: true } : action === 'remove' ? { removed: true } : action === 'reopen' ? { removed: false } : {}) } }
        e.version++; publish([id])
      }
      return action === 'commit' ? { branch: 'cc/demo1234', committed: true } : action === 'merge' ? { branch: 'cc/demo1234', merged: true } : action === 'reopen' ? { branch: 'cc/demo1234', reopened: true } : { branch: 'cc/demo1234', removed: true }
    },
    async worktreeScript({ id, action }) {
      // 演示里不真起进程:运行 / 停下只翻状态,运行时给两行输出
      const e = entries.get(id), wt = e?.detail.task?.worktree
      if (!e?.detail.task || !wt || wt.removed || wt.run === undefined) throw new BackendError('no_scripts')
      const running = action === 'run'
      e.detail.task = { ...e.detail.task, worktree: { ...wt, run: running ? 'running' : 'idle', ...(running ? { lastLines: ['$ bun run dev', `ready on http://localhost:${wt.port ?? 47100}`] } : {}) } }
      e.version++; publish([id])
      const { branch, port, setup, run, approved } = e.detail.task.worktree!
      return { branch, ...(port !== undefined ? { port } : {}), ...(setup !== undefined ? { setup } : {}), ...(run !== undefined ? { run } : {}), ...(approved !== undefined ? { approved } : {}) }
    },
    async stop({ id, runId }) {
      const e = entries.get(id)
      if (!e || e.detail.runId !== runId) throw new BackendError('input_stale')
      ev(e, 'text', 'stopped'); e.stage = 'replied'; touch(e, { phase: 'cancelled', status: 'replied' }); delete e.detail.runId; publish([id])
    },
    async answer({ id, requestId, answers }) {
      const e = get(id)
      const req = e.detail.questions.find(q => q.id === requestId)
      if (!req) throw new BackendError('stale')
      // 与 daemon validateUserInputAnswers 同样严格:每题 string[],单选 1 个、多选 1–8 个不重复、每条非空且 ≤ 4000 字。
      if (answers !== null) {
        const ok = Object.keys(answers).length === req.questions.length && req.questions.every(q => {
          const a = answers[q.id]
          return Array.isArray(a) && a.length >= 1 && a.length <= (q.multiSelect ? 8 : 1) && new Set(a).size === a.length
            && a.every(x => typeof x === 'string' && x.trim() !== '' && x.length <= 4000 && (q.allowOther || q.options.some(o => o.label === x)))
        })
        if (!ok) throw new BackendError('unknown')
      }
      e.detail.questions = e.detail.questions.filter(q => q.id !== requestId)
      const text = answers ? Object.values(answers).map(v => v.join(', ')).join('; ') : ''
      ev(e, 'tool_call', 'evAnswered', text); e.stage = 'answered'; touch(e, { phase: 'working' }); publish([id])
      later(2000, () => { e.stage = 'replied'; touch(e, { phase: 'replied', status: 'replied' }); publish([id]) })
    },
    async say(id, text, requestId, options) {
      const e = get(id)
      // 与 daemon 一致:同一个 requestId 重发 ⇒ 当作已收到,不重复记。
      const prior = saidBy.get(requestId)
      if (prior) {
        if (prior.kind === 'task' && prior.input && (prior.input.taskId !== id || prior.input.text !== text || options?.runId && prior.input.runId !== options.runId)) throw new BackendError('input_conflict')
        return prior
      }
      if (options?.runId && options.runId !== e.detail.runId) throw new BackendError('input_stale')
      evText(e, 'user', text)
      // 接过来的那件事:第一句一发,「第一句会怎样」的说明就该消失,执行者开始跑(与 daemon 一致);回话后这一轮结束
      const started = !!e.detail.nativeStart
      if (started) { const { nativeStart: _sent, ...rest } = e.detail; e.detail = rest; touch(e, { phase: 'working' }) }
      else touch(e, {})
      const result: MatterSayResultT = e.detail.task ? {
        kind: 'task', task: e.detail.task,
        input: { id: requestId, taskId: id, runId: options?.runId ?? e.detail.runId ?? `run-${id}`, text, status: e.detail.inputMode === 'queue' ? 'pending' : 'sending' },
      } : { kind: 'chat', reply: t(lastLang, 'ccReply') }
      if (result.kind === 'task' && result.input) e.detail = { ...e.detail, inputs: [...e.detail.inputs, result.input] }
      saidBy.set(requestId, result)
      publish([id])
      later(2000, () => {
        if (result.kind === 'task' && result.input) result.input.status = 'delivered'
        ev(e, 'text', 'ccReply'); touch(e, started ? { phase: 'replied' } : {}); publish([id])
      })
      return result
    },
    async entryModels(providerId) {
      // 演示:只有 Codex 带模型目录(与真机一样,不是每个执行者都能选模型)
      if (providerId !== 'codex') throw new BackendError('unavailable')
      return { source: 'native', defaultModel: 'gpt-5.6', models: [
        { id: 'gpt-5.6', displayName: 'GPT-5.6', reasoningEfforts: ['low', 'medium', 'high'], defaultReasoningEffort: 'medium' },
        { id: 'gpt-5.6-mini', displayName: 'GPT-5.6 mini', reasoningEfforts: ['low', 'medium'] },
      ] }
    },
    async entryOptions(l) { noteLang(l); return entryOptions(l) },
    // 演示:材料只记在内存里,按 offset 续传的规矩与 daemon 一样(每块 128 KiB)。
    ...notebook.backend,
    async memory() {
      return { updated_at: new Date(now() - 6 * 3600_000).toISOString(), when_label: lastLang === 'en' ? 'early this morning' : '今天凌晨', mood: 'steady' as const, failures: 0, changes: [],
        sections: demoMemory.length ? [{ name: '偏好' as const, items: demoMemory.map(m => ({ id: m.id, text: m.text, display: m.text, due: null, due_label: null, person: null, changed: false, ...(m.owner ? { owner: true as const } : {}) })) }] : [] }
    },
    async correctMemory(id, _verdict, text) {
      const i = demoMemory.findIndex(m => m.id === id)
      if (i < 0) throw new BackendError('not_found')
      const key = `c:~${++demoRetractions}`, by = text?.trim() ? `o:demo${demoRetractions}` : undefined
      const [gone] = demoMemory.splice(i, 1, ...(by ? [{ id: by, text: text!.trim(), owner: true as const }] : []))
      demoRetracted.push({ key, was: gone!, at: i, by, day: new Date(now()).toISOString().slice(0, 10) })
      return { undo: key }
    },
    async memoryRetractions() {
      return demoRetracted.map(r => ({ key: r.key, section: '偏好', text: r.was.text, day: r.day, verdict: 'wrong', note: '' }))
    },
    async restoreMemory(key, o) {
      const i = demoRetracted.findIndex(r => r.key === key)
      if (i < 0) throw new BackendError('not_found')
      const [r] = demoRetracted.splice(i, 1)
      const by = o?.undo && r!.by ? demoMemory.findIndex(m => m.id === r!.by) : -1
      if (by >= 0) demoMemory.splice(by, 1)
      demoMemory.splice(r!.at, 0, r!.was)
      return { restored: [`m:${r!.was.id}`], note: lastLang === 'en' ? 'It is back in my memory. Note lines that were removed along with it do not come back.' : '已经放回记忆里了。当初随这条一起从笔记里删掉的那几行不会回来。' }
    },
    async pocket() {
      const rows = demoTodoList()
      const strip = ({ settled: _s, ...r }: (typeof rows)[number]) => r
      return {
        todos: {
          active: rows.filter(r => !r.settled).map(strip),
          settled: rows.filter(r => r.settled).sort((a, b) => b.updated_at - a.updated_at).map(strip),
        },
        portraitPng: DEMO_PORTRAIT_PNG,
      }
    },
    async setTodo(id, status) {
      if (!demoTodoList().some(r => r.id === id)) throw new BackendError('not_found')
      todoSet.set(id, { status, at: now() })
    },
    async uploadChunk(p) {
      const cur = uploads.get(p.id) ?? { id: p.id, draftId: p.draftId, size: p.size, nextOffset: 0, status: 'uploading' as const }
      if (cur.draftId !== p.draftId || cur.size !== p.size || p.offset !== cur.nextOffset) throw new BackendError('invalid_attachment')
      const n = Math.floor((p.contentBase64.length * 3) / 4) - (p.contentBase64.endsWith('==') ? 2 : p.contentBase64.endsWith('=') ? 1 : 0)
      const nextOffset = cur.nextOffset + n
      const next = { ...cur, nextOffset, status: nextOffset >= p.size ? 'ready' as const : 'uploading' as const }
      uploads.set(p.id, next)
      return { ...next }
    },
    async uploadStatus(id, draftId) {
      const cur = uploads.get(id)
      if (!cur || cur.draftId !== draftId) throw new BackendError('not_found')
      return { ...cur }
    },
    async discardUpload(id) { uploads.delete(id) },
    async create({ requestId, text, projectId, isolation, until }) {
      const dup = createdBy.get(requestId)
      if (dup) return { matterId: dup }
      const projectPath = projectId ? entryOptions(lastLang).projects.find(p => p.id === projectId)?.path ?? null : null
      const matterId = `demo${(++seq).toString(16).padStart(4, '0')}`
      createdBy.set(requestId, matterId)
      const ts = now()
      const title = text.trim().slice(0, 40) || text
      const e: Entry = {
        stage: 'working', version: 1, seeded: false,
        evs: [{ kind: 'user', text, createdAt: ts }, { kind: 'tool_call', key: 'creating', createdAt: ts }],
        detail: mkDetail(mkMatter(matterId, 'task', title, 'open', projectPath ?? null, ts),
          // 独立工作区 + until(10-20):演示里也带上,进展页那一行看得见
          { ...taskOf(matterId, title, projectPath ?? '~/Projects/portfolio', 'working', ts),
            ...(projectId && isolation ? { worktree: { branch: `cc/${matterId}`, removed: false, projectId } } : {}),
            ...(projectId && isolation && until ? { until: { command: until.command, maxRounds: until.maxRounds, rounds: 0, status: 'active' as const, lastExit: null, stopReason: null } } : {}) },
          { runId: `run-${matterId}`, inputMode: 'steer' }),
      }
      entries.set(matterId, e); order.unshift(matterId); publish([matterId])
      later(2000, () => { ev(e, 'text', 'created'); e.stage = 'replied'; touch(e, { phase: 'replied', status: 'replied' }); publish([matterId]) })
      return { matterId }
    },
    async devices() {
      const at = new Date(now()).toISOString()
      return [{ id: 'demo0001', created_at: at, last_seen_at: at, ...(deviceLabel ? { label: deviceLabel } : {}), current: true }]
    },
    async renameDevice(label) { deviceLabel = label.trim().slice(0, 24) },
    async registerPush() {},
    async testPush() { return { ok: false, code: 'demo' } },
    async unpair() {},
    async cliSessions() {
      const rows = cli.map(({ summaryKey, ...r }) => ({ ...r, displayName: demoName(r.source), last_summary: summaryKey ? t(lastLang, summaryKey) : null }))
      return rows.sort((a, b) => (Number(b.status === 'waiting') - Number(a.status === 'waiting')) || b.last_event_at - a.last_event_at)
    },
    // 「今天」(演示):与 daemon 同一个分组口径 —— 终端演示会话 + 演示里的一起做,过去 24 小时。
    async today() {
      const n = now(), since = n - DAY
      const needsYou: OverseerTodayT['needsYou'] = [], done: TodayItemT[] = [], running: TodayItemT[] = [], stuck: OverseerTodayT['stuck'] = []
      for (const r of cli) {
        const base: TodayItemT = { source: 'terminal', id: r.session_id, code: r.code, project: r.project, agent: demoName(r.source), title: null,
          summary: r.summaryKey ? t(lastLang, r.summaryKey) : null, at: r.last_event_at, machine: null }
        if (r.status === 'waiting' && r.pending) needsYou.push({ ...base, kind: 'permission', count: 1, replyRef: r.pending.hash ?? null, at: r.pending.since, summary: `${r.pending.tool}: ${r.pending.summary ?? ''}` })
        else if (r.status === 'running') running.push(base)
        else if (r.status === 'idle' && r.last_event_at >= since) done.push(base)
      }
      for (const e of list()) {
        const d = localize(e, lastLang)
        if (d.matter.kind !== 'task' || !d.task) continue
        const base: TodayItemT = { source: 'together', id: d.matter.id, code: d.matter.id, project: (d.task.path.split('/').filter(Boolean).pop() ?? ''), agent: demoName(d.task.providerId),
          title: d.matter.title, summary: null, at: d.task.updatedAt, machine: null }
        const waiting = d.permissions.length + d.questions.length
        if (waiting) needsYou.push({ ...base, kind: d.permissions.length ? 'permission' : 'question', count: waiting, replyRef: null })
        else if (d.task.phase === 'working' || d.task.phase === 'queued') running.push(base)
        else if (d.task.phase === 'replied' && d.task.updatedAt >= since) done.push(base)
        else if ((d.task.phase === 'failed' || d.task.phase === 'interrupted') && d.task.updatedAt >= since) stuck.push({ ...base, reason: d.task.phase })
      }
      needsYou.sort((a, b) => a.at - b.at); done.sort((a, b) => b.at - a.at); running.sort((a, b) => b.at - a.at)
      return { generatedAt: n, since, windowHours: 24, needsYou, done, running, stuck,
        counts: { needsYou: needsYou.length, done: done.length, running: running.length, stuck: stuck.length }, unavailable: [] }
    },
    async home(l): Promise<CompanionHomeT> {
      noteLang(l)
      const events = companionEvents(l)
      const unseen = events.filter(e => seenUntil === null || e.ts > seenUntil)
      return {
        presence: { presence: 'ok', activity: { kind: activityKind(), label: '', since: null },
          news: { unread: unseen.length, latest_kind: unseen[0]?.kind ?? null, latest_title: unseen[0]?.title ?? null } },
        seenUntil, unread: unseen.length, events,
      }
    },
    async markSeen(until) {
      // 与 daemon 同:夹到现在、只前进
      const ms = Date.parse(until)
      if (!Number.isFinite(ms)) throw new BackendError('invalid')
      const clamped = new Date(Math.min(ms, now())).toISOString()
      if (seenUntil === null || clamped > seenUntil) { seenUntil = clamped; queueMicrotask(() => publish([])) }
      return seenUntil
    },
    async cliPermission({ sessionId, hash, decision }) {
      const r = cliGet(sessionId)
      if (r.status !== 'waiting' || !r.pending || (hash && r.pending.hash !== hash)) throw new BackendError('stale')
      r.status = 'running'; r.pending = null; r.last_event_at = now()
      // 允许 ⇒ 接着跑完;拒绝 ⇒ 终端那边停下这一步
      later(2000, () => { r.status = 'idle'; r.last_event_at = now(); if (decision === 'allow') r.summaryKey = 'cliDemoReply' })
    },
    async cliActivity(sessionId) {
      const r = cliGet(sessionId)
      // 每一步的时间定下来就不变(和真的一样):展开的那一步按时间认,每次刷新都变就自己合上了
      const n = activityFrom ??= now(), at = (s: number) => n - s * 1000
      if (r.session_id === 'demo-cli-blog') return ([['you', 'cliBlogYou', 600], ['step', 'cliBlogRead', 580], ['said', 'cliBlogPlan', 540], ['step', 'cliBlogEdit', 420], ['step', 'cliBlogTest', 200], ['said', 'cliBlogLast', 95]] as const)
        .map(([kind, key, ago]) => ({ kind, text: t(lastLang, key), at: at(ago), ...(key in BLOG_DETAIL ? { detail: BLOG_DETAIL[key as keyof typeof BLOG_DETAIL] } : {}) }))
      if (r.session_id !== 'demo-cli-docs') return []
      return ([['you', 'cliActYou', 300], ['step', 'cliActRead', 280], ['said', 'cliActSaid', 250], ['step', 'cliActEdit', 120], ['step', 'cliActRun', 40]] as const)
        .map(([kind, key, ago]) => ({ kind, text: t(lastLang, key), at: at(ago),
          ...(key === 'cliActYou' ? { id: 'demo1', images: 1 } : {}),
          ...(key === 'cliActEdit' ? { detail: '- ## 安装(七步)\n+ ## 安装(三步)' } : key === 'cliActRun' ? { detail: 'docs ok · 0 broken links' } : {}) }))
    },
    async cliImageChunk(p) {
      if (p.sessionId !== 'demo-cli-docs' || p.stepId !== 'demo1' || p.index !== 0 || p.offset !== 0) throw new BackendError('not_found')
      const size = base64ToBytes(DEMO_STICKER.data).length
      return { name: 'picture.png', mime: DEMO_STICKER.mime, size, sha256: DEMO_STICKER_SHA256, offset: 0, nextOffset: size, contentBase64: DEMO_STICKER.data }
    },
    async cliSay(sessionId, text, images) {
      const r = cliGet(sessionId)
      if (!text.trim() && !images?.attachmentIds.length) throw new BackendError('invalid')
      if (r.live_window && r.status !== 'waiting') {
        // 开着窗口:收下即回 say_id,后台「送进窗口」;同一条又说一句 ⇒ 旧那句的结果不覆盖新的
        const id = `demo-say-${++saySeq}`
        r.last_say = { id, state: 'sending', at: now() }
        later(1500, () => { if (r.last_say?.id === id) r.last_say = { id, state: 'sent', at: now() } })
        if (r.status !== 'running') { r.status = 'running'; r.last_event_at = now(); r.last_prompt_at = now() }
        later(3000, () => { r.status = 'idle'; r.last_event_at = now(); r.summaryKey = 'cliDemoReply' })
        return { sayId: id }
      }
      if (r.status === 'running' || r.status === 'waiting') throw new BackendError('busy')
      if (r.status === 'ended') throw new BackendError('cli_ended')
      r.status = 'running'; r.last_event_at = now(); r.last_prompt_at = now()
      later(3000, () => { r.status = 'idle'; r.last_event_at = now(); r.summaryKey = 'cliDemoReply' })
      return { sayId: null }
    },
    setActive() {},
    dispose() {},
    reset() { notebook.reset(); seedCheckup(); topicTitles.clear();topicDeleted.clear();topicMerged.clear();topicWrong=false;topicOpened.clear(); topicReceipts.clear(); topicRevision = 0; epoch++; seq = 0; activityFrom = null; cli = seedCli(); createdBy = new Map(); saidBy = new Map(); adopted = new Map(); handedBy = new Map(); jobPaused = new Map(); jobRemoved = new Set(); pluginOn.clear(); pluginAdded.clear(); pullGone.clear(); pullFixed.clear(); todoSet = new Map(); deviceLabel = ''; reviewMarks.clear(); seed(); publish([...order]) },
  }
}
