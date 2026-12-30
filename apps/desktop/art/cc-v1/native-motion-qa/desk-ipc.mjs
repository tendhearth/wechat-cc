// Synthetic IPC for the isolated WebKit desk acceptance. This module never calls the native host.
// Every page of the staged desk imports it as ./ipc.js, so the island window (island.html) gets its two daemon
// routes from here too: GET /v1/subscribe/terminal and POST /v1/cli/focus, both canned. The island's own native
// commands (island_layout, island_set_size) do not pass through this file; the page sends those to the host itself.
const initialModel = 'gemini-4-carbon-medium'
const allowedModel = 'gemini-4-hydrogen-medium'
let model = initialModel
let entryReads = 0
let reviewing = true
const modelChanges = []
const sayAttempts = []
const id = 'qa-owner'
const day = 86_400_000
const now = Date.now()
const sessions = [
  { sessionId: 'qa-review-40', matterId: 'dead0040', agent: 'codex', title: '提交外测审核', updatedAt: now - day },
  { sessionId: 'qa-review-37', agent: 'claude', title: '查询审核', updatedAt: now - 9 * day },
].map(session => ({ ...session, status: 'replied', endedAt: null }))

// —— The island's terminal topic. Two sessions, one waiting. Nothing here is a real session, command or machine. ——
// terminal_app names no real app, so "the terminal was in front for five seconds" can never acknowledge the ask by accident.
const ISLAND_COMMAND = 'bun run qa-island-probe'
const islandDefaults = () => [
  { session_id: 'qa-island-wait', code: 'qa-island-wait', source: 'claude', displayName: 'Claude Code', status: 'waiting', stale: false,
    project: 'qa-island-project', cwd: '/qa/island-project', machine: 'qa', origin_agent: null, last_summary: null,
    last_event_at: now - 2 * 60_000, last_prompt_at: now - 5 * 60_000, created_at: now - 3_600_000,
    pending: { tool: 'Bash', summary: ISLAND_COMMAND, since: now - 2 * 60_000 }, can_focus: true, terminal_app: 'qa.island.no-such-terminal' },
  { session_id: 'qa-island-run', code: 'qa-island-run', source: 'codex', displayName: 'Codex', status: 'running', stale: false,
    project: 'qa-island-other', cwd: '/qa/island-other', machine: 'qa', origin_agent: null, last_summary: null,
    last_event_at: now - 60_000, last_prompt_at: now - 3 * 60_000, created_at: now - 3_600_000, pending: null },
]
const island = { cursor: 1, sessions: islandDefaults(), reads: 0, focus: [] }

// Same contract as the daemon's topic: no `since` answers at once; an unchanged cursor waits for a change, at most wait_ms.
async function islandTopic(query) {
  island.reads++
  const since = query.get('since')
  const deadline = Date.now() + Math.min(Number(query.get('wait_ms') ?? 0) || 0, 25_000)
  while (since !== null && Number(since) === island.cursor && Date.now() < deadline) await new Promise(done => setTimeout(done, 50))
  return { cursor: island.cursor, sessions: island.sessions.map(row => ({ ...row })) }
}

function islandFocus(body) {
  const request = JSON.parse(body)
  if (typeof request?.session_id !== 'string') throw Error('Write unavailable in desktop QA')
  island.focus.push({ session_id: request.session_id })
  const row = island.sessions.find(candidate => candidate.session_id === request.session_id)
  // Nothing is focused: there is no terminal here. The reply only has the shape the daemon gives.
  return row?.can_focus ? { ok: true, method: 'select' } : { ok: false, method: 'none', reason: 'not_found' }
}

