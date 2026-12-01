import { describe, it, expect } from 'vitest'
import { PHONE_API_SCHEMAS, type ClientOpts, type ProtocolClient, type ProtocolRequest } from '@wechat-cc/protocol'
import { makeLiveBackend } from './live'
import type { Connection } from './types'
import { ID, RUN, REQ, MATTER, DETAIL, OPTIONS, WB_TASK, RECEIPT, DEVICES, STATE, PROGRESS } from './fixtures'
const SAY_REQ = '5a7e0000-0000-4000-8000-000000000001'
const SAY_REQ2 = '5a7e0000-0000-4000-8000-000000000002'

// 真 schema 的夹具在 fixtures.ts(第一条用例先证明它们本身过 PHONE_API_SCHEMAS)。

/** HANG:请求已发出、一直不回;客户端 close() 时按协议客户端的 failAll 以 Error('closed') 拒掉。 */
const HANG = Symbol('hang')
type Reply = { status: number; json: unknown } | Error | typeof HANG
type Handler = (req: { path: string; body: any }) => Reply

/** 假协议客户端:按「METHOD /path」回夹具;每次 makeClient 都是一个新客户端(模拟重连 / 前后台)。 */
function harness(routes: Record<string, Handler | Reply> = {}, family?: 'v1', capabilities:{routes?:'v1';topics?:'v1'}={}) {
  const clients: Array<{ opts: ClientOpts; subs: Map<string, (d: unknown) => void>; closed: boolean; hanging: Array<(e: Error) => void> }> = []
  const reqs: Array<{ key: string; path: string; body: any; retry?: boolean; inHook: boolean }> = []
  /** 正在协议客户端的 onStatus 钩子里:这时回头调客户端可能开出第二条连接(Task 1 的已知坑)。 */
  let inHook = false
  const hookCalls: string[] = []
  const makeClient = (opts: ClientOpts): ProtocolClient => {
    const me = { opts, subs: new Map<string, (d: unknown) => void>(), closed: false, hanging: [] as Array<(e: Error) => void> }
    clients.push(me)
    return {
      version: () => 2,
      routes: () => family,
      capabilities:()=>capabilities,
      async request(r: ProtocolRequest) {
        r = { ...r, ...r.forRoutes?.(family) }
        const key = `${r.method} ${r.path.split('?')[0]}`
        const body = typeof r.body === 'string' ? JSON.parse(r.body) : undefined
        reqs.push({ key, path: r.path, body, retry: r.retry, inHook })
        if (inHook) hookCalls.push(`request ${key}`)
        const h = routes[key]
        const out = typeof h === 'function' ? h({ path: r.path, body }) : h
        if (!out) throw new Error('timeout')
        if (out === HANG) return new Promise<never>((_, rej) => { me.hanging.push(rej) })
        if (out instanceof Error) throw out
        const text = JSON.stringify(out.json)
        return { status: out.status, headers: {}, body: new TextEncoder().encode(text), text: () => text, json: <T,>() => JSON.parse(text) as T }
      },
      subscribe(topic, cb) { if (inHook) hookCalls.push(`subscribe ${topic}`); me.subs.set(topic, d => cb(d, { epoch: 'e', seq: 1 })); return () => { me.subs.delete(topic) } },
      close() {
        if (inHook) hookCalls.push('close')
        me.closed = true
        for (const rej of me.hanging.splice(0)) rej(new Error('closed'))
      },
    }
  }
  const last = () => clients.at(-1)!
  const logs: string[] = []
  const b = makeLiveBackend({ open: () => { throw new Error('unused') }, token: 'd-secret-token', build: '4', makeClient, now: () => 1_000_000, log: l => logs.push(l) })
  const status = (s: 'connecting' | 'ready' | 'down' | 'auth_failed') => {
    inHook = true
    try { last().opts.onStatus?.(s) } finally { inHook = false }
  }
  return { b, clients, last, reqs, logs, hookCalls, status }
}
const ok = (json: unknown, status = 200) => ({ status, json })

describe('夹具本身是真形状', () => {
  it.each([
    ['GET /m/api/matters', { ok: true, matters: [MATTER] }],
    ['GET /m/api/matter', { ok: true, ...DETAIL }],
    ['GET /m/api/matter/insight', { ok: true, explanations: {}, progress: PROGRESS }],
    ['GET /m/api/matter/changes', { ok: true, turn: null }],
    ['GET /m/api/entry/options', { ok: true, ...OPTIONS }],
    ['POST /m/api/matter/create', { ok: true, receipt: RECEIPT, task: WB_TASK }],
    ['GET /set/api/state', STATE],
  ])('%s', (key, json) => { expect(PHONE_API_SCHEMAS[key]!.safeParse(json).success).toBe(true) })
})

describe('LiveBackend 读', () => {
  it('列表 / 详情 / 说明(带 lang)/ 改动 / 交办选项:路径对、返回去掉 ok', async () => {
    const { b, reqs } = harness({
      'GET /m/api/matters': ok({ ok: true, matters: [MATTER] }),
      'GET /m/api/matter': ok({ ok: true, ...DETAIL }),
      'GET /m/api/matter/insight': ok({ ok: true, explanations: {}, progress: PROGRESS }),
      'GET /m/api/matter/changes': ok({ ok: true, turn: null }),
      'GET /m/api/entry/options': ok({ ok: true, ...OPTIONS }),
    })
    expect(await b.matters('en')).toEqual([MATTER])
    expect(await b.matter(ID, 'en')).toEqual(DETAIL)
    expect(await b.insight(ID, 'zh-Hans')).toEqual({ explanations: {}, progress: PROGRESS })
    expect(await b.changes(ID)).toBeNull()
    expect(await b.entryOptions('en')).toEqual(OPTIONS)
    expect(reqs.map(r => r.path)).toEqual(['/m/api/matters', `/m/api/matter?id=${ID}`, `/m/api/matter/insight?id=${ID}&lang=zh-Hans`, `/m/api/matter/changes?id=${ID}`, '/m/api/entry/options'])
  })
  it('「CC 最近在忙」点名 kind=act;daemon 混进别的种类也只留 act;主人的列表不点名', async () => {
    const act = { ...MATTER, id: 'acc0a001', kind: 'act', act: { who: 'letters' } }
    const { b, reqs } = harness({ 'GET /m/api/matters': ok({ ok: true, matters: [act, MATTER] }) })
    expect((await b.ccActs('en')).map(m => m.id)).toEqual(['acc0a001'])
    await b.matters('en')
    expect(reqs.map(r => r.path)).toEqual(['/m/api/matters?kind=act', '/m/api/matters'])
  })
  it('逐文件审阅:没问题 / 退回各走自己的路由,带 artifactId;忙 ⇒ busy', async () => {
    const { b, reqs } = harness({
      'POST /m/api/matter/review-mark': ok({ ok: true }),
      'POST /m/api/matter/review-return': ok({ ok: false, error: 'workbench_busy' }, 409),
    })
    await b.reviewMark({ id: ID, artifactId: 'a1', path: 'src/a.ts' })
    await expect(b.reviewReturn({ id: ID, artifactId: 'a1', paths: ['src/a.ts'], comment: '改回去' })).rejects.toMatchObject({ code: 'busy' })
    expect(reqs.map(r => r.path)).toEqual(['/m/api/matter/review-mark', '/m/api/matter/review-return'])
    expect(reqs[0]!.body).toEqual({ id: ID, artifactId: 'a1', path: 'src/a.ts', mark: 'accepted' })
  })
  it('行评论(切片 4):建 / 删自动重发(按 commentId 幂等)、发出不自动重发;正文恰好那几个键;发出回三个数', async () => {
    const CID = '11111111-1111-4111-8111-111111111111', RID = '22222222-2222-4222-8222-222222222222'
    const { b, reqs } = harness({
      'POST /m/api/matter/review-comment': ok({ ok: true, commentId: CID }),
      'POST /m/api/matter/review-comments-send': ok({ ok: true, sent: 2, remaining: 1, skippedDiscarded: 0 }),
    })
    await b.reviewComment({ id: ID, commentId: CID, artifactId: 'a1', path: 'src/a.ts', hunk: 0, hunkSha256: 'a'.repeat(64), body: '改名' })
    await b.reviewCommentDelete({ id: ID, commentId: CID })
    expect(await b.reviewCommentsSend({ id: ID, requestId: RID, summary: '整体还行' })).toEqual({ sent: 2, remaining: 1, skippedDiscarded: 0 })
    expect(await b.reviewCommentsSend({ id: ID, requestId: RID })).toEqual({ sent: 2, remaining: 1, skippedDiscarded: 0 })
    expect(reqs.map(r => [r.path, r.retry])).toEqual([['/m/api/matter/review-comment', true], ['/m/api/matter/review-comment', true], ['/m/api/matter/review-comments-send', false], ['/m/api/matter/review-comments-send', false]])
    expect(reqs[0]!.body).toEqual({ id: ID, commentId: CID, artifactId: 'a1', path: 'src/a.ts', hunk: 0, hunkSha256: 'a'.repeat(64), body: '改名' })
    expect(reqs[1]!.body).toEqual({ id: ID, commentId: CID, delete: true })
    expect(reqs[2]!.body).toEqual({ id: ID, inputRequestId: RID, summary: '整体还行' })
    expect(reqs[3]!.body).toEqual({ id: ID, inputRequestId: RID })
    // 老 daemon / 少了字段 ⇒ 按 0
    const thin = harness({ 'POST /m/api/matter/review-comments-send': ok({ ok: true }) })
    expect(await thin.b.reviewCommentsSend({ id: ID, requestId: RID })).toEqual({ sent: 0, remaining: 0, skippedDiscarded: 0 })
    await expect(b.reviewComment({ id: ID, commentId: CID, artifactId: 'a1', path: 'a', hunk: 0, hunkSha256: 'a'.repeat(64), body: 'x'.repeat(2001) })).rejects.toMatchObject({ code: 'invalid' })
  })
  it('行评论的错误码:块变了 / 已发出 / 冲突 / 满了 / 不在了 / 原会话接不上 / 在写;认不得的码 ⇒ unknown', async () => {
    const cases: Array<[string, number, string]> = [
      ['review_hunk_stale', 409, 'hunk_stale'], ['review_comment_sent', 409, 'comment_sent'], ['review_comment_conflict', 409, 'comment_conflict'], ['review_comment_limit', 409, 'comment_limit'],
      ['review_comment_not_found', 404, 'not_found'], ['review_round_discarded', 409, 'rewind_stale'], ['restart_confirmation_required', 409, 'session_changed'], ['workbench_busy', 409, 'busy'],
      ['review_something_new', 409, 'unknown'],
    ]
    for (const [error, status, code] of cases) {
      const h = harness({ 'POST /m/api/matter/review-comment': ok({ ok: false, error }, status), 'POST /m/api/matter/review-comments-send': ok({ ok: false, error }, status) })
      await expect(h.b.reviewComment({ id: ID, commentId: '11111111-1111-4111-8111-111111111111', artifactId: 'a1', path: 'a', hunk: 0, hunkSha256: 'a'.repeat(64), body: 'x' }), error).rejects.toMatchObject({ code })
      await expect(h.b.reviewCommentsSend({ id: ID, requestId: '22222222-2222-4222-8222-222222222222' }), error).rejects.toMatchObject({ code })
    }
  })
  it('改动里的块与评论:认不得的评论状态照样解析(不让老 App 整页读不出)', async () => {
    const turn = { artifactId: 'a1', createdAt: 1, status: 'complete', omittedFiles: 0, notes: [], pendingComments: 1,
      files: [{ path: 'a.ts', kind: 'modified', diff: '@@ -1 +1 @@\n-a\n+b', truncated: false, hunks: [{ index: 0, sha256: 'a'.repeat(64), header: '@@ -1 +1 @@' }],
        comments: [{ id: 'c1', hunk: 0, body: '改', state: 'draft' }, { id: 'c2', hunk: 0, body: '以后', state: 'resolved', sentAt: 5, extra: 1 }] }] }
    const { b } = harness({ 'GET /m/api/matter/changes': ok({ ok: true, turn }) })
    const got = (await b.changes(ID))!
    expect(got.pendingComments).toBe(1)
    expect(got.files[0]!.comments!.map(c => c.state)).toEqual(['draft', 'resolved'])
    expect(got.files[0]!.hunks).toEqual([{ index: 0, sha256: 'a'.repeat(64), header: '@@ -1 +1 @@' }])
  })
  it('撤掉这一轮:预览 GET 带 id + artifactId(不带 to);执行正文恰好 {id, artifactId, token};回退码各有各的', async () => {
    const preview = { token: 'f'.repeat(64), round: 2, rounds: [2], files: { count: 1, paths: [{ status: 'M', path: 'a.ts' }] }, extraChanges: null, droppedCommits: { count: 0, elsewhere: false }, rebuildHint: 'x', session: 'none', devServer: false, goalWillStop: false }
    const { b, reqs } = harness({
      'GET /m/api/matter/rewind': ok({ ok: true, preview }),
      'POST /m/api/matter/rewind': ({ body }) => body.token === 'f'.repeat(64) ? ok({ ok: true, discarded: ['a2'] }) : ok({ ok: false, error: 'rewind_confirmation_stale' }, 409),
    })
    expect(await b.rewindPreview({ id: ID, artifactId: 'abcdef12' })).toEqual(preview)
    await b.rewind({ id: ID, artifactId: 'abcdef12', token: 'f'.repeat(64) })
    await expect(b.rewind({ id: ID, artifactId: 'abcdef12', token: 'e'.repeat(64) })).rejects.toMatchObject({ code: 'rewind_stale' })
    expect(reqs.map(r => r.path)).toEqual([`/m/api/matter/rewind?id=${ID}&artifactId=abcdef12`, '/m/api/matter/rewind', '/m/api/matter/rewind'])
    expect(reqs[1]!.body).toEqual({ id: ID, artifactId: 'abcdef12', token: 'f'.repeat(64) })
    expect(reqs[1]!.retry).toBeFalsy()
    // 新电脑多给的码 / 字段:老 App 照样解析(code、reason 都是字符串)
    const cases: Array<[unknown, number, string]> = [
      [{ ok: false, error: 'rewind_needs_owner' }, 409, 'rewind_needs_owner'],
      [{ ok: false, error: 'rewind_not_latest' }, 409, 'rewind_stale'],
      [{ ok: false, error: 'rewind_unavailable', reason: 'some_new_reason' }, 422, 'rewind_unavailable'],
      [{ ok: false, error: 'rewind_failed', rolledBack: false }, 502, 'rewind_failed'],
      [{ ok: false, error: 'rewind_merged' }, 409, 'rewind_merged'],
      [{ ok: false, error: 'workbench_busy' }, 409, 'busy'],
      [{ ok: false, error: 'rewind_something_new' }, 409, 'unknown'],
    ]
    for (const [json, status, code] of cases) {
      const h = harness({ 'GET /m/api/matter/rewind': ok(json, status) })
      await expect(h.b.rewindPreview({ id: ID, artifactId: 'abcdef12' }), code).rejects.toMatchObject({ code })
    }
    // 新 session 值 / 新状态码不让老 App 解析失败
    const odd = harness({ 'GET /m/api/matter/rewind': ok({ ok: true, preview: { ...preview, session: 'will_handoff', files: { count: 1, paths: [{ status: 'T', path: 'l' }] } } }) })
    expect((await odd.b.rewindPreview({ id: ID, artifactId: 'abcdef12' })).session).toBe('will_handoff')
  })
  it('撤掉这一轮超时 ⇒ timeout(页面说不确定,不说成了)', async () => {
    const { b } = harness({ 'POST /m/api/matter/rewind': new Error('timeout') })
    await expect(b.rewind({ id: ID, artifactId: 'abcdef12', token: 'f'.repeat(64) })).rejects.toMatchObject({ code: 'timeout' })
  })
  it('返回不合 schema ⇒ BackendError(unknown),记日志(不含令牌)', async () => {
    const { b, logs } = harness({ 'GET /m/api/matters': ok({ ok: true, matters: [{ id: 1 }] }) })
    await expect(b.matters('en')).rejects.toMatchObject({ code: 'unknown' })
    expect(logs.join('\n')).toContain('GET /m/api/matters')
    expect(logs.join('\n')).not.toContain('d-secret-token')
  })
  it('成功的读更新最近同步时间', async () => {
    const { b } = harness({ 'GET /m/api/matters': ok({ ok: true, matters: [] }) })
    expect(b.connection().lastSyncedAt).toBeNull()
    await b.matters('en')
    expect(b.connection().lastSyncedAt).toBe(1_000_000)
  })
  it('传输错误:daemon_offline ⇒ offline;timeout ⇒ timeout', async () => {
    const h = harness({ 'GET /m/api/matters': new Error('daemon_offline'), 'GET /m/api/matter': new Error('timeout') })
    await expect(h.b.matters('en')).rejects.toMatchObject({ code: 'offline' })
    await expect(h.b.matter(ID, 'en')).rejects.toMatchObject({ code: 'timeout' })
  })
})

