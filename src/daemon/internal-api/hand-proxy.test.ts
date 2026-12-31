import type { AssignmentsPort } from '../../ports/assignments'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CompanionConverseResponse, WorkbenchListResponse } from '@wechat-cc/protocol/desktop-api'
import { createYiHub } from '../../app/yi-hub'
import { createYiHand } from '../../app/yi-hand'
import { buildResponse, parseMessage, parseReconcileInfo } from '../../domain/yi-protocol'
import { memoryRoutes } from '../../features/memory'
import { portraitRoutes } from '../../features/memory/portrait-routes'
import { makeHandEntryHome } from '../../features/phone/hand-entry'
import { makeSettingsPanel } from '../../features/phone/settings-panel'
import { createInternalApi, type InternalApi } from './index'
import { createHandProxy } from './hand-proxy'
import { openTestDb } from '../../lib/db'

const OWNER = 'owner_chat@im.wechat'

const whose = (id: string): AssignmentsPort => ({ view: () => [], base: () => ({ now: { id, name: id, model: null }, options: [], models: [] }), set: async () => null, setDefault: async () => null })

describe('hand-proxy two-daemon E2E (手桌面主入口)', () => {
  const dirs: string[] = []
  const stops: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (stops.length) await stops.pop()!()
    while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
  })

  function seedDir(tag: string): string {
    const dir = mkdtempSync(join(tmpdir(), tag))
    dirs.push(dir)
    mkdirSync(join(dir, 'memory', OWNER), { recursive: true })
    writeFileSync(join(dir, 'agent-config.json'), JSON.stringify({ provider: 'claude', bot_name: 'CC' }))
    return dir
  }

  async function apiFetch(port: number, token: string, method: string, path: string, body?: unknown, headers?: Record<string, string>) {
    return fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...headers,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
  }

  async function setupTwoDaemons(opts: { initialOwn?: boolean; handDesk?: boolean } = {}) {
    const homeDir = seedDir('home-daemon-')
    const handDir = seedDir('hand-daemon-')
    let ownActive = opts.initialOwn ?? true

    const homeSay = vi.fn()
    const uploadedChunks: Array<Record<string, unknown>> = []
    const corrected: Array<{ id: string; verdict: string }> = []
    // 家里那份「CC 眼中的主人」
    const homeMemory = join(homeDir, 'memory', OWNER)
    mkdirSync(homeMemory, { recursive: true })
    for (const n of ['a', 'b', 'c']) writeFileSync(join(homeMemory, `${n}.md`), '- 少客套\n')
    const generateProfile = vi.fn(async () => {
      writeFileSync(join(homeMemory, '_profile.json'), JSON.stringify({ version: 1, generatedAt: '2026-12-27T00:00:00Z', insight: '先说结论的人', summary: '' }))
      return { written: { path: '_profile.json', bytesWritten: 1 } } as never
    })
    let lastSayReqId = ''

    const homePlaces = {
      version: 'h-v1',
      places: [{ key: 'home-proj', name: '家里的项目', path: null, open: 1, running: 0, recentAt: 100, status: 'idle', unread: 0, sessions: [], matters: [], items: [] }],
      order: ['home-proj'],
      updatedAt: 100,
    }
    const homeRoster = {
      version: 'r-v1',
      entries: [{ key: 'home-proj', name: '家里的项目', open: 1, running: 0, recentAt: 100 }],
      updatedAt: 100,
    }

    const chatModel = (provider: string, globalModel: string | null) => {
      let pin: { provider: string; model: string | null } | null = null
      return { ownerChatId: () => OWNER,
        current: () => ({ mode: 'solo', provider: pin?.provider ?? provider, model: pin?.model ?? null, globalModel, providers: [{ id: 'claude', name: 'Claude' }, { id: 'openai', name: 'API' }] }),
        set: (_chat: string, p: string, model: string | null) => { pin = { provider: p, model } } }
    }
    const homeModel = chatModel('openai', 'Qwen3.8'), handModel = chatModel('claude', null)
    const homeDb = openTestDb()
    stops.push(async () => homeDb.close())
    const homeApi = createInternalApi({
      stateDir: homeDir,
      daemonPid: 1,
      ownerChatModel: homeModel,
      db: homeDb,
      resolveAdminChatId: () => OWNER,
      places: { read: () => homePlaces, openRecap: () => ({ writing: true }) } as never,
      roster: { read: () => homeRoster } as never,
      matters: {
        list: () => [{ id: 'm1', kind: 'task', title: '家里任务', status: 'open', createdAt: 10, updatedAt: 20 }],
        phoneMayOpen: () => true,
        seenOnPhone: () => {},
        detail: async () => ({ task: { status: 'running' }, permissions: [], questions: [] }),
        conversationWindow: async () => ({
          scope: 'owner',
          messages: [{ messageId: 'msg-1', kind: 'user', text: '家里早安', createdAt: 10 }],
          earlier: null,
          later: null,
        }),
      } as never,
    }, { responseContracts: false })

    homeApi.provide({ assignments: whose('home') })
    homeApi.mount('terminal', {
      'GET /v1/cli/activity': async () => ({ status: 409, body: { ok: false, error: 'cli_session_remote' } }),
      'GET /v1/cli/session-image': async () => ({ status: 409, body: { ok: false, error: 'cli_session_remote' } }),
      'GET /v1/cli/helpers': async (q) => ({ status: 200, body: { ok: true, helpers: [{ id: `home:${q.get('session_id')}` }] } }),
      // 家里会把话转给会话所在的那台:谁先问家里,谁就可能把同一句送两遍
      'POST /v1/cli/session-say': async (_q, body) => ({ status: 200, body: { ok: true, accepted: true, via: `home:${(body as { session_id: string }).session_id}` } }),
      'GET /v1/cli/sessions': async () => ({
        status: 200,
        body: {
          sessions: [{ session_id: 's-shared', provider: 'claude', title: '一起写代码', updated_at: 200 },
            { session_id: 's-reopened', status: 'ended', last_event_at: 1, matter_id: 'm1' }],
          names: { claude: 'Claude' },
        },
      }),
    })
    homeApi.mount('memory', {
      'GET /v1/subscribe/topics': async (q) => ({
        status: 200,
        body: { version: 't1', waitMs: Number(q.get('wait_ms') ?? '0'), topics: {} },
      }),
      ...memoryRoutes({ stateDir: homeDir, memoryLlm: () => null, memoryNightly: () => ({
        curatedView: () => ({ updated_at: '2026-12-18T10:00:00.000Z', sections: [{ name: '偏好', items: [{ id: 'i1', text: '少客套', kind: 'pref', source: 'chat' }] }] }),
        correct: async (id: string, verdict: string) => { corrected.push({ id, verdict }); return { text: '已改' } },
      }) as never }),
      ...portraitRoutes({ stateDir: homeDir, db: homeDb, memoryLlm: () => ({ generateProfile, generatePortrait: async () => ({ ok: true }) }), resolveAdminChatId: () => OWNER, log: () => {}, projectsRoot: join(homeDir, 'no-projects') }),
    })

    const homePanel = makeSettingsPanel({
      stateDir: homeDir,
      ownerChatId: () => OWNER,
      chatPrefs: { get: () => ({}), set: () => ({}) },
      getUserName: () => '主人',
      setUserName: async () => {},
      log: () => {},
      v1: (req, caller, opts2) => homeApi.panelDispatch(req, caller, opts2),
      uploads: {
        chunk: (p) => { uploadedChunks.push(p as unknown as Record<string, unknown>); return { id: p.id, draftId: p.draftId, name: p.name, mime: p.mime, size: p.size, received: p.offset + Buffer.from(p.contentBase64, 'base64').byteLength, status: 'ready' } as never },
        status: ({ id, draftId }) => ({ id, draftId, name: 'shot.png', mime: 'image/png', size: 8, received: 8, status: 'ready' } as never),
      },
      chat: {
        owner: () => ({ matterId: 'owner-m', chatId: OWNER, title: '跟 CC 说' }),
        history: async () => ([
          {
            id: 'reply-1',
            chatId: OWNER,
            senderId: 'cc',
            direction: 'out',
            text: '收到啦',
            ts: new Date(200).toISOString(),
            extras: JSON.stringify({ narration: ['查了家里记忆'], attachments: [] }),
          } as never,
        ]),
        chat: {
          say: (requestId, text, materials) => {
            lastSayReqId = requestId
            homeSay(OWNER, text, requestId, materials?.attachmentIds)
            return { requestId, matterId: 'owner-m', text, status: 'replied', since: 200 }
          },
          state: () => ({ pending: null, failed: null }),
          receipt: (requestId) => requestId === lastSayReqId ? { requestId, status: 'replied', since: 200 } : null,
          pendingMatter: () => null,
        },
      },
    })

    const hub = createYiHub()
    hub.setDeskHttpHandler(makeHandEntryHome({
      isOwnActive: (id) => id === 'mbp' && ownActive,
      handleHandRequest: (req) => homePanel.handleHandRequest(req),
    }))

    const hand = createYiHand({ handId: 'mbp', authToken: 't'.repeat(16), capabilities: ['exec'], onExec: async () => ({ ok: true, response: 'ok' }) })

    const connectPair = async (deskCap: boolean) => {
      let alive = true
      const hubSend = (raw: string) => {
        if (!alive) return
        void hand.onMessage(raw).then(frames => {
          for (const f of frames) if (alive) hub.onMessage('mbp', f, hubSend)
        })
      }
      hub.attach('mbp', hubSend, () => { alive = false; hand.setOutbound(null) })
      hand.setOutbound((raw) => {
        if (!alive) return
        hub.onMessage('mbp', raw, hubSend)
      }, 'relay')
      const hello = parseMessage(hand.helloFrame())
      if (hello.kind !== 'request') throw new Error('expected hello')
      hub.reconcileHand('mbp', parseReconcileInfo(hello.params))
      await hand.onMessage(buildResponse(hello.id, { sessionId: 's-live', cli: true, ...(deskCap ? { desk: true } : {}) }))
    }

    const onNotOwn = vi.fn()
    const handProxy = createHandProxy({
      hand,
      onNotOwn,
      focusMetadata: (id) => id === 's-shared' ? { can_focus: true, local_pid: 42 } : undefined,
      pollIntervalMs: 30,
    })

    const localPlaces = {
      version: 'loc-v1',
      places: [{ key: 'local-only', name: '手边草稿', path: null, open: 1, running: 0, recentAt: 50, status: 'idle', unread: 0, sessions: [], matters: [], items: [] }],
      order: ['local-only'],
      updatedAt: 50,
    }
    const localRoster = {
      version: 'loc-r1',
      entries: [{ key: 'local-only', name: '手边事务', open: 1, running: 0, recentAt: 50 }],
      updatedAt: 50,
    }
    const localApi: InternalApi = createInternalApi({
      stateDir: handDir,
      daemonPid: 2,
      subsystems: () => [
        { name: 'workbench', state: 'off', sinceIso: new Date().toISOString() },
        { name: 'memory', state: 'off', sinceIso: new Date().toISOString() },
      ],
      places: { read: () => localPlaces } as never,
      roster: { read: () => localRoster } as never,
      ownerChatModel: handModel,
      handProxy,
    }, { responseContracts: false })

    localApi.provide({ assignments: whose('here') })
    localApi.mount('terminal', {
      'POST /v1/cli/session-say': async (_q, body) => (body as { session_id: string }).session_id === 's-home'
        ? { status: 404, body: { ok: false, error: 'not_found' } }
        : { status: 200, body: { ok: true, accepted: true, here: (body as { session_id: string }).session_id } },
      'GET /v1/cli/activity': async (q) => q.get('session_id') === 's-local-only'
        ? { status: 200, body: { ok: true, items: [{ kind: 'you', text: '手边说的' }] } } : { status: 404, body: { ok: false, error: 'not_found' } },
      'GET /v1/cli/session-image': async (q) => q.get('session_id') === 's-local-only'
        ? { status: 200, body: { ok: true, name: '图片 1.png' } } : { status: 404, body: { ok: false, error: 'not_found' } },
      'GET /v1/cli/helpers': async (q) => q.get('session_id') === 's-local-only'
        ? { status: 200, body: { ok: true, helpers: [{ id: 'here' }] } } : { status: 404, body: { ok: false, error: 'not_found' } },
      'GET /v1/cli/sessions': async () => ({
        status: 200,
        body: { sessions: [{ session_id: 's-local-only', provider: 'claude', title: '手边终端', updated_at: 50 }, { session_id: 's-reopened', status: 'running', last_event_at: 2 }] },
      }),
    })

    await connectPair(opts.handDesk ?? true)
    const { port, operatorTokenFilePath } = await localApi.start()
    const opToken = readFileSync(operatorTokenFilePath, 'utf8').trim()
    stops.push(async () => {
      handProxy.dispose()
      hub.dispose()
      await localApi.stop({ unlinkToken: true })
    })

    return {
      port,
      opToken,
      hub,
      hand,
      handProxy,
      onNotOwn,
      connectPair,
      setOwnActive: (v: boolean) => { ownActive = v },
      homeSay,
      uploadedChunks,
      corrected,
      homeModel,
      handModel,
    }
  }

  it('我的电脑在线走通聊天(含发图分块)/记忆桥接/工作台/topics限帽/places+roster ETag/cli合并，并过响应契约', async () => {
    const env = await setupTwoDaemons({ initialOwn: true, handDesk: true })

    // 1. owner-chat window
    const winRes = await apiFetch(env.port, env.opToken, 'GET', '/v1/matter/owner-chat/window')
    expect(winRes.status).toBe(200)
    expect(await winRes.json()).toMatchObject({ messages: [{ messageId: 'msg-1', text: '家里早安' }] })

    // 2. POST /v1/companion/converse with text + image attachment (chunk upload + say + poll + response contract)
    const tinyPngB64 = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).toString('base64')
    const convRes = await apiFetch(env.port, env.opToken, 'POST', '/v1/companion/converse', {
      text: '帮我看看这张图',
      images: [{ mime: 'image/png', data_b64: tinyPngB64, name: 'shot.png' }],
    })
    expect(convRes.status).toBe(200)
    const convJson = CompanionConverseResponse.parse(await convRes.json())
    expect(convJson).toEqual({ ok: true, reply: '收到啦', attachments: [], narration: ['查了家里记忆'] })
    expect(env.uploadedChunks).toHaveLength(1)
    expect(env.homeSay).toHaveBeenCalledWith(OWNER, '帮我看看这张图', expect.any(String), [expect.any(String)])

    // 3. 新记忆页(2026-12-25):这台当手时读的、改的都是家里那份
    const curated = await apiFetch(env.port, env.opToken, 'GET', '/v1/memory/curated')
    expect(curated.status).toBe(200)
    expect(await curated.json()).toMatchObject({ ok: true, sections: [{ items: [{ text: '少客套' }] }] })
    const fix = await apiFetch(env.port, env.opToken, 'POST', '/v1/memory/correct', { id: 'aa01', verdict: 'wrong' })
    expect(fix.status).toBe(200)
    expect(env.corrected).toEqual([{ id: 'aa01', verdict: 'wrong' }])
    // CC 眼中的你(2026-12-27):看的、更新的也是家里那份 —— 以前「更新画像」落在这台自己那份空的上
    const portrait = async () => (await apiFetch(env.port, env.opToken, 'GET', '/v1/memory/portrait/view')).json()
    expect(await portrait()).toMatchObject({ ok: true, words: null, updating: false })
    expect((await apiFetch(env.port, env.opToken, 'POST', '/v1/memory/portrait/update')).status).toBe(200)
    await vi.waitFor(async () => expect(await portrait()).toMatchObject({ updating: false, failed: null, words: { insight: '先说结论的人' } }), { timeout: 5_000 })
    // 聊天框的模型菜单(2026-12-25):读的、换的都是家里那条对话的,这台自己的不动
    const model = await apiFetch(env.port, env.opToken, 'GET', '/v1/matter/owner-chat/model')
    expect(await model.json()).toMatchObject({ ok: true, provider: 'openai', model: null, globalModel: 'Qwen3.8' })
    const pick = await apiFetch(env.port, env.opToken, 'POST', '/v1/matter/owner-chat/model', { provider: 'openai', model: 'KIMI' })
    expect(await pick.json()).toMatchObject({ ok: true, model: 'KIMI' })
    expect([env.homeModel.current().model, env.handModel.current().model]).toEqual(['KIMI', null])

    // 4. GET /v1/workbench bridges home /v1/matters and satisfies WorkbenchListResponse contract
    const wbRes = await apiFetch(env.port, env.opToken, 'GET', '/v1/workbench?limit=50')
    expect(wbRes.status).toBe(200)
    const wbJson = WorkbenchListResponse.parse(await wbRes.json())
    expect(wbJson).toMatchObject({ tasks: [{ id: 'm1', title: '家里任务', status: 'running' }], canWechat: false })

    // 5. GET /v1/subscribe/topics caps wait_ms at 12_000
    const topicsRes = await apiFetch(env.port, env.opToken, 'GET', '/v1/subscribe/topics?wait_ms=90000')
    expect(topicsRes.status).toBe(200)
    expect((await topicsRes.json() as { waitMs: number }).waitMs).toBe(12_000)

    // 6. GET /v1/places & GET /v1/roster namespace ETag with home: and preserve 304 on matching home: tag
    const places1 = await apiFetch(env.port, env.opToken, 'GET', '/v1/places')
    expect(places1.status).toBe(200)
    expect(places1.headers.get('etag')).toBe('home:h-v1')
    expect(await places1.json()).toMatchObject({ version: 'home:h-v1', places: [{ key: 'home-proj' }] })
    const places304 = await apiFetch(env.port, env.opToken, 'GET', '/v1/places', undefined, { 'if-none-match': 'home:h-v1' })
    expect(places304.status).toBe(304)

    const roster1 = await apiFetch(env.port, env.opToken, 'GET', '/v1/roster')
    expect(roster1.status).toBe(200)
    expect(roster1.headers.get('etag')).toBe('home:r-v1')

    // 7. GET /v1/cli/sessions merges home sessions with hand's local focusMetadata & local-only sessions
    const sessRes = await apiFetch(env.port, env.opToken, 'GET', '/v1/cli/sessions')
    expect(sessRes.status).toBe(200)
    expect(await sessRes.json()).toMatchObject({
      sessions: [
        { session_id: 's-shared', can_focus: true, local_pid: 42 },
        // 刚在这台接着说的:家里还没听说,以这台为准
        { session_id: 's-reopened', status: 'running', matter_id: 'm1' },
        { session_id: 's-local-only' },
      ],
    })
  })

  it('这台自己的会话:家里说「在别的电脑上」就读这台的;两边都没有照家里说的;小卡问家里', async () => {
    const { port, opToken } = await setupTwoDaemons()
    const get = async (path: string) => { const r = await apiFetch(port, opToken, 'GET', path); return { status: r.status, body: await r.json() } }
    expect(await get('/v1/cli/activity?session_id=s-local-only')).toMatchObject({ status: 200, body: { items: [{ text: '手边说的' }] } })
    expect(await get('/v1/cli/session-image?session_id=s-local-only&id=1&i=0')).toMatchObject({ status: 200, body: { name: '图片 1.png' } })
    expect(await get('/v1/cli/activity?session_id=s-third')).toEqual({ status: 409, body: { ok: false, error: 'cli_session_remote' } })
    // 小助手的记录只在跑它的那台:这台有就不问家里;这台不认识才问
    expect(await get('/v1/cli/helpers?session_id=s-local-only')).toMatchObject({ status: 200, body: { helpers: [{ id: 'here' }] } })
    expect(await get('/v1/cli/helpers?session_id=s-home')).toMatchObject({ status: 200, body: { helpers: [{ id: 'home:s-home' }] } })
    const said = await apiFetch(port, opToken, 'POST', '/v1/cli/session-say', { session_id: 's-reopened', text: '接着做' })
    expect({ status: said.status, body: await said.json() }).toEqual({ status: 200, body: { ok: true, accepted: true, here: 's-reopened' } })
    // 这台不认识的才交给家里
    const athome = await apiFetch(port, opToken, 'POST', '/v1/cli/session-say', { session_id: 's-home', text: '接着做' })
    expect({ status: athome.status, body: await athome.json() }).toEqual({ status: 200, body: { ok: true, accepted: true, via: 'home:s-home' } })
    expect(await get('/v1/cli/return?session_id=s-local-only')).toEqual({ status: 200, body: { ok: true, writing: true, decided: [] } })
  })

  it('谁来做:问的是家里;带 here=1 问这台自己,家里没连上也答得出', async () => {
    const { port, opToken } = await setupTwoDaemons()
    const now = async (path: string) => (await (await apiFetch(port, opToken, 'GET', path)).json()).base.now.id
    expect(await now('/v1/assignments')).toBe('home')
    expect(await now('/v1/assignments?here=1')).toBe('here')
  })

  it('帮手拒访(not_own)触发回调；实时撤销踢掉流；断线回退本地且不串 home ETag；旧主脑 unsupported；单机无影响', async () => {
    const env = await setupTwoDaemons({ initialOwn: false, handDesk: true })

    // 1. Helper (own=false) -> 403 not_own_computer + onNotOwn invoked
    const wbDenied = await apiFetch(env.port, env.opToken, 'GET', '/v1/workbench')
    expect(wbDenied.status).toBe(403)
    expect(await wbDenied.json()).toEqual({ error: 'not_own_computer' })
    expect(env.handProxy.getHomeEntry()).toBe('not_own')
    expect(env.onNotOwn).toHaveBeenCalled()

    // Promote to own, fetch home: ETag, then revoke & disconnect live stream
    env.setOwnActive(true)
    await env.connectPair(true)
    const homePlaces = await apiFetch(env.port, env.opToken, 'GET', '/v1/places')
    const homeTag = homePlaces.headers.get('etag')!
    expect(homeTag).toBe('home:h-v1')

    env.setOwnActive(false)
    expect(env.hub.disconnect('mbp')).toBe(true)
    expect(env.hand.deskReady()).toBe(false)
    expect(env.handProxy.getHomeEntry()).toBe('disconnected')

    // 2. While offline, home-only returns 503 home_disconnected
    const convOff = await apiFetch(env.port, env.opToken, 'POST', '/v1/companion/converse', { text: '掉线了吗' })
    expect(convOff.status).toBe(503)
    expect(await convOff.json()).toEqual({ ok: false, error: 'home_disconnected' })
    const modelOff = await apiFetch(env.port, env.opToken, 'GET', '/v1/matter/owner-chat/model')
    expect([modelOff.status, await modelOff.json()]).toEqual([503, { error: 'home_disconnected' }])

    // 3. Hybrid places falls back to local AND rejects home: ETag with local 200 (never 304!)
    const localPlaces = await apiFetch(env.port, env.opToken, 'GET', '/v1/places', undefined, { 'if-none-match': homeTag })
    expect(localPlaces.status).toBe(200)
    expect(localPlaces.headers.get('etag')).toBe('local:loc-v1')
    expect(await localPlaces.json()).toMatchObject({ version: 'local:loc-v1', places: [{ key: 'local-only' }] })

    // 4. Old brain omitting desk: true -> unsupported fast-fail
    await env.connectPair(false)
    expect(env.handProxy.getHomeEntry()).toBe('unsupported')
    const wbUnsupported = await apiFetch(env.port, env.opToken, 'GET', '/v1/workbench')
    expect(wbUnsupported.status).toBe(503)
    expect(await wbUnsupported.json()).toEqual({ error: 'home_unsupported' })

    // 5. Single-machine setup without handProxy serves local routes identically
    const soloDir = seedDir('solo-')
    const soloApi = createInternalApi({
      stateDir: soloDir,
      daemonPid: 3,
      places: { read: () => ({ version: 'solo-1', places: [], order: [], updatedAt: 1 }) } as never,
    })
    const solo = await soloApi.start()
    stops.push(() => soloApi.stop({ unlinkToken: true }))
    const soloToken = readFileSync(solo.operatorTokenFilePath, 'utf8').trim()
    const soloPlaces = await apiFetch(solo.port, soloToken, 'GET', '/v1/places')
    expect(soloPlaces.status).toBe(200)
    expect(await soloPlaces.json()).toMatchObject({ version: 'solo-1', places: [] })
  })
})