const doctor = {
  ready: true, runtime: 'source', wslDetected: false, stateDir: '/qa/synthetic',
  checks: {
    bun: { ok: true }, git: { ok: true }, claude: { ok: false }, codex: { ok: true }, provider: { ok: true, provider: 'agy' },
    accounts: { ok: true, count: 1, items: [{ id, botId: id, userId: id }] },
    access: { ok: true, dmPolicy: 'allowlist', allowFromCount: 1 },
    daemon: { alive: true, pid: 12345 }, service: { installed: true, kind: 'launchagent' },
  },
  userNames: { [id]: 'QA owner' }, nextActions: [], expiredBots: [],
}

const catalog = [
  { id: initialModel, displayName: 'Gemini 4 Carbon (Medium)', reasoningEfforts: [] },
  { id: allowedModel, displayName: 'Gemini 4 Hydrogen (Medium)', reasoningEfforts: [] },
]
// 设置里的「谁来做」:一件活、一家 AI,够走一遍「展开、换模型、看到换好了」。
function assignments() {
  const agy = { id: 'agy', name: 'Gemini', model }
  return { ok: true,
    rows: [{ id: 'chat', auto: false, now: agy, ownModel: model, why: 'chosen', automatic: agy, options: [agy] }],
    base: { now: agy, options: [agy], models: [{ ...agy, own: null, canClear: false }] } }
}

function read(url) {
  switch (url.pathname) {
    case '/v1/assignments':
      return assignments()
    case '/v1/workbench/models':
      return { catalog: { source: 'native', models: catalog } }
    case '/v1/workbench/entry-options':
      if (++entryReads === 1) throw Error('Synthetic entry options outage')
      return {
        status: 'ready', defaultProviderId: 'codex', projects: [],
        providers: [{ id: 'codex', displayName: 'Codex', available: true, capabilities: { features: {} } }],
      }
    case '/v1/workbench':
      return { tasks: [], projects: [], providers: [], defaultProvider: 'codex' }
    case '/v1/places':
      return { version: 'desk-qa-v2', places: [{ key: 'p:0000000000000001', name: 'melu',
        line: '提交外测审核', status: 'replied', moving: false, waiting: null, unseen: false, updatedAt: now - day,
        progress: { state: 'reported', at: now - day, summary: '已有回报', next: '核对结果', active: 0, blocked: 0,
          target: { kind: 'terminal', id: sessions[0].sessionId } },
        sessions, sessionIds: sessions.map(s => s.sessionId), matterIds: ['dead0040'], messageIds: [],
        recap: { source: 'cc', sessionId: sessions[0].sessionId, text: 'build 40 已提交外测审核。',
          at: now - day, awayFrom: now - 2 * day },
      }, {
        key: 'p:0000000000000002', name: '登录', line: '手机登录验证', status: 'failed', waiting: null,
        updatedAt: now, unseen: true, moving: false, alsoChanged: 1,
        matterIds: ['dead0002', 'dead0001'], sessionIds: [], messageIds: [],
        progress: { state: 'failed', at: now - 600000, summary: '没做成', next: '先排查原因', blocked: 1, active: 0,
          target: { kind: 'matter', id: 'dead0001' }, other: { state: 'reported', summary: '已有回报', line: '修改登录页文案' } },
      }] }
    case '/v1/matter':
      return url.searchParams.get('id') === 'dead0040' ? {
        matter: { id: 'dead0040', kind: 'terminal', title: '外测审核' },
        bindings: ['qa-review-notes', 'qa-review-40'].map(surfaceKey => ({ surface: 'cli', surfaceKey })),
        items: [], turns: [],
      } : {}
    case '/v1/cli/sessions':
      return { ok: true, sessions: sessions.map(s => ({ session_id: s.sessionId, source: s.agent,
        status: s.sessionId === 'qa-review-40' && reviewing ? 'running' : 'idle',
        ...(s.sessionId === 'qa-review-40' ? { terminal: { term_program: 'Apple_Terminal' }, can_focus: true } : {}),
        pending: null, stale: false, live_window: s.sessionId !== 'qa-review-40', last_event_at: s.updatedAt })) }
    case '/v1/cli/activity': {
      const source = sessions.find(s => s.sessionId === url.searchParams.get('session_id'))
      if (!source) return { ok: false, error: 'not_found' }
      const old = source.agent === 'claude'
      return { ok: true, earlier: null, items: [
        ...(old ? [{ id: 's1', kind: 'step', notice: 'claude_compaction', text: 'Claude 恢复了上下文',
          full: '<system-reminder>测试恢复记录</system-reminder>', at: source.updatedAt }] : []),
        ...(!old ? [{ id:'project-context', kind:'step', notice:'codex_instructions', text:'Codex 加载了项目说明',
          full:'# AGENTS.md instructions for /qa/melu\n<INSTRUCTIONS>合成项目约定</INSTRUCTIONS>', at:source.updatedAt }] : []),
        { id: 's2', kind: 'said', text: old ? 'build 37 还在等审核。' : 'build 40 已提交。', at: source.updatedAt },
        ...(old ? [] : [
          { id: 's3', kind: 'step', text: '读取提交回执', at: source.updatedAt + 1000 },
          { id: 's4', kind: 'step', text: 'Opened review settings', detail:'::browser-complete{title="Opened review settings"}', at: source.updatedAt + 2000 },
        ]),
      ] }
    }
    case '/v1/companion/presence':
      return { presence: 'ok', activity: { kind: 'idle' }, news: { unread: 0 } }
    case '/v1/subscribe/terminal':
      return islandTopic(url.searchParams)
    default:
      return {}
  }
}