describe('LiveBackend 提交', () => {
  it('运行中补充带固定 runId,返回执行者的真实回执,旧聊天三参数调用仍兼容', async () => {
    const input = { id: SAY_REQ, taskId: ID, runId: RUN, text: '**补充**', status: 'pending' }
    const { b, reqs } = harness({ 'POST /m/api/matter/say': ({ body }) => body.runId ? ok({ ok: true, result: { kind: 'task', task: WB_TASK, input } }) : ok({ ok: true, result: { kind: 'chat', reply: 'reply' } }) })
    expect(await b.say(ID, '**补充**', SAY_REQ, { runId: RUN })).toMatchObject({ kind: 'task', task: { id: ID, status: 'queued' }, input })
    expect(reqs[0]).toMatchObject({ body: { id: ID, runId: RUN, text: '**补充**', requestId: SAY_REQ }, retry: false })
    expect(reqs[0]!.body).not.toHaveProperty('mode')
    expect(await b.say(ID, 'hi', SAY_REQ2)).toEqual({ kind: 'chat', reply: 'reply' })
    expect(reqs[1]!.body).not.toHaveProperty('runId')
  })
  it.each(['input_stale', 'input_conflict'])('补充 %s 不是普通 busy,页面能如实区分', async code => {
    const { b } = harness({ 'POST /m/api/matter/say': ok({ ok: false, error: code }, 409) })
    await expect(b.say(ID, 'go', SAY_REQ, { runId: RUN })).rejects.toMatchObject({ code })
  })
  it('批准:正文形状对、不自动重试;已被处理 ⇒ stale', async () => {
    let n = 0
    const { b, reqs } = harness({ 'POST /m/api/matter/permission': () => (n++ === 0 ? ok({ ok: true }) : ok({ ok: false, error: 'permission_stale' }, 409)) })
    const p = { id: ID, runId: RUN, requestId: REQ, decision: 'allow' as const }
    await b.decide(p)
    await expect(b.decide(p)).rejects.toMatchObject({ code: 'stale' })
    expect(reqs[0]).toMatchObject({ body: p, retry: undefined })
  })
  it('拒绝理由随原任务和请求发送一次，返回丢失不重发',async()=>{
    const {b,reqs}=harness({'POST /m/api/matter/permission':new Error('timeout')})
    const p={id:ID,runId:RUN,requestId:REQ,decision:'deny' as const,reason:'不要 SSH'}
    await expect(b.decide(p)).rejects.toBeDefined()
    expect(reqs).toHaveLength(1);expect(reqs[0]!.body).toEqual(p);expect(reqs[0]!.retry).toBeUndefined()
  })
  it('回答:JSON 超过 20 000 字 ⇒ invalid,请求根本不发', async () => {
    const { b, reqs } = harness({ 'POST /m/api/matter/answer': ok({ ok: true }) })
    await expect(b.answer({ id: ID, runId: RUN, requestId: REQ, answers: { q: ['x'.repeat(20_000)] } })).rejects.toMatchObject({ code: 'invalid' })
    expect(reqs).toHaveLength(0)
    await b.answer({ id: ID, runId: RUN, requestId: REQ, answers: { q: ['short'] } })
    expect(reqs[0]?.body).toEqual({ id: ID, runId: RUN, requestId: REQ, answers: { q: ['short'] } })
  })
  it('说一句:带调用方给的 requestId(同一份草稿重发同一个,daemon 去重)、可重试;超长 ⇒ invalid 不发', async () => {
    const { b, reqs } = harness({ 'POST /m/api/matter/say': ok({ ok: true, result: { kind: 'chat', reply: 'ok' } }) })
    await b.say(ID, 'hi', SAY_REQ)
    await b.say(ID, 'hi', SAY_REQ)
    expect(reqs[0]).toMatchObject({ body: { id: ID, text: 'hi', requestId: SAY_REQ }, retry: false })
    expect(reqs[1]?.body.requestId).toBe(SAY_REQ)
    await expect(b.say(ID, 'x'.repeat(20_001), SAY_REQ)).rejects.toMatchObject({ code: 'invalid' })
    expect(reqs).toHaveLength(2)
  })
  it('交办:有项目 ⇒ target project;没有 ⇒ managed;返回回执里的 matterId', async () => {
    const { b, reqs } = harness({ 'POST /m/api/matter/create': ok({ ok: true, receipt: RECEIPT, task: WB_TASK }, 202) })
    expect(await b.create({ requestId: REQ, text: 't', projectId: 'p-0123456789abcdef0123', providerId: 'claude' })).toEqual({ matterId: ID })
    await b.create({ requestId: REQ, text: 't' })
    expect(reqs[0]).toMatchObject({ retry: true, body: { requestId: REQ, text: 't', target: { kind: 'project', projectId: 'p-0123456789abcdef0123' }, providerId: 'claude' } })
    expect(reqs[1]?.body.target).toEqual({ kind: 'managed' })
  })
  it('工作区脚本运行 / 停下(10-20):同一个 worktree 路由,正文只有 id + action;没批 ⇒ scripts_unapproved', async () => {
    const { b, reqs } = harness({ 'POST /m/api/matter/worktree': ok({ ok: true, branch: 'cc/x', port: 47100, setup: 'done', run: 'running', approved: true }) })
    expect(await b.worktreeScript({ id: ID, action: 'run' })).toEqual({ branch: 'cc/x', port: 47100, setup: 'done', run: 'running', approved: true })
    expect(reqs[0]?.body).toEqual({ id: ID, action: 'run' })
    const denied = harness({ 'POST /m/api/matter/worktree': ok({ ok: false, error: 'script_needs_computer' }, 428) })
    await expect(denied.b.worktreeScript({ id: ID, action: 'run' })).rejects.toMatchObject({ code: 'scripts_unapproved' })
  })
  it('交办带 until(10-20):只随独立工作区发,命令原文原样;没开独立工作区 ⇒ 不发', async () => {
    const { b, reqs } = harness({ 'POST /m/api/matter/create': ok({ ok: true, receipt: RECEIPT, task: WB_TASK }, 202) })
    const until = { command: 'bun run test -- --grep "a b"', maxRounds: 4 }
    await b.create({ requestId: REQ, text: 't', projectId: 'p-0123456789abcdef0123', isolation: true, until })
    await b.create({ requestId: REQ, text: 't', projectId: 'p-0123456789abcdef0123', until })
    expect(reqs[0]?.body).toMatchObject({ target: { kind: 'project', isolation: 'worktree' }, until })
    expect(reqs[1]?.body).not.toHaveProperty('until')
  })
  it('交办超时 ⇒ 按 requestId 查一次回执:查到当成功,查不到仍是 timeout', async () => {
    const found = harness({ 'POST /m/api/matter/create': new Error('timeout'), 'GET /m/api/matter/create-receipt': ok({ ok: true, receipt: RECEIPT, task: WB_TASK }) })
    expect(await found.b.create({ requestId: REQ, text: 't' })).toEqual({ matterId: ID })
    expect(found.reqs[1]?.path).toBe(`/m/api/matter/create-receipt?requestId=${REQ}`)
    const missing = harness({ 'POST /m/api/matter/create': new Error('timeout'), 'GET /m/api/matter/create-receipt': ok({ ok: false, error: 'matter_not_found' }, 404) })
    await expect(missing.b.create({ requestId: REQ, text: 't' })).rejects.toMatchObject({ code: 'timeout' })
  })
  it('交办超时后查回执时发现被撤销 ⇒ revoked(不被超时盖掉)', async () => {
    const h = harness({ 'POST /m/api/matter/create': new Error('timeout'), 'GET /m/api/matter/create-receipt': ok({ error: 'unauthorized' }, 401) })
    await expect(h.b.create({ requestId: REQ, text: 't' })).rejects.toMatchObject({ code: 'revoked' })
    expect(h.b.connection().state).toBe('revoked')
  })
})

