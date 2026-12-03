// Synthetic IPC for the isolated WebKit desk acceptance. This module never calls the native host.
const initialModel = 'gemini-4-carbon-medium'
const allowedModel = 'gemini-4-hydrogen-medium'
let model = initialModel
let entryReads = 0
const modelChanges = []
const id = 'qa-owner'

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

function read(path) {
  switch (path) {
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
      return { places: [] }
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
  if (args.method === 'GET') return read(url.pathname)
  if (args.method === 'POST' && url.pathname === '/v1/model' && url.searchParams.get('settings') === '1') {
    const choice = JSON.parse(args.body)
    if (choice.provider === 'agy' && choice.model === allowedModel && (choice.scope === undefined || choice.scope === 'provider')) {
      model = choice.model
      modelChanges.push({ provider: choice.provider, model })
      return { ok: true, provider: 'agy', model }
    }
  }
  throw Error('Write unavailable in desktop QA')
}

export function formatInvokeError(error) {
  return error instanceof Error ? error.message : String(error)
}

window.__ccDeskQAReceipt = () => ({ modelChanges: modelChanges.slice(), entryReads })