export async function invoke(command, args = {}) {
  if (command === 'wechat_cli_json') {
    if (args.args?.[0] === 'doctor') return doctor
    if (args.args?.[0] === 'provider' && args.args[1] === 'show') return { provider: 'agy' }
  }
  if (command !== 'daemon_request') throw Error('Command unavailable in desktop QA')
  const url = new URL(args.path, 'http://127.0.0.1')
  if (url.origin !== 'http://127.0.0.1') throw Error('Unexpected desktop QA route origin')
  if (args.method === 'GET') return read(url)
  if (args.method === 'POST' && url.pathname === '/v1/assignments' && url.search === '') {
    const choice = JSON.parse(args.body)
    if (choice.job === 'chat' && choice.provider === 'agy' && choice.model === allowedModel) {
      model = choice.model
      modelChanges.push({ job: choice.job, provider: choice.provider, model })
      return assignments()
    }
  }
  if (args.method === 'POST' && url.pathname === '/v1/cli/focus' && url.search === '') return islandFocus(args.body)
  if (args.method === 'POST' && url.pathname === '/v1/cli/session-say') {
    const reply = JSON.parse(args.body)
    sayAttempts.push(reply)
    if (!reviewing && reply.session_id === 'qa-review-40' && reply.text === '请再核对外测状态') {
      return {ok:true, accepted:true}
    }
  }
  throw Error('Write unavailable in desktop QA')
}

export function formatInvokeError(error) {
  return error instanceof Error ? error.message : String(error)
}

window.__ccDeskQAReceipt = () => ({ modelChanges: modelChanges.slice(), entryReads, sayAttempts:sayAttempts.slice() })
window.__ccDeskQAFinishReview = () => { reviewing = false }
// The island acceptance reads what the page asked of the fake daemon, and can stage the next state of the topic.
window.__ccDeskQAIsland = {
  command: ISLAND_COMMAND,
  receipt: () => ({ cursor: island.cursor, reads: island.reads, focus: island.focus.slice(), sessions: island.sessions.map(row => row.session_id) }),
  /** Replace the canned sessions; the topic's cursor moves, so the page's waiting request returns with them. */
  setSessions(rows) {
    if (!Array.isArray(rows) || rows.length > 30 || rows.some(row => !row || typeof row !== 'object' || Array.isArray(row))) throw Error('Invalid QA island sessions')
    island.sessions = rows.map(row => ({ ...row }))
    island.cursor++
  },
}