describe('LiveBackend 自己关掉连接时还在飞的提交', () => {
  const PERM = { id: ID, runId: RUN, requestId: REQ, decision: 'allow' as const }
  it('批准已发出、App 进后台(setActive(false))⇒ timeout(store 译成「不确定」),不是 offline', async () => {
    const h = harness({ 'POST /m/api/matter/permission': HANG })
    h.status('ready')
    const p = h.b.decide(PERM)
    await new Promise(r => setTimeout(r, 0))
    expect(h.reqs).toHaveLength(1)
    h.b.setActive(false)
    await expect(p).rejects.toMatchObject({ code: 'timeout' })
  })
  it('说一句已发出、后端被 dispose ⇒ timeout', async () => {
    const h = harness({ 'POST /m/api/matter/say': HANG })
    const p = h.b.say(ID, 'hi', SAY_REQ)
    await new Promise(r => setTimeout(r, 0))
    h.b.dispose()
    await expect(p).rejects.toMatchObject({ code: 'timeout' })
  })
  it('批准在飞时另一条请求撞上撤销 ⇒ 在飞的这条也是 revoked', async () => {
    const h = harness({ 'POST /m/api/matter/permission': HANG, 'GET /m/api/matters': new Error('auth_failed') })
    const p = h.b.decide(PERM)
    await new Promise(r => setTimeout(r, 0))
    await expect(h.b.matters('en')).rejects.toMatchObject({ code: 'revoked' })
    await expect(p).rejects.toMatchObject({ code: 'revoked' })
  })
  it('交办在飞时进后台 ⇒ 查回执也没连接,结果仍是 timeout(不确定)', async () => {
    const h = harness({ 'POST /m/api/matter/create': HANG })
    const p = h.b.create({ requestId: REQ, text: 't' })
    await new Promise(r => setTimeout(r, 0))
    h.b.setActive(false)
    await expect(p).rejects.toMatchObject({ code: 'timeout' })
  })
  it('不是自己关的(电脑那边断了,daemon_offline)⇒ 仍是 offline', async () => {
    const h = harness({ 'POST /m/api/matter/permission': new Error('daemon_offline') })
    await expect(h.b.decide(PERM)).rejects.toMatchObject({ code: 'offline' })
  })
})

describe('LiveBackend 撤销', () => {
  it('提交途中被撤销(auth_failed)⇒ 这次是 revoked,连接变 revoked,客户端关掉,之后一条请求都不发', async () => {
    const h = harness({ 'POST /m/api/matter/permission': new Error('auth_failed') })
    await expect(h.b.decide({ id: ID, runId: RUN, requestId: REQ, decision: 'allow' })).rejects.toMatchObject({ code: 'revoked' })
    expect(h.b.connection().state).toBe('revoked')
    expect(h.last().closed).toBe(true)
    const n = h.reqs.length
    await expect(h.b.matters('en')).rejects.toMatchObject({ code: 'revoked' })
    await expect(h.b.say(ID, 'x', SAY_REQ)).rejects.toMatchObject({ code: 'revoked' })
    expect(h.reqs.length).toBe(n)
  })
  it('协议客户端报 auth_failed 状态 ⇒ revoked;HTTP 401 ⇒ revoked', async () => {
    const a = harness()
    a.status('auth_failed')
    expect(a.b.connection().state).toBe('revoked')
    const c = harness({ 'GET /m/api/matters': ok({ error: 'unauthorized' }, 401) })
    await expect(c.b.matters('en')).rejects.toMatchObject({ code: 'revoked' })
    expect(c.b.connection().state).toBe('revoked')
  })
  it('订阅被拒 auth_failed ⇒ revoked,客户端关掉', async () => {
    const h = harness()
    h.last().opts.onSubscriptionError?.('approvals', 'auth_failed')
    expect(h.b.connection().state).toBe('revoked')
    await Promise.resolve()
    expect(h.last().closed).toBe(true)
  })
  it('一个连接监听者抛错,撤销照样完成、其他监听者照样收到', async () => {
    const h = harness()
    const seen: string[] = []
    h.b.onConnection(c => { if (c.state === 'revoked') throw new Error('boom') })
    h.b.onConnection(c => { seen.push(c.state) })
    expect(() => h.status('auth_failed')).not.toThrow()
    expect(h.b.connection().state).toBe('revoked')
    expect(seen.at(-1)).toBe('revoked')
    await Promise.resolve()
    expect(h.last().closed).toBe(true)
  })
  it('revoked 之后 setActive(true) 不再连', () => {
    const h = harness()
    h.status('auth_failed')
    const n = h.clients.length
    h.b.setActive(false); h.b.setActive(true)
    expect(h.clients.length).toBe(n)
  })
})

describe('LiveBackend 连接与订阅', () => {
  it('onConnection 立刻回调当前值;ready ⇒ online epoch 1;down ⇒ offline', () => {
    const h = harness()
    const seen: Connection[] = []
    h.b.onConnection(c => seen.push(c))
    expect(seen[0]?.state).toBe('connecting')
    h.status('ready'); h.status('down')
    expect(seen.map(c => c.state)).toEqual(['connecting', 'online', 'offline'])
    expect(seen[1]?.epoch).toBe(1)
  })
  it('构造即常驻订阅 approvals(让协议客户端一直连着,状态机才知道电脑在不在)', () => {
    const h = harness()
    expect([...h.last().subs.keys()]).toEqual(['approvals'])
  })
  it('主题事件过 schema 才转交;坏的丢掉;后来的订阅者立刻拿到最近一份', () => {
    const h = harness()
    const got: unknown[] = []
    h.b.subscribe('agents', d => got.push(d))
    h.last().subs.get('agents')!({ running: 'many' })
    h.last().subs.get('agents')!({ running: 1, waiting: 0, tasks: [] })
    expect(got).toEqual([{ running: 1, waiting: 0, tasks: [] }])
    const late: unknown[] = []
    h.b.subscribe('agents', d => late.push(d))
    expect(late).toEqual([{ running: 1, waiting: 0, tasks: [] }])
  })
  it('最后一个订阅者退订 ⇒ 退订协议客户端;常驻的 approvals 不退', () => {
    const h = harness()
    const off1 = h.b.subscribe('agents', () => {}), off2 = h.b.subscribe('approvals', () => {})
    off1(); off2()
    expect([...h.last().subs.keys()]).toEqual(['approvals'])
  })
  it('后台 setActive(false) 关连接;回前台 setActive(true) 新客户端、全部主题重挂、旧客户端的状态被忽略', () => {
    const h = harness()
    h.b.subscribe('agents', () => {})
    const first = h.last()
    h.b.setActive(false)
    expect(first.closed).toBe(true)
    h.b.setActive(true)
    expect(h.clients.length).toBe(2)
    expect([...h.last().subs.keys()].sort()).toEqual(['agents', 'approvals'])
    first.opts.onStatus?.('down')
    expect(h.b.connection().state).toBe('connecting')
    h.status('ready')
    expect(h.b.connection()).toMatchObject({ state: 'online', epoch: 1 })
  })
  it('重连只重挂订阅,不重发任何提交(之前一句成功、一句超时,重连后都不会被自动重发)', async () => {
    let n = 0
    const h = harness({ 'POST /m/api/matter/say': () => (n++ === 0 ? ok({ ok: true, result: { kind: 'chat', reply: 'ok' } }) : new Error('timeout')) })
    h.status('ready')
    await h.b.say(ID, 'first', SAY_REQ)
    await expect(h.b.say(ID, 'second', SAY_REQ2)).rejects.toMatchObject({ code: 'timeout' })
    const posts = () => h.reqs.filter(r => r.key.startsWith('POST')).length
    expect(posts()).toBe(2)
    h.status('down')
    h.b.setActive(false); h.b.setActive(true); h.status('ready')
    await new Promise(r => setTimeout(r, 0))
    expect(h.b.connection()).toMatchObject({ state: 'online', epoch: 2 })
    expect(posts()).toBe(2)
    expect(h.clients).toHaveLength(2)
  })
  it('订阅因非授权原因被拒:这一连接里不重挂;回前台新连接时重挂', async () => {
    const h = harness()
    h.b.subscribe('agents', () => {})
    const first = h.last()
    first.subs.delete('agents')
    first.opts.onSubscriptionError?.('agents', 'forbidden')
    await Promise.resolve()
    expect(h.b.connection().state).not.toBe('revoked')
    expect(h.logs.join('\n')).toContain('topic agents: forbidden')
    h.b.subscribe('agents', () => {})
    await Promise.resolve()
    expect(first.subs.has('agents')).toBe(false)
    h.b.setActive(false); h.b.setActive(true)
    await Promise.resolve()
    expect(h.clients).toHaveLength(2)
    expect([...h.last().subs.keys()].sort()).toEqual(['agents', 'approvals'])
  })
  it('onStatus 钩子里从不同步回调协议客户端:监听者在钩子里读 / 订阅,推到微任务之后才发', async () => {
    const h = harness({ 'GET /m/api/matters': ok({ ok: true, matters: [] }) })
    const reads: Array<Promise<unknown>> = []
    let prev = h.b.connection().state
    h.b.onConnection(c => {
      const changed = c.state !== prev
      prev = c.state
      if (changed && (c.state === 'online' || c.state === 'offline')) {
        reads.push(h.b.matters('en').catch(() => null))
        h.b.subscribe(`matter/${ID}`, () => {})
      }
    })
    h.status('ready')
    h.status('down')
    h.status('connecting')
    expect(h.hookCalls).toEqual([])
    await Promise.all(reads)
    await new Promise(r => setTimeout(r, 0))
    expect(h.hookCalls).toEqual([])
    expect(h.reqs.filter(r => r.key === 'GET /m/api/matters')).toHaveLength(2)
    expect([...h.last().subs.keys()].sort()).toEqual(['approvals', `matter/${ID}`])
  })
  it('钩子报 auth_failed:状态立刻 revoked,关客户端推到钩子之后', async () => {
    const h = harness()
    h.status('auth_failed')
    expect(h.b.connection().state).toBe('revoked')
    expect(h.hookCalls).toEqual([])
    await Promise.resolve()
    expect(h.last().closed).toBe(true)
    expect(h.hookCalls).toEqual([])
  })
})

