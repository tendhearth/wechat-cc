// Synthetic IPC for the isolated WebKit desk acceptance. This module never calls the native host.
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

const doctor = {
  ready: true, runtime: 'source', wslDetected: false, stateDir: '/qa/synthetic',
  checks: {
    bun: { ok: true }, git: { ok: true }, provider: { ok: true, provider: 'agy' },
    accounts: { ok: true, count: 1, items: [{ id, botId: id, userId: id }] },
    access: { ok: true, dmPolicy: 'allowlist', allowFromCount: 1 },
    daemon: { alive: true, pid: 12345 }, service: { installed: true, kind: 'launchagent' },
  },
  userNames: { [id]: 'QA owner' }, nextActions: [], expiredBots: [],
}

function read(url) {
  switch (url.pathname) {
    case '/v1/model':
      return {
        provider: 'agy', model, canClear: false, providers: ['agy'],
        catalog: { models: [
          { id: initialModel, displayName: 'Gemini 4 Carbon (Medium)' },
          { id: allowedModel, displayName: 'Gemini 4 Hydrogen (Medium)' },
        ] },
      }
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
        line: null, status: 'replied', moving: false, waiting: null, unseen: false, updatedAt: now - day,
        sessions, sessionIds: sessions.map(s => s.sessionId), matterIds: ['dead0040'], messageIds: [],
        recap: { source: 'cc', sessionId: sessions[0].sessionId, text: 'build 40 已提交外测审核。',
          at: now - day, awayFrom: now - 2 * day },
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
  if (args.method === 'POST' && url.pathname === '/v1/model' && url.searchParams.get('settings') === '1') {
    const choice = JSON.parse(args.body)
    if (choice.provider === 'agy' && choice.model === allowedModel && (choice.scope === undefined || choice.scope === 'provider')) {
      model = choice.model
      modelChanges.push({ provider: choice.provider, model })
      return { ok: true, provider: 'agy', model }
    }
  }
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