describe('LiveBackend 设备', () => {
  it('列表来自 /set/api/state;给本机改名用 current 那台的 id', async () => {
    const { b, reqs } = harness({ 'GET /set/api/state': ok(STATE), 'POST /set/api/apply': ok({ ok: true }) })
    expect(await b.devices()).toEqual(DEVICES)
    await b.renameDevice('My phone')
    expect(reqs.at(-1)?.body).toEqual({ op: 'label_device', id: 'aa11bb22', label: 'My phone' })
  })
  it('改名被拒(ok:false invalid_value)⇒ invalid', async () => {
    const { b } = harness({ 'GET /set/api/state': ok(STATE), 'POST /set/api/apply': ok({ ok: false, error: 'invalid_value' }) })
    await expect(b.renameDevice('')).rejects.toMatchObject({ code: 'invalid' })
  })
  it('解除配对:发 unpair_self,成功后关连接', async () => {
    const h = harness({ 'POST /set/api/apply': ok({ ok: true }) })
    await h.b.unpair()
    expect(h.reqs[0]?.body).toEqual({ op: 'unpair_self' })
    expect(h.last().closed).toBe(true)
    await expect(h.b.matters('en')).rejects.toMatchObject({ code: 'offline' })
  })
})

describe('推送登记 / 测试通知', () => {
  it('registerPush 发 POST /m/api/push/register {platform, token};testPush 返回 daemon 的结果', async () => {
    const { b, reqs, logs } = harness({
      'POST /m/api/push/register': ok({ ok: true }),
      'POST /m/api/push/test': ok({ ok: true, result: { ok: false, code: 'relay_offline' } }),
    })
    await b.registerPush('apns_sandbox', 'a1'.repeat(32))
    expect(reqs.find(r => r.key === 'POST /m/api/push/register')?.body).toEqual({ platform: 'apns_sandbox', token: 'a1'.repeat(32) })
    expect(await b.testPush()).toEqual({ ok: false, code: 'relay_offline' })
    expect(logs.join('\n')).not.toContain('a1'.repeat(32))
  })
  it('daemon 没接推送 ⇒ BackendError(unavailable)', async () => {
    const { b } = harness({ 'POST /m/api/push/register': ok({ ok: false, error: 'push_not_wired' }, 503) })
    await expect(b.registerPush('fcm', 'x'.repeat(40))).rejects.toMatchObject({ code: 'unavailable' })
  })
})

describe('跟 CC 说 / 连接 / 原生会话', () => {
  it('会话搜索q编码并贯穿追加页;窗口参数与旧调用保持独立', async () => {
    const row = { key: 'a/b', provider: 'codex', title: '按钮', project: 'p', updatedAt: 1, active: false }
    const { b, reqs } = harness({
      'GET /m/api/sessions': ok({ ok: true, items: [row], nextCursor: null }),
      'GET /m/api/session': ({ path }) => ok({ ok: true, session: row, messages: [], nextCursor: null, managed: false, ...(path.includes('window=') ? { window: path.includes('recent') ? 'recent' : 'start' } : {}) }),
    })
    await b.sessions('codex', 'page 2', ' 按钮 & view ')
    expect(reqs.at(-1)!.path).toBe('/m/api/sessions?provider=codex&cursor=page%202&q=%E6%8C%89%E9%92%AE%20%26%20view')
    expect((await b.session('a/b', undefined, 'recent')).window).toBe('recent')
    expect(reqs.at(-1)!.path).toBe('/m/api/session?key=a%2Fb&window=recent')
    expect((await b.session('a/b', 'next', 'start')).window).toBe('start')
    expect(reqs.at(-1)!.path).toBe('/m/api/session?key=a%2Fb&cursor=next&window=start')
    expect((await b.session('a/b')).window).toBeUndefined()
    expect(reqs.at(-1)!.path).toBe('/m/api/session?key=a%2Fb')
  })
  it('搜索超过200字或包含NUL、近期窗口带cursor,在手机侧拦下且不发请求', async () => {
    const { b, reqs } = harness()
    await expect(b.sessions('claude', undefined, 'x'.repeat(201))).rejects.toMatchObject({ code: 'invalid' })
    await expect(b.sessions('claude', undefined, 'a\0b')).rejects.toMatchObject({ code: 'invalid' })
    await expect(b.session('k', 'page', 'recent')).rejects.toMatchObject({ code: 'invalid' })
    expect(reqs).toHaveLength(0)
  })
  const PAGE = { ok: true, matterId: 'c0ffee01', title: '聊天', messages: [], hasMore: false, nextBefore: null, pending: null, failed: null }
  it('chat:before / limit 拼进查询串;返回过 schema、去掉 ok', async () => {
    const { b, reqs } = harness({ 'GET /m/api/chat': ok(PAGE) })
    const page = await b.chat({ before: '2026-09-30T00:00:05.000Z', limit: 10 })
    expect(page.matterId).toBe('c0ffee01')
    expect('ok' in page).toBe(false)
    expect(reqs.at(-1)!.path).toBe('/m/api/chat?before=2026-09-30T00%3A00%3A05.000Z&limit=10')
    await b.chat({}); expect(reqs.at(-1)!.path).toBe('/m/api/chat')
    // limit: 0 不能被当成「没给」悄悄丢掉:原样带上,由 daemon 判 400 invalid
    await b.chat({ limit: 0 }); expect(reqs.at(-1)!.path).toBe('/m/api/chat?limit=0')
  })
  it('chat:还没有主人对话(404 no_owner_chat)⇒ not_found', async () => {
    const { b } = harness({ 'GET /m/api/chat': ok({ ok: false, error: 'no_owner_chat' }, 404) })
    await expect(b.chat({})).rejects.toMatchObject({ code: 'not_found' })
  })
  it('chatSay:超长在手机上就拦;正常带 requestId,retry 打开;上一句在等 ⇒ busy', async () => {
    const { b, reqs } = harness({ 'POST /m/api/chat/say': ok({ ok: true, matterId: 'c0ffee01', job: { requestId: SAY_REQ, text: 'hi', status: 'pending', since: 1 } }, 202) })
    await expect(b.chatSay('x'.repeat(20_001), SAY_REQ)).rejects.toMatchObject({ code: 'invalid' })
    expect(reqs).toHaveLength(0)
    expect((await b.chatSay('hi', SAY_REQ)).status).toBe('pending')
    expect(reqs.at(-1)).toMatchObject({ body: { requestId: SAY_REQ, text: 'hi' }, retry: true })
    const busy = harness({ 'POST /m/api/chat/say': ok({ ok: false, error: 'chat_busy' }, 409) })
    await expect(busy.b.chatSay('hi', SAY_REQ2)).rejects.toMatchObject({ code: 'busy' })
    const down = harness({ 'POST /m/api/chat/say': ok({ ok: false, error: 'unavailable' }, 503) })
    await expect(down.b.chatSay('hi', SAY_REQ2)).rejects.toMatchObject({ code: 'unavailable' })
  })
  it('按住说话(2026-10-18):GET 读配没配;POST 只带 mime + audioBase64、不自动重发;太大在手机上就拦;错误码各归各', async () => {
    const { b, reqs } = harness({ 'GET /m/api/chat/transcribe': ok({ ok: true, configured: false }), 'POST /m/api/chat/transcribe': ok({ ok: true, text: '明天提醒我' }) })
    expect(await b.transcribeStatus()).toEqual({ configured: false })
    expect(await b.transcribe({ mime: 'audio/mp4', audioBase64: 'QUFBQQ==' })).toBe('明天提醒我')
    expect(reqs.at(-1)).toMatchObject({ key: 'POST /m/api/chat/transcribe', body: { mime: 'audio/mp4', audioBase64: 'QUFBQQ==' } })
    expect(reqs.at(-1)!.retry).toBeUndefined()
    const n = reqs.length
    await expect(b.transcribe({ mime: 'audio/mp4', audioBase64: 'A'.repeat(Math.ceil(200 * 1024 / 3) * 4 + 4) })).rejects.toMatchObject({ code: 'too_large' })
    await expect(b.transcribe({ mime: 'video/mp4', audioBase64: 'QUFBQQ==' })).rejects.toMatchObject({ code: 'invalid' })
    expect(reqs).toHaveLength(n)
    for (const [status, error, code] of [[422, 'stt_not_configured', 'stt_not_configured'], [422, 'no_speech', 'no_speech'], [503, 'stt_blocked', 'stt_blocked'], [504, 'stt_timeout', 'stt_failed'], [413, 'audio_too_large', 'too_large']] as const) {
      const h = harness({ 'POST /m/api/chat/transcribe': ok({ ok: false, error }, status) })
      await expect(h.b.transcribe({ mime: 'audio/mp4', audioBase64: 'QUFBQQ==' })).rejects.toMatchObject({ code })
    }
  })
  it('chatSay 带图(2026-10-06):draftId + attachmentIds 进正文;电脑上图不在了 ⇒ images_gone;老电脑 ⇒ images_unsupported', async () => {
    const D = '11111111-1111-4111-8111-111111111111', A = '22222222-2222-4222-8222-222222222222'
    const { b, reqs } = harness({ 'POST /m/api/chat/say': ok({ ok: true, matterId: 'c0ffee01', job: { requestId: SAY_REQ, text: '', status: 'pending', since: 1 } }, 202) })
    await b.chatSay('', SAY_REQ, { draftId: D, attachmentIds: [A] })
    expect(reqs.at(-1)).toMatchObject({ body: { requestId: SAY_REQ, text: '', draftId: D, attachmentIds: [A] } })
    const gone = harness({ 'POST /m/api/chat/say': ok({ ok: false, error: 'invalid_attachment' }, 409) })
    await expect(gone.b.chatSay('', SAY_REQ, { draftId: D, attachmentIds: [A] })).rejects.toMatchObject({ code: 'images_gone' })
    const old = harness({ 'POST /m/api/chat/say': ok({ ok: false, error: 'images_not_supported' }, 409) })
    await expect(old.b.chatSay('', SAY_REQ, { draftId: D, attachmentIds: [A] })).rejects.toMatchObject({ code: 'images_unsupported' })
  })
  it('材料分块上传 / 查进度 / 丢弃 走对应路由;交办带上 draftId + attachmentIds', async () => {
    const D = '11111111-1111-4111-8111-111111111111', A = '22222222-2222-4222-8222-222222222222'
    const state = { id: A, draftId: D, taskId: null, size: 3, sha256: 'a'.repeat(64), nextOffset: 3, status: 'ready' }
    const { b, reqs } = harness({
      'POST /m/api/attachment/chunk': ok({ ok: true, ...state }),
      'GET /m/api/attachment/upload': ok({ ok: true, ...state }),
      'POST /m/api/attachment/discard': ok({ ok: true }),
      'POST /m/api/matter/create': ok({ ok: true, receipt: RECEIPT, task: WB_TASK }, 202),
    })
    expect((await b.uploadChunk({ id: A, draftId: D, name: 'a.png', mime: 'image/png', size: 3, sha256: 'a'.repeat(64), offset: 0, contentBase64: 'AAAA' })).status).toBe('ready')
    expect((await b.uploadStatus(A, D)).nextOffset).toBe(3)
    expect(reqs.at(-1)!.path).toBe(`/m/api/attachment/upload?id=${A}&draftId=${D}`)
    await b.discardUpload(A, D)
    expect(reqs.at(-1)).toMatchObject({ body: { id: A, draftId: D } })
    await b.create({ requestId: SAY_REQ, text: '看图', draftId: D, attachmentIds: [A] })
    expect(reqs.at(-1)).toMatchObject({ body: { requestId: SAY_REQ, text: '看图', draftId: D, attachmentIds: [A] } })
  })
  it('交办选模型(2026-10-06):entryModels 只带执行者与项目目录 id;create 带 execution', async () => {
    const CAT = { source: 'native', defaultModel: 'gpt-5.6', models: [{ id: 'gpt-5.6', displayName: 'GPT-5.6', reasoningEfforts: ['low', 'high'] }] }
    const { b, reqs } = harness({
      'GET /m/api/entry/models': ok({ ok: true, catalog: CAT }),
      'POST /m/api/matter/create': ok({ ok: true, receipt: RECEIPT, task: WB_TASK }, 202),
    })
    expect((await b.entryModels('codex', 'p-0123456789abcdef0123')).models[0]!.id).toBe('gpt-5.6')
    expect(reqs.at(-1)!.path).toBe('/m/api/entry/models?providerId=codex&projectId=p-0123456789abcdef0123')
    await b.create({ requestId: SAY_REQ, text: '整理一下', providerId: 'codex', execution: { model: 'gpt-5.6', reasoningEffort: 'high' } })
    expect(reqs.at(-1)).toMatchObject({ body: { execution: { model: 'gpt-5.6', reasoningEffort: 'high' } } })
    await b.create({ requestId: SAY_REQ, text: '整理一下', execution: {} })
    expect(reqs.at(-1)!.body).not.toHaveProperty('execution')
  })
  it('这条对话用谁(2026-10-06):读与钉走 /m/api/chat/model,model=null 原样带上(跟随全局)', async () => {
    const VIEW = { ok: true, mode: 'solo', provider: 'claude', model: null, globalModel: 'claude-opus-5-5', providers: [{ id: 'claude', name: 'Claude' }] }
    const { b, reqs } = harness({ 'GET /m/api/chat/model': ok(VIEW), 'POST /m/api/chat/model': ok({ ...VIEW, provider: 'openai', model: 'DeepSeek' }) })
    expect((await b.chatModel()).globalModel).toBe('claude-opus-5-5')
    expect((await b.setChatModel('openai', 'DeepSeek')).model).toBe('DeepSeek')
    expect(reqs.at(-1)).toMatchObject({ body: { provider: 'openai', model: 'DeepSeek' } })
    await b.setChatModel('claude', null)
    expect(reqs.at(-1)!.body).toEqual({ provider: 'claude', model: null })
  })
  it('CC 记得你(2026-10-06):读记忆、逐条纠错走对应路由;不在了 ⇒ not_found', async () => {
    const VIEW = { ok: true, updated_at: null, when_label: null, mood: 'steady', failures: 0, changes: [], sections: [] }
    const { b, reqs } = harness({ 'GET /m/api/memory': ok(VIEW), 'POST /m/api/memory/correct': ok({ ok: true }) })
    expect((await b.memory()).mood).toBe('steady')
    await b.correctMemory('abc123', 'outdated')
    expect(reqs.at(-1)).toMatchObject({ body: { id: 'abc123', verdict: 'outdated' } })
    const gone = harness({ 'POST /m/api/memory/correct': ok({ ok: false, error: 'not_found' }, 404) })
    await expect(gone.b.correctMemory('abc123', 'wrong')).rejects.toMatchObject({ code: 'not_found' })
  })
  it('connections / sessions / session 走对应路由', async () => {
    const CONN = { ok: true, generatedAt: 1, sources: [{ id: 'wxvault', kind: 'plugin', name: 'wxvault', state: 'ready', latestAt: null, syncedAt: null }], computers: [], recent: [], outputs: [] }
    const ROW = { key: 'k', provider: 'codex', title: 't', project: 'p', updatedAt: 1, active: false }
    const { b, reqs } = harness({
      'GET /m/api/connections': ok(CONN),
      'GET /m/api/sessions': ok({ ok: true, items: [ROW], nextCursor: 'n' }),
      'GET /m/api/session': ({ path }) => path.includes('key=gone') ? ok({ ok: false, error: 'unsupported' }, 404) : ok({ ok: true, session: ROW, messages: [], nextCursor: null, managed: false }),
    })
    expect((await b.connections()).sources[0]!.state).toBe('ready')
    expect(reqs.at(-1)!.path).toBe('/m/api/connections')
    await b.connections(true)
    expect(reqs.at(-1)!.path).toBe('/m/api/connections?usage=refresh')
    expect(await b.sessions('codex', 'c 1')).toEqual({ items: [ROW], nextCursor: 'n' })
    expect(reqs.at(-1)!.path).toBe('/m/api/sessions?provider=codex&cursor=c%201')
    await b.sessions('claude'); expect(reqs.at(-1)!.path).toBe('/m/api/sessions?provider=claude')
    expect((await b.session('a/b', 'x y')).session.key).toBe('k')
    expect(reqs.at(-1)!.path).toBe('/m/api/session?key=a%2Fb&cursor=x%20y')
    await expect(b.session('gone')).rejects.toMatchObject({ code: 'not_found' })
  })

  it('接着做:continuePreview / continueSession 走 /m/api/session/continue(POST 幂等可重发);会话忙 ⇒ session_busy', async () => {
    const PRE = { ok: true, state: 'ready', provider: 'claude', project: 'proj', mode: 'native_resume', matterId: null }
    const { b, reqs } = harness({
      'GET /m/api/session/continue': ok(PRE),
      'POST /m/api/session/continue': ({ body }) => body.key === 'busy' ? ok({ ok: false, error: 'native_session_busy' }, 409) : ok({ ok: true, matterId: 'deadbeef', created: true }),
    })
    expect(await b.continuePreview('a/b')).toEqual({ state: 'ready', provider: 'claude', project: 'proj', mode: 'native_resume', matterId: null })
    expect(reqs.at(-1)!.path).toBe('/m/api/session/continue?key=a%2Fb')
    expect(await b.continueSession('k')).toEqual({ matterId: 'deadbeef' })
    expect(reqs.at(-1)).toMatchObject({ key: 'POST /m/api/session/continue', body: { key: 'k' }, retry: true })
    await expect(b.continueSession('busy')).rejects.toMatchObject({ code: 'session_busy' })
  })

  it('交给另一位继续:POST /m/api/matter/handoff(三键、幂等可重发);情况变了 ⇒ handoff_changed', async () => {
    const REQ = '5a7e0000-0000-4000-8000-000000000001'
    const { b, reqs } = harness({
      'POST /m/api/matter/handoff': ({ body }) => body.providerId === 'codex' ? ok({ ok: true, matterId: 'deadbeef', created: true }) : ok({ ok: false, error: 'quota_handoff_changed' }, 409),
    })
    expect(await b.handoff({ id: 'cafebabe', requestId: REQ, providerId: 'codex' })).toEqual({ matterId: 'deadbeef' })
    expect(reqs.at(-1)).toMatchObject({ key: 'POST /m/api/matter/handoff', path: '/m/api/matter/handoff', body: { id: 'cafebabe', requestId: REQ, providerId: 'codex' }, retry: true })
    await expect(b.handoff({ id: 'cafebabe', requestId: REQ, providerId: 'gemini' })).rejects.toMatchObject({ code: 'handoff_changed' })
  })
})

describe('durable single input receipt', () => {
  it('queries the exact task/request with GET only, retaining optional reason and old-server missing semantics', async () => {
    const input = { id: SAY_REQ, taskId: ID, runId: RUN, text: '保留原文', status: 'held', error: 'process_closed' }
    const found = harness({ 'GET /m/api/matter/input-receipt': ok({ ok: true, input }) })
    expect(await found.b.matterInputReceipt(ID, SAY_REQ)).toEqual(input)
    expect(found.reqs).toEqual([expect.objectContaining({ key: 'GET /m/api/matter/input-receipt', path: `/m/api/matter/input-receipt?id=${ID}&requestId=${SAY_REQ}`, body: undefined })])
    for (const error of ['not_found', 'unsupported']) {
      const missing = harness({ 'GET /m/api/matter/input-receipt': ok({ ok: false, error }, 404) })
      expect(await missing.b.matterInputReceipt(ID, SAY_REQ)).toBeNull()
      expect(missing.reqs.every(r => r.key.startsWith('GET '))).toBe(true)
    }
  })
  it('a malformed receipt is never confirmation; revoke still closes the backend', async () => {
    const malformed = harness({ 'GET /m/api/matter/input-receipt': ok({ ok: true, input: { id: SAY_REQ } }) })
    await expect(malformed.b.matterInputReceipt(ID, SAY_REQ)).rejects.toMatchObject({ code: 'unknown' })
    const revoked = harness({ 'GET /m/api/matter/input-receipt': ok({ ok: false, error: 'unauthorized' }, 401) })
    await expect(revoked.b.matterInputReceipt(ID, SAY_REQ)).rejects.toMatchObject({ code: 'revoked' })
    expect(revoked.b.connection().state).toBe('revoked')
  })
})

describe('终端里的会话(2026-10-14)', () => {
  const CLI = { session_id: 'sess-1', code: 'sess-1', source: 'claude', status: 'waiting', stale: false, project: 'blog', machine: null, last_summary: null, last_event_at: 5, last_prompt_at: null, created_at: 1, pending: { tool: 'Bash', summary: 'ls', since: 5, hash: 'ab12c', actionable: true } }
  it.each([undefined, 'v1'] as const)('按会话单读在 %s 路由族上传 session_id 并保留预览', async family => {
    const path = family === 'v1' ? '/v1/cli/sessions' : '/m/api/cli/sessions'
    const command = 'cat ./sample.txt'
    const session = { ...CLI, pending: { ...CLI.pending, display: { body: { kind: 'command', command } } } }
    const { b, reqs } = harness({ [`GET ${path}`]: ok({ ok: true, sessions: [session] }) }, family)
    const rows = await b.cliSessions(CLI.session_id)
    expect(reqs.at(-1)?.path).toBe(path + '?session_id=sess-1')
    const body = rows[0]?.pending?.display?.body
    expect(body?.kind === 'command' && body.command === command).toBe(true)
  })
  it.each([undefined, 'v1'] as const)('在 %s 列表请求并保留没接上的标记', async family => {
    const path = family === 'v1' ? '/v1/cli/sessions' : '/m/api/cli/sessions'
    const session = { ...CLI, status: 'idle', pending: null, unhooked: true }
    const { b, reqs } = harness({ [`GET ${path}`]: ok({ ok: true, sessions: [session] }) }, family)
    expect(await b.cliSessions()).toEqual([session])
    expect(reqs.at(-1)?.path).toBe(path + '?unhooked=1')
  })
  it('列表过 schema;拍板带码、不自动重试;码失效 ⇒ stale;终端自己在问 ⇒ cli_not_actionable', async () => {
    let n = 0
    const { b, reqs } = harness({
      'GET /m/api/cli/sessions': ok({ ok: true, sessions: [CLI] }),
      'POST /m/api/cli/permission': () => (n++ === 0 ? ok({ ok: true }) : n === 2 ? ok({ ok: false, error: 'cli_permission_stale' }, 409) : ok({ ok: false, error: 'cli_not_actionable' }, 409)),
    })
    expect((await b.cliSessions())[0]).toMatchObject({ session_id: 'sess-1', pending: { hash: 'ab12c', actionable: true } })
    await b.cliPermission({ sessionId: 'sess-1', hash: 'ab12c', decision: 'allow' })
    expect(reqs.at(-1)).toMatchObject({ key: 'POST /m/api/cli/permission', body: { session_id: 'sess-1', hash: 'ab12c', decision: 'allow' }, retry: undefined })
    await expect(b.cliPermission({ sessionId: 'sess-1', decision: 'deny' })).rejects.toMatchObject({ code: 'stale' })
    expect(reqs.at(-1)!.body).toEqual({ session_id: 'sess-1', decision: 'deny' })
    await expect(b.cliPermission({ sessionId: 'sess-1', decision: 'deny' })).rejects.toMatchObject({ code: 'cli_not_actionable' })
  })
  it('说一句:收下即回;在跑 ⇒ busy;结束 / 在别的电脑 ⇒ 各有各的码', async () => {
    const replies: Reply[] = [ok({ ok: true, accepted: true }), ok({ ok: false, error: 'cli_session_busy' }, 409), ok({ ok: false, error: 'cli_session_ended' }, 409), ok({ ok: false, error: 'cli_session_remote' }, 409)]
    const { b, reqs } = harness({ 'POST /m/api/cli/say': () => replies.shift()! })
    await b.cliSay('sess-1', 'go on')
    expect(reqs.at(-1)).toMatchObject({ body: { session_id: 'sess-1', text: 'go on' } })
    await expect(b.cliSay('sess-1', 'x')).rejects.toMatchObject({ code: 'busy' })
    await expect(b.cliSay('sess-1', 'x')).rejects.toMatchObject({ code: 'cli_ended' })
    await expect(b.cliSay('sess-1', 'x')).rejects.toMatchObject({ code: 'cli_remote' })
  })
  it('送进窗口(2026-10-20):say_id 与会话行的 last_say 过 schema 后还在;老 daemon 不带 ⇒ sayId null、没有 last_say', async () => {
    const LAST = { id: 'a1b2c3d4e5f6', state: 'failed', error: '没送进电脑上开着的窗口(x)', at: 9 }
    const replies: Reply[] = [ok({ ok: true, accepted: true, say_id: 'a1b2c3d4e5f6' }), ok({ ok: true, accepted: true })]
    const { b } = harness({
      'POST /m/api/cli/say': () => replies.shift()!,
      'GET /m/api/cli/sessions': ok({ ok: true, sessions: [{ ...CLI, status: 'running', pending: null, live_window: true, last_say: LAST }, { ...CLI, session_id: 'sess-2', code: 'sess-2', status: 'idle', pending: null }] }),
    })
    expect(await b.cliSay('sess-1', 'go on')).toEqual({ sayId: 'a1b2c3d4e5f6' })
    expect(await b.cliSay('sess-1', 'again')).toEqual({ sayId: null })
    const list = await b.cliSessions()
    expect(list[0]!.last_say).toEqual(LAST)
    expect(list[0]!.live_window).toBe(true)
    expect(list[1]!.last_say).toBeUndefined()
  })
  it('last_say 形状不对(state 认不出)⇒ 整份不收,不会拿去说送到', async () => {
    const { b } = harness({ 'GET /m/api/cli/sessions': ok({ ok: true, sessions: [{ ...CLI, last_say: { id: 'x', state: 'delivered', at: 1 } }] }) })
    await expect(b.cliSessions()).rejects.toMatchObject({ code: 'unknown' })
  })
  it('今天:GET /m/api/today 回结构里的 today;读不到 ⇒ 抛', async () => {
    const today = { generatedAt: 1, since: 0, windowHours: 24, needsYou: [], done: [], running: [], stuck: [], counts: { needsYou: 0, done: 0, running: 0, stuck: 0 }, unavailable: ['terminal'] }
    const { b, reqs } = harness({ 'GET /m/api/today': ok({ ok: true, today }) })
    expect(await b.today()).toEqual(today)
    expect(reqs.at(-1)).toMatchObject({ key: 'GET /m/api/today' })
    const bad = harness({ 'GET /m/api/today': ok({ ok: false, error: 'today_not_wired' }, 503) })
    await expect(bad.b.today()).rejects.toBeTruthy()
  })
})

describe('此刻页的伙伴(2026-10-18)', () => {
  const EVENT = { id: 'journal:7', ts: '2026-10-18T03:00:00.000Z', kind: 'hunt', title: 'An essay', note: null, day: '2026-10-18', hhmm: '11:00', ref: { url: 'https://example.com', image_svg: null, status: 'new' } }
  const PRESENCE = { presence: 'ok', activity: { kind: 'foraging', label: '觅食中', since: null }, news: { unread: 1, latest_kind: 'hunt', latest_title: 'An essay' } }
  const HOME = { ok: true, synced_at: '2026-10-18T04:00:00.000Z', today: '2026-10-18', presence: PRESENCE, unread: 1, seen_until: null, events: [EVENT], next_cursor: null, sources_degraded: [] }
  it('首屏:GET /m/api/home?limit=20,只留此刻页用得到的四样;过 schema', async () => {
    const { b, reqs } = harness({ 'GET /m/api/home': ok(HOME) })
    expect(await b.home('en')).toEqual({ presence: PRESENCE, seenUntil: null, unread: 1, events: [EVENT] })
    expect(reqs.at(-1)).toMatchObject({ key: 'GET /m/api/home', path: '/m/api/home?limit=20' })
    const bad = harness({ 'GET /m/api/home': ok({ ...HOME, events: [{ ...EVENT, kind: 'nope' }] }) })
    await expect(bad.b.home('en')).rejects.toMatchObject({ code: 'unknown' })
  })
  it('看到这里了:POST /m/api/seen {until},回电脑上生效后的水位;没接 ⇒ 抛', async () => {
    const { b, reqs } = harness({ 'POST /m/api/seen': ok({ ok: true, seen_until: '2026-10-18T03:00:00.000Z' }) })
    expect(await b.markSeen('2026-10-18T03:00:00.000Z')).toBe('2026-10-18T03:00:00.000Z')
    expect(reqs.at(-1)).toMatchObject({ key: 'POST /m/api/seen', body: { until: '2026-10-18T03:00:00.000Z' } })
    const off = harness({ 'POST /m/api/seen': ok({ ok: false, error: 'seen_not_wired' }, 503) })
    await expect(off.b.markSeen('2026-10-18T03:00:00.000Z')).rejects.toBeTruthy()
  })
})

describe('CC 的信(2026-10-18)', () => {
  const L = { id: '2026-10-16-abc123', day: '2026-10-16', sentAt: 1, requested: true, via: 'app', opening: '终于接上 Cursor 了', pages: 2 }
  it('letters:过 schema、只回列表;letterPageChunk 拼 id / p / offset、去掉 ok', async () => {
    const { b, reqs } = harness({
      'GET /m/api/letters': ok({ ok: true, letters: [L] }),
      'GET /m/api/letters/page': ok({ ok: true, name: 'x.png', mime: 'image/png', size: 3, sha256: 'a'.repeat(64), offset: 0, nextOffset: 3, contentBase64: 'AAAA' }),
    })
    expect(await b.letters()).toEqual([L])
    const c = await b.letterPageChunk({ id: L.id, page: 2, offset: 131072 })
    expect(reqs.at(-1)!.path).toBe('/m/api/letters/page?id=2026-10-16-abc123&p=2&offset=131072')
    expect('ok' in c).toBe(false)
    expect(c.size).toBe(3)
  })
  it('页不在了 ⇒ not_found;形状不对 ⇒ unknown(不当成功)', async () => {
    const gone = harness({ 'GET /m/api/letters/page': ok({ ok: false, error: 'not_found' }, 404) })
    await expect(gone.b.letterPageChunk({ id: L.id, page: 1, offset: 0 })).rejects.toMatchObject({ code: 'not_found' })
    const bad = harness({ 'GET /m/api/letters': ok({ ok: true, letters: [{ id: 1 }] }) })
    await expect(bad.b.letters()).rejects.toMatchObject({ code: 'unknown' })
  })
})

describe('定时(2026-10-20)', () => {
  const JOB = { id: 'j1', label: '每天 08:00(上海)', text: '早报', brief: true, paused: false, last: { day: '2026-10-20', status: 'sent', label: '说了' } }
  it('jobs:过 schema、去掉 ok;jobsAction 正文恰好 { id, action }', async () => {
    const { b, reqs } = harness({
      'GET /m/api/jobs': ok({ ok: true, timezone: 'Asia/Shanghai', executor: null, jobs: [JOB] }),
      'POST /m/api/jobs/action': ok({ ok: true }),
    })
    const v = await b.jobs()
    expect('ok' in v).toBe(false)
    expect(v).toEqual({ timezone: 'Asia/Shanghai', executor: null, jobs: [JOB] })
    await b.jobsAction('j1', 'pause')
    expect(reqs.at(-1)).toMatchObject({ key: 'POST /m/api/jobs/action' })
    expect(reqs.at(-1)!.body).toEqual({ id: 'j1', action: 'pause' })
  })
  it('不在了 ⇒ not_found;形状不对 ⇒ unknown(不当成功)', async () => {
    const gone = harness({ 'POST /m/api/jobs/action': ok({ ok: false, error: 'not_found' }, 404) })
    await expect(gone.b.jobsAction('j9', 'remove')).rejects.toMatchObject({ code: 'not_found' })
    const bad = harness({ 'GET /m/api/jobs': ok({ ok: true, timezone: 'UTC', executor: 'claude', jobs: [{ id: 'j1' }] }) })
    await expect(bad.b.jobs()).rejects.toMatchObject({ code: 'unknown' })
  })
})

describe('CC 做过的事(B9,2026-10-20)', () => {
  const ITEMS = [
    { id: 'together:e5f6a7b8', kind: 'together', at: 1_760_000_000_000, title: '一起做「整理笔记」做完了', ref: { type: 'task', id: 'e5f6a7b8' } },
    { id: 'log:1:', kind: 'proactive', at: 1_759_999_000_000, title: '想跟你说一句,没发出去' },
  ]
  it('activity:过 schema、去掉 ok;ref / degraded / next 都留着(zod 没剥);游标进查询串', async () => {
    const { b, reqs } = harness({ 'GET /m/api/activity': ok({ ok: true, items: ITEMS, next: 'MTIzfGE', degraded: ['letters'] }) })
    const v = await b.activity()
    expect(reqs.at(-1)!.path).toBe('/m/api/activity')
    expect('ok' in v).toBe(false)
    expect(v).toEqual({ items: ITEMS, next: 'MTIzfGE', degraded: ['letters'] })
    await b.activity({ cursor: 'a/b+c' })
    expect(reqs.at(-1)!.path).toBe('/m/api/activity?cursor=a%2Fb%2Bc')
  })
  it('链接令牌 403 ⇒ 抛错;形状不对 ⇒ unknown(不当成功)', async () => {
    // 认不得的 kind 不算坏形状(#436 改成 z.string():daemon 多一类时老包照样能看)
    const unknownKind = harness({ 'GET /m/api/activity': ok({ ok: true, items: [{ id: 'x', kind: 'nope', at: 1, title: 't' }], next: null, degraded: [] }) })
    await expect(unknownKind.b.activity()).resolves.toMatchObject({ items: [{ id: 'x', kind: 'nope' }] })
    // 真坏的形状(缺 id、at 不是数)⇒ unknown,不当成功
    const bad = harness({ 'GET /m/api/activity': ok({ ok: true, items: [{ kind: 'job', at: 'x', title: 't' }], next: null, degraded: [] }) })
    await expect(bad.b.activity()).rejects.toMatchObject({ code: 'unknown' })
    const denied = harness({ 'GET /m/api/activity': ok({ ok: false, error: 'forbidden' }, 403) })
    await expect(denied.b.activity()).rejects.toBeInstanceOf(Error)
  })
})

describe('待办与 CC 画的你(收敛清单 ④,2026-10-21)', () => {
  const ROW = { id: 7, contact: 'mum', predicate: 'obligation', value: '周末回家吃饭', time_ref: '周六', updated_at: 1_760_000_000, display: '妈妈' }
  const STATE = { ok: true, name: 'CC', todos: { active: [ROW], settled: [{ ...ROW, id: 8, time_ref: null }] }, portrait: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 320"></svg>', portraitPng: 'iVBORw0KGgo=', stickers: [{ file: 'a.png', tags: ['开心'] }] }
  it('pocket:读 /m/api/state,只留待办与 PNG 画像(名字、SVG、表情库不要);没有 portraitPng(老 daemon / 不是 macOS)⇒ null', async () => {
    const { b, reqs } = harness({ 'GET /m/api/state': ok(STATE) })
    const v = await b.pocket()
    expect(reqs.at(-1)).toMatchObject({ key: 'GET /m/api/state', path: '/m/api/state' })
    expect(v).toEqual({ todos: { active: [ROW], settled: [{ ...ROW, id: 8, time_ref: null }] }, portraitPng: 'iVBORw0KGgo=' })
    const { portraitPng: _png, ...old } = STATE
    const none = harness({ 'GET /m/api/state': ok(old) })
    expect((await none.b.pocket()).portraitPng).toBeNull()
    const bad = harness({ 'GET /m/api/state': ok({ ...STATE, portraitPng: 42 }) })
    await expect(bad.b.pocket()).rejects.toMatchObject({ code: 'unknown' })
  })
  it('setTodo:正文恰好 { id, status };完成 = resolved、捞回 = active', async () => {
    const { b, reqs } = harness({ 'POST /m/api/todo': ok({ ok: true }) })
    await b.setTodo(7, 'resolved')
    expect(reqs.at(-1)).toMatchObject({ key: 'POST /m/api/todo', path: '/m/api/todo' })
    expect(reqs.at(-1)!.body).toEqual({ id: 7, status: 'resolved' })
    await b.setTodo(8, 'active')
    expect(reqs.at(-1)!.body).toEqual({ id: 8, status: 'active' })
  })
  it('错误:没接待办 ⇒ unavailable;正文不对 ⇒ invalid;形状不对 ⇒ unknown(不当成功)', async () => {
    const unwired = harness({ 'POST /m/api/todo': ok({ ok: false, error: 'todos_not_wired' }, 503) })
    await expect(unwired.b.setTodo(7, 'resolved')).rejects.toMatchObject({ code: 'unavailable' })
    const bad = harness({ 'POST /m/api/todo': ok({ ok: false, error: 'invalid' }, 400) })
    await expect(bad.b.setTodo(7, 'resolved')).rejects.toMatchObject({ code: 'invalid' })
    const weird = harness({ 'POST /m/api/todo': ok({ ok: 'yes' }) })
    await expect(weird.b.setTodo(7, 'resolved')).rejects.toMatchObject({ code: 'unknown' })
    const shape = harness({ 'GET /m/api/state': ok({ ...STATE, todos: { active: [{ id: 'x' }], settled: [] } }) })
    await expect(shape.b.pocket()).rejects.toMatchObject({ code: 'unknown' })
  })
})

describe('P3f / M6f compatibility', () => {
  it.each([undefined, 'v1'] as const)('App reads both route families and old/new payloads: %s', async family => {
    const prefix = family ? '/v1' : '/m/api'
    const matter = family ? { ...MATTER, state: 'working', archivedAt: null } : MATTER
    const h = harness({
      [`GET ${prefix}/matters`]: ok({ ...(family ? {} : { ok: true }), matters: [matter] }),
      [`GET ${prefix}/matter`]: ok({ ...(family ? {} : { ok: true }), ...DETAIL, matter }),
      [`POST ${prefix}/matter/worktree`]: ok({ error: family ? 'script_approval_required' : 'script_needs_computer' }, 428),
    }, family)
    expect(h.last().opts.build).toBe('4')
    expect(await h.b.matters('zh-Hans')).toEqual([matter])
    expect((await h.b.matter(ID, 'zh-Hans')).matter).toEqual(matter)
    await expect(h.b.worktreeScript({ id: ID, action: 'run' })).rejects.toMatchObject({ code: 'scripts_unapproved' })
    expect(h.reqs.map(r => r.key)).toEqual([`GET ${prefix}/matters`, `GET ${prefix}/matter`, `POST ${prefix}/matter/worktree`])
    h.b.dispose()
  })
})

it('v1 keeps list defaults, search projection, say envelope, transcription fields, and todo no-op', async () => {
  const h = harness({
    'GET /v1/matters': ok({ matters: [] }),
    'GET /v1/matter/owner-chat/search': ok({ hits: [{ id: 'h', kind: 'user', text: 'x'.repeat(601), createdAt: 10 }] }),
    'POST /v1/matter/say': ok({ kind: 'chat', reply: 'hello' }),
    'POST /v1/companion/transcribe': ok({ ok: true, text: 'hello' }),
    'POST /v1/knowledge/facts/set_fact_status': ok({ ok: false }),
  }, 'v1')
  await h.b.matters('zh-Hans')
  expect(h.reqs.at(-1)?.path).toBe('/v1/matters?exclude=terminal%2Cact&status=open%2Creplied%2Cdone&limit=50&taskState=1')
  expect(await h.b.chatSearch('hello')).toEqual([{ id: 'h', role: 'me', text: 'x'.repeat(600), truncated: true, at: 10, source: null }])
  expect(h.reqs.at(-1)?.path).toBe('/v1/matter/owner-chat/search?q=hello&limit=30')
  expect(await h.b.say(ID, 'hello', SAY_REQ)).toEqual({ kind: 'chat', reply: 'hello' })
  expect(await h.b.transcribe({ mime: 'audio/m4a', audioBase64: 'YQ==' })).toBe('hello')
  expect(h.reqs.at(-1)?.body).toEqual({ mime: 'audio/m4a', audio_b64: 'YQ==' })
  await expect(h.b.setTodo(1, 'resolved')).resolves.toBeUndefined()
  h.b.dispose()
})

describe('T4 topics use the shared v1 schemas and protected device transport', () => {
  it('lists and reads without opening; explicit opens carry the same idempotency request id', async () => {
    const topic = { id: 't1', title: '备份', description: '', summary: '', bubbleState: 'closed', lastRecalledAt: null, lastOpenedByOwnerAt: null, activityRevision: 0, matterSummary: { waiting: 0, running: 0, total: 0 } }
    const empty = { total: 0, nextCursor: null }
    const h = harness({
      'GET /v1/memory/topics': ok({ topics: [topic], nextCursor: null, revision: 'r1' }),
      'GET /v1/memory/topics/detail': ok({ topic, entries: [], matters: [], messages: [], pages: { entries: empty, matters: empty, messages: empty }, revision: 'r1' }),
      'POST /v1/memory/topics/open': ok({ id: 't1', bubbleState: 'open', revision: 'r2' }),
    })
    expect((await h.b.topics({ view: 'recent', limit: 6 })).topics[0]?.bubbleState).toBe('closed')
    await h.b.topicDetail({ id: 't1' })
    expect(h.reqs.every(r => r.key.startsWith('GET'))).toBe(true)
    await h.b.topicOpen('t1', REQ)
    expect(h.reqs.at(-1)).toMatchObject({ key: 'POST /v1/memory/topics/open', body: { id: 't1', requestId: REQ }, retry: true })
    const seen: unknown[] = []
    h.b.subscribe('topics', d => seen.push(d))
    h.last().subs.get('topics')?.({ revision: 'r2', recentIds: ['t1'], openIds: ['t1'], hasMoreOpen: false })
    h.last().subs.get('topics')?.({ revision: 7 })
    expect(seen).toHaveLength(1)
    h.b.dispose()
  })
})


it('T5d reads capabilities through protocol and uses shared owner window/work/events/stop contracts',async()=>{
  const h=harness({
    'GET /v1/matter/owner-chat/window':ok({messages:[{messageId:'old',kind:'text',text:'original',createdAt:1,source:'wechat'}],anchor:'old',earlier:'old',later:'old'}),
    'GET /v1/matter/owner-chat/work':ok({references:[],results:[]}),
    'GET /v1/matter/owner-chat/events':ok({running:{turnId:'turn',runId:null},events:[],cursor:12}),
    'POST /v1/matter/owner-chat/stop':ok({stopped:true}),
  },'v1',{routes:'v1',topics:'v1'})
  h.status('ready');expect(h.b.connection().topics).toBe('v1')
  expect((await h.b.conversationWindow!({anchor:'old'})).messages[0]?.messageId).toBe('old')
  expect(await h.b.conversationWork!()).toEqual({references:[],results:[]})
  expect((await h.b.conversationEvents!(10)).cursor).toBe(12)
  await h.b.stopConversation!('turn')
  expect(h.reqs.map(r=>r.path)).toEqual(['/v1/matter/owner-chat/window?anchor=old','/v1/matter/owner-chat/work','/v1/matter/owner-chat/events?since=10','/v1/matter/owner-chat/stop'])
  expect(h.reqs.at(-1)?.body).toEqual({turnId:'turn'})
  h.b.dispose()
})

it.each(['m', 'v1'] as const)('%s preserves daemon reply attribution through the real App read schemas', async family => {
  const attribution = { speaker: 'agent', provider: 'codex', model: 'model-id', turnId: 'turn' }
  const chatPath = family === 'v1' ? '/v1/matter/owner-chat/page' : '/m/api/chat'
  const matterPath = family === 'v1' ? '/v1/matter' : '/m/api/matter'
  const h = harness({
    [`GET ${chatPath}`]: ok({ ok: true, matterId: ID, title: 'CC', messages: [{ id: 'reply', role: 'cc', kind: 'text', text: 'original', at: 1, source: 'phone', truncated: false, ...attribution }], hasMore: false, nextBefore: null, pending: null, failed: null }),
    [`GET ${matterPath}`]: ok({ ok: true, ...DETAIL, events: [{ kind: 'text', text: 'matter answer', createdAt: 1, ...attribution }] }),
    'GET /v1/matter/owner-chat/window': ok({ messages: [{ messageId: 'reply', kind: 'text', text: 'original', createdAt: 1, source: 'phone', ...attribution }], anchor: 'reply', earlier: null, later: null }),
    'GET /v1/matter/owner-chat/work': ok({ references: [], results: [{ id: 'result', matterId: ID, messageId: null, text: 'result', createdAt: 1, ...attribution }] }),
    'GET /v1/matter/owner-chat/events': ok({ running: { turnId: 'turn', runId: null }, events: [{ id: 'event', cursor: 1, kind: 'agent_message', text: 'stream', createdAt: 1, ...attribution }], cursor: 1 }),
  }, family === 'v1' ? 'v1' : undefined)
  try {
    h.status('ready')
    expect((await h.b.chat({})).messages[0]).toMatchObject(attribution)
    expect((await h.b.matter(ID, 'en')).events[0]).toMatchObject(attribution)
    expect((await h.b.conversationWindow!({ anchor: 'reply' })).messages[0]).toMatchObject(attribution)
    expect((await h.b.conversationWork!()).results[0]).toMatchObject(attribution)
    expect((await h.b.conversationEvents!()).events[0]).toMatchObject(attribution)
  } finally { h.b.dispose() }
})

describe('task network pause is separate from phone connectivity',()=>{
 it.each(['m','v1'] as const)('%s preserves the narrow optional pause projection and recovery',async family=>{
  const task={id:ID,title:'work',status:'running',phase:'working',providerId:'codex',path:'',error:null,updatedAt:1,networkSuspended:{since:42,privateDetail:'never projected'}}
  let paused=true
  const h=harness({[family==='v1'?'GET /v1/matter':'GET /m/api/matter']:()=>ok({ok:true,...DETAIL,task:{...task,networkSuspended:paused?task.networkSuspended:undefined}})},family==='v1'?'v1':undefined)
  h.status('ready')
  expect((await h.b.matter(ID,'en')).task?.networkSuspended).toEqual({since:42})
  expect(h.b.connection().state).toBe('online')
  paused=false
  expect((await h.b.matter(ID,'en')).task?.networkSuspended).toBeUndefined()
  expect(h.b.connection().state).toBe('online')
 })
})

describe('paired notebook', () => {
  const day = '2026-11-04'
  const entry = { id: '45600000-0000-4000-8000-000000000001', createdAt: 100, day, body: 'private synthetic line',
    author: 'owner', origin: 'app', clientId: 'test-client', struckAt: null, refId: null }
  it('uses the common routes, serializes writes without origin and validates replies', async () => {
    const page = { day, today: day, days: [day], entries: [entry], pen: { font: 'kai', ink: 'blueBlack', reason: '' }, penPending: false, paper: 'ruled', nextAfter: entry.id }
    const { b, reqs, logs } = harness({
      'GET /v1/notebook': ok(page),
      'POST /v1/notebook/write': ok({ entry }),
      'POST /v1/notebook/strike': ok({ ok: true }),
      'POST /v1/notebook/delete': ok({ ok: true }),
      'POST /v1/notebook/paper': ok({ paper: 'plain' }),
    }, 'v1')
    expect(await b.notebookPage({ day, after: entry.id, fonts: 'kai,hand,fangsong,songItalic' })).toEqual(page)
    expect(await b.notebookWrite({ body: entry.body, clientId: entry.clientId })).toEqual(entry)
    await b.notebookStrike(entry.id, true)
    await b.notebookDelete(entry.id)
    expect(await b.notebookPaper('plain')).toBe('plain')
    expect(reqs.map(r => [r.key, r.body])).toEqual([
      ['GET /v1/notebook', undefined],
      ['POST /v1/notebook/write', { body: entry.body, clientId: entry.clientId }],
      ['POST /v1/notebook/strike', { id: entry.id, struck: true }],
      ['POST /v1/notebook/delete', { id: entry.id }],
      ['POST /v1/notebook/paper', { paper: 'plain' }],
    ])
    expect(new URL(reqs[0]!.path, 'https://example.test').searchParams.get('fonts')).toBe('kai,hand,fangsong,songItalic')
    expect(logs.join(' ')).not.toContain(entry.body)
  })
  it('returns cascade IDs and requests the scoped deletion feed cursor', async () => {
    const deleted = [{ id: entry.id, clientId: entry.clientId, clearsPenReason: false }]
    const feed = { deleted, nextAfter: 8, more: false }
    const { b, reqs } = harness({
      'POST /v1/notebook/delete': ok({ ok: true, deleted }),
      'GET /v1/notebook/deletions': ok(feed),
    }, 'v1')
    expect(await b.notebookDelete(entry.id)).toEqual(deleted)
    expect(await b.notebookDeletions(7)).toEqual(feed)
    expect(new URL(reqs[1]!.path, 'https://example.test').searchParams.get('after')).toBe('7')
  })

  it('interprets a deleted write acknowledgement without restoring its body', async () => {
    const { b } = harness({ 'POST /v1/notebook/write': ok({ deleted: true }) }, 'v1')
    expect(await b.notebookWrite({ body: entry.body, clientId: entry.clientId })).toBeNull()
  })
  it('drops malformed and failed responses without including notebook text in errors or logs', async () => {
    const { b, logs } = harness({
      'GET /v1/notebook': ok({ entries: [entry] }),
      'POST /v1/notebook/write': ok({ error: entry.body }, 500),
    })
    await expect(b.notebookPage({})).rejects.toMatchObject({ code: 'unknown', message: 'unknown' })
    await expect(b.notebookWrite({ body: entry.body, clientId: entry.clientId })).rejects.toMatchObject({ code: 'unknown', message: 'unknown' })
    expect(logs.join(' ')).not.toContain(entry.body)
  })
})

describe('LiveBackend 本子回信', () => {
  const unseen = 'GET /v1/notebook/unseen'
  const seen = 'POST /v1/notebook/seen'
  const day = '2026-11-22'

  it.each([
    ok(null, 404),
    ok({ ok: false, error: 'unknown_route' }, 400),
    ok({ error: 'route_not_allowed' }, 403),
  ])('只在本次后端请求一次不存在的未读路由 %#', async missing => {
    const { b, reqs, status } = harness({ [unseen]: missing })
    status('ready')
    expect(await b.notebookUnseen()).toBeUndefined()
    b.setActive(false)
    b.setActive(true)
    status('ready')
    expect(await b.notebookUnseen()).toBeUndefined()
    expect(reqs.map(r => r.key)).toEqual([unseen])
    expect(await harness({ [unseen]: ok({ ok: true, unseen: true, day }) }).b.notebookUnseen()).toBe(day)
  })

  it('坏响应当没有，后续照问；确认走设备路由并检查请求和回执', async () => {
    const responses = [
      new Error('timeout'),
      ok({ ok: true, unseen: true, day: '2026-02-30' }),
      ok({ ok: true, unseen: false, day: null }),
      ok({ ok: true, unseen: true, day }),
    ]
    const { b, reqs } = harness({
      [unseen]: () => responses.shift()!,
      [seen]: ({ body }) => body.ids[0] === 'reply-1' ? ok({ ok: true }) : ok({}),
    })
    expect(await b.notebookUnseen()).toBeUndefined()
    expect(await b.notebookUnseen()).toBeUndefined()
    expect(await b.notebookUnseen()).toBeUndefined()
    expect(await b.notebookUnseen()).toBe(day)
    await expect(b.notebookSeen([])).rejects.toMatchObject({ code: 'invalid' })
    await expect(b.notebookSeen(Array.from({ length: 51 }, () => 'id'))).rejects.toMatchObject({ code: 'invalid' })
    await expect(b.notebookSeen(['reply-1'])).resolves.toBeUndefined()
    await expect(b.notebookSeen(['reply-2'])).rejects.toMatchObject({ code: 'unknown' })
    expect(reqs.filter(r => r.key === seen).map(r => r.body)).toEqual([{ ids: ['reply-1'] }, { ids: ['reply-2'] }])
  })
})

describe('phone join approval snapshots', () => {
  it('drops invalid snapshots and never replays a pre-reconnect approval list to a new subscriber', () => {
    const { b, last, status } = harness()
    const current: unknown[] = [], afterReconnect: unknown[] = []
    const off = b.subscribe('phone-joins', value => current.push(value))
    status('ready')
    const card = { requestId: 'A'.repeat(22), computerId: 'r' + 'a'.repeat(26), phoneName: '<b>Phone</b>', code: 'PAB2CD', createdAt: 1, expiresAt: 601 }
    last().subs.get('phone-joins')!({ items: [{ ...card, code: 'wrong' }] })
    last().subs.get('phone-joins')!({ items: [card] })
    expect(current).toEqual([{ items: [card] }])
    status('down')
    status('ready')
    const offNext = b.subscribe('phone-joins', value => afterReconnect.push(value))
    expect(afterReconnect).toEqual([])
    last().subs.get('phone-joins')!({ items: [] })
    expect(afterReconnect).toEqual([{ items: [] }])
    offNext()
    off()
    b.dispose()
  })

  it('discards the decision result from an earlier tunnel connection', async () => {
    const { b, status } = harness({ 'POST /v1/phone/joins/resolve': ok({ state: 'approved' }) })
    status('ready')
    const result = b.resolvePhoneJoin!({ requestId: 'A'.repeat(22), decision: 'allow' })
    status('down')
    status('ready')
    expect(await result).toBe('unavailable')
    b.dispose()
  })
})

it('standing goals: checks the switch before any goal route, including after it turns off', async () => {
  let enabled = false
  const {b,reqs} = harness({
    'GET /v1/places': () => ok({places:[],version:'fixture',...(enabled ? {standingGoals:true} : {})}),
    'GET /v1/standing-goals': ok({goals:[],nextCursor:null}),
  }, 'v1')
  await expect(b.goals!.list({})).rejects.toMatchObject({code:'standing_goals_off'})
  expect(reqs.map(r => r.key)).toEqual(['GET /v1/places'])
  enabled = true
  await expect(b.goals!.list({})).resolves.toEqual({goals:[],nextCursor:null})
  enabled = false
  await expect(b.goals!.read('matter')).rejects.toMatchObject({code:'standing_goals_off'})
  expect(reqs.filter(r => r.key.includes('standing-goal')).map(r => r.key)).toEqual(['GET /v1/standing-goals'])
  b.dispose()
})
