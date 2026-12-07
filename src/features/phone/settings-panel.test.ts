import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { makeSettingsPanel as makePanel, SETTINGS_LINK_TTL_MS, type SettingsPanel } from './settings-panel'
import { withPanelV1, type PanelDepsWithFakes } from './test-panel-v1'
import { serve } from '../../lib/runtime/http'
import { memoryPhoneRoutes } from '../memory'
import { stickerPhoneRoutes } from '../stickers'
/**
 * P3c-1:并成别名的旧路径翻到 /v1,面板要接上内部 API 的分发(test-panel-v1.ts 照 pipeline-deps.ts 拼)。
 * 这里的假实现只给几个字段(并之前面板也不核 /v1 的响应契约),所以不核契约;契约由 phone-api-schema / 真服务的测试管。
 */
const makeSettingsPanel = (d: PanelDepsWithFakes) => makePanel(withPanelV1(d, { responseContracts: false }))
import { writeFileSync as wf } from 'node:fs'

const OWNER = 'owner_chat@im.wechat'

function seedStateDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'settings-panel-'))
  mkdirSync(join(dir, 'memory', OWNER), { recursive: true })
  writeFileSync(join(dir, 'memory', OWNER, 'persona.md'), '# 性格\n温柔一点')
  writeFileSync(join(dir, 'agent-config.json'), JSON.stringify({ provider: 'claude', bot_name: 'CC', knowledge_enabled: true }))
  return dir
}

// 审计 10-20:送话给执行者的写操作只给设备令牌。测试里先配对拿一枚设备令牌(配对会用掉链接令牌,之后再发一枚)。
async function deviceOf(p: { issueToken(): string }, base: string): Promise<string> {
  const link = p.issueToken()
  return ((await (await fetch(`${base}/set/api/pair?t=${link}`, { method: 'POST' })).json()) as { device_token: string }).device_token
}

describe('settings panel', () => {
  let stateDir: string
  let panel: SettingsPanel
  let nowMs: number
  const prefs: Record<string, Record<string, unknown>> = {}
  const setUserName = vi.fn(async () => {})
  const audit = vi.fn()
  const MATTER = { id: 'deadbeef', kind: 'task', title: '整理周报', projectPath: '/work/report', status: 'replied', ownerChatId: OWNER, createdAt: 1, updatedAt: 2 }
  const matters = { list: vi.fn(() => [MATTER]), detail: vi.fn(() => ({ matter: MATTER, bindings: [], sessions: [], task: null, events: [{ kind: 'text', text: '做好了', createdAt: 3 }] })), say: vi.fn(async () => ({ kind: 'task', task: { id: 'deadbeef' } })), seenOnPhone: vi.fn() }

  beforeEach(() => {
    stateDir = seedStateDir()
    nowMs = 1_000_000
    prefs[OWNER] = { split: false }
    panel = makeSettingsPanel({
      stateDir,
      ownerChatId: () => OWNER,
      todos: {
        facts: {
          findFacts: (_k, _p, _q, status) => ({ results: status === 'active'
            ? [{ id: 7, contact: 'wx_f', predicate: '还书', value: '答应还《三体》', time_ref: null, updated_at: 100 }]
            : [{ id: 9, contact: 'wx_f', predicate: 'x', value: '已还的书', time_ref: null, updated_at: 90 }] }),
          setFactStatus: (id, status) => { prefs['_lastSet'] = { id, status } as never; return { ok: true } },
        },
        names: () => [{ username: 'wx_f', display: '小飞' }],
      },
      stickers: { list: () => [{ file: 'bear.png', tags: ['开心'] }], dir: join(stateDir, 'stickers') },
      chatPrefs: {
        get: (c) => prefs[c] ?? {},
        set: (c, patch) => { prefs[c] = { ...(prefs[c] ?? {}), ...patch }; return prefs[c]! },
      },
      getUserName: () => '大人',
      setUserName,
      audit,
      matters,
      remote: {
        isEnabled: () => { try { return JSON.parse(readFileSync(join(stateDir, 'agent-config.json'), 'utf8')).remote_tunnel === true } catch { return false } },
        setEnabled: (on) => {
          const cfg = JSON.parse(readFileSync(join(stateDir, 'agent-config.json'), 'utf8'))
          cfg.remote_tunnel = on
          writeFileSync(join(stateDir, 'agent-config.json'), JSON.stringify(cfg))
        },
        requestRestart: () => { prefs['_restarted'] = { yes: true } as never },
      },
      log: () => {},
      now: () => nowMs,
    })
  })
  afterEach(async () => {
    await panel.stop()
    rmSync(stateDir, { recursive: true, force: true })
  })

  it('does not accept a LAN device request as a v2 phone join decision', async () => {
    const pairing = await panel.handleRequest(new Request(
      `http://127.0.0.1/set/api/pair?t=${panel.issueToken()}`, { method: 'POST' },
    ))
    const { device_token } = await pairing.json() as { device_token: string }
    expect(device_token).toBeTruthy()
    const response = await panel.handleRequest(new Request(
      `http://127.0.0.1/v1/phone/joins/resolve?d=${device_token}&_via=tunnel`, {
        method: 'POST', body: JSON.stringify({ requestId: 'one', decision: 'allow' }),
      },
    ))
    expect(response.status).toBe(403)
    expect(await response.json()).toEqual({ error: 'device_only' })
  })

  it('apply: forget_devices wipes all paired device tokens (they stop validating)', async () => {
    const { port } = await panel.start(0)
    const base = `http://127.0.0.1:${port}`
    const t = panel.issueToken()
    const r = await (await fetch(`${base}/set/api/pair?t=${t}`, { method: 'POST' })).json() as { device_token: string }
    expect(panel.validToken(r.device_token)).toBe(true)
    expect((await panel.apply({ op: 'forget_devices' })).ok).toBe(true)
    expect(panel.validToken(r.device_token)).toBe(false)   // revoked immediately
    const st = panel.state() as { remote?: { devices: unknown[] } }
    expect(st.remote?.devices).toEqual([])   // 2026-09-29 起是设备列表(按台撤销)
  })

  it('apply: set_remote toggles remote_tunnel in config and requests a restart', async () => {
    expect((await panel.apply({ op: 'set_remote', enabled: true })).ok).toBe(true)
    expect(JSON.parse(readFileSync(join(stateDir, 'agent-config.json'), 'utf8')).remote_tunnel).toBe(true)
    expect(prefs['_restarted']).toEqual({ yes: true })
    expect((await panel.apply({ op: 'set_remote', enabled: 'nope' })).ok).toBe(false)
  })

  it('issueToken: fresh token validates; expires after TTL; reissue revokes the old one', () => {
    const t1 = panel.issueToken()
    expect(panel.validToken(t1)).toBe(true)
    nowMs += SETTINGS_LINK_TTL_MS + 1
    expect(panel.validToken(t1)).toBe(false)
    nowMs = 1_000_000
    const t2 = panel.issueToken()
    const t3 = panel.issueToken()
    expect(panel.validToken(t2)).toBe(false)   // replaced
    expect(panel.validToken(t3)).toBe(true)
  })

  it('link tokens never look like device tokens — the phone page treats a leading "d" as a paired device', () => {
    // 以前是裸 16 字节 hex:1/16 的链接以 d 开头,手机页会把它当长期令牌存下、隐藏配对条,10 分钟后 401。
    for (let i = 0; i < 64; i++) expect(panel.issueToken()).toMatch(/^t[0-9a-f]{32}$/)
  })

  it('activeLinkToken: the current link while it is valid, null once expired (the tunnel accepts only this one)', () => {
    expect(panel.activeLinkToken()).toBeNull()
    const t = panel.issueToken()
    expect(panel.activeLinkToken()).toBe(t)
    nowMs += SETTINGS_LINK_TTL_MS + 1
    expect(panel.activeLinkToken()).toBeNull()
  })

  it('state() assembles name/persona/prefs/config for the owner', () => {
    const s = panel.state() as { ok: true; name: string; persona: string; prefs: Record<string, unknown>; config: Record<string, unknown> }
    expect(s.ok).toBe(true)
    expect(s.name).toBe('大人')
    expect(s.persona).toContain('温柔一点')
    expect(s.prefs).toEqual({ split: false })
    expect(s.config['bot_name']).toBe('CC')
    expect(s.config['knowledge_enabled']).toBe(true)
    expect(s.config['provider']).toBe('claude')    // 默认大脑现在是面板键(2026-09-09)
  })

  it('apply: set_name normalizes 叫我-phrases; set_persona writes the file', async () => {
    expect((await panel.apply({ op: 'set_name', name: '叫我老板' })).ok).toBe(true)
    expect(setUserName).toHaveBeenCalledWith(OWNER, '老板')
    expect((await panel.apply({ op: 'set_persona', content: '# 性格\n毒舌一点' })).ok).toBe(true)
    expect(readFileSync(join(stateDir, 'memory', OWNER, 'persona.md'), 'utf8')).toBe('# 性格\n毒舌一点')
  })

  it('apply: set_pref validates keys and values', async () => {
    expect((await panel.apply({ op: 'set_pref', key: 'care', value: 'high' })).ok).toBe(true)
    expect(prefs[OWNER]!['care']).toBe('high')
    expect((await panel.apply({ op: 'set_pref', key: 'care', value: 'max' })).ok).toBe(false)
    expect((await panel.apply({ op: 'set_pref', key: 'split', value: true })).ok).toBe(true)
    expect((await panel.apply({ op: 'set_pref', key: 'nope', value: true })).ok).toBe(false)
  })

  it('apply: set_config only touches panel-whitelisted keys and audits', async () => {
    expect((await panel.apply({ op: 'set_config', key: 'bot_name', value: '小柴' })).ok).toBe(true)
    expect(audit).toHaveBeenCalled()
    const cfg = JSON.parse(readFileSync(join(stateDir, 'agent-config.json'), 'utf8'))
    expect(cfg.bot_name).toBe('小柴')
    // provider IS panel-writable now (默认大脑);a non-surface key is the refused example
    expect((await panel.apply({ op: 'set_config', key: 'dangerouslySkipPermissions', value: 'true' })).ok).toBe(false)
    expect((await panel.apply({ op: 'nonsense' })).ok).toBe(false)
  })

  it('project memory switch is visible, writable and retained by settings state', async () => {
    const key = 'companion.project_memory_into_sessions'
    expect((panel.state() as { config: Record<string, unknown> }).config[key]).toBe(true)
    expect(await panel.apply({ op: 'set_config', key, value: 'false' })).toMatchObject({ ok: true })
    expect((panel.state() as { config: Record<string, unknown> }).config[key]).toBe(false)
    expect(JSON.parse(readFileSync(join(stateDir, 'companion', 'config.json'), 'utf8')).project_memory_into_sessions).toBe(false)
  })

  it('HTTP: everything without a valid token is 401; with token the API round-trips', async () => {
    const { port } = await panel.start(0)
    const base = `http://127.0.0.1:${port}`
    const expired = await fetch(`${base}/set`)
    expect(expired.status).toBe(401)
    // 单次配对(plan 7a):用过的码也落到这页 —— 文案得说「用过或过期」,不只是「过期」。
    const expiredHtml = await expired.text()
    expect(expiredHtml).toContain('这个链接已经用过或过期了，回微信跟 CC 再要一个')
    expect(expiredHtml).not.toContain('链接过期啦')
    expect((await fetch(`${base}/set/api/state?t=wrong`)).status).toBe(401)
    const t = panel.issueToken()
    const page = await fetch(`${base}/set?t=${t}`)
    expect(page.status).toBe(200)
    const pageHtml = await page.text()
    expect(pageHtml).toContain('陪伴方式')
    // /set 页里 API 回 401 时的提示(sapi):同一句。
    expect(pageHtml).toContain('这个链接已经用过或过期了，回微信跟 CC 再要一个')
    expect(pageHtml).not.toContain('链接过期啦')
    const st = await (await fetch(`${base}/set/api/state?t=${t}`)).json() as { name: string }
    expect(st.name).toBe('大人')
    const ap = await fetch(`${base}/set/api/apply?t=${t}`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ op: 'set_pref', key: 'stickers', value: false }),
    })
    expect((await ap.json() as { ok: boolean }).ok).toBe(true)
    expect(prefs[OWNER]!['stickers']).toBe(false)
    nowMs += SETTINGS_LINK_TTL_MS + 1
    expect((await fetch(`${base}/set/api/state?t=${t}`)).status).toBe(401)
  })
})


describe('随身 CC (phone PWA + device pairing)', () => {
  let stateDir: string
  let panel: SettingsPanel
  let nowMs: number
  const prefs: Record<string, Record<string, unknown>> = {}

  let portraitRenders = 0
  let portraitResult: string | null = null
  beforeEach(() => {
    stateDir = seedStateDir()
    mkdirSync(join(stateDir, 'stickers'), { recursive: true })
    wf(join(stateDir, 'stickers', 'bear.png'), 'png-bytes')
    wf(join(stateDir, 'memory', OWNER, 'portrait.svg'), '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 320"><circle cx="1" cy="1" r="1" fill="none" stroke="#5a3f2d"/></svg>')
    nowMs = 1_000_000
    prefs[OWNER] = {}
    portraitRenders = 0
    portraitResult = 'UE5HIQ=='
    panel = makeSettingsPanel({
      stateDir,
      ownerChatId: () => OWNER,
      chatPrefs: { get: (c) => prefs[c] ?? {}, set: (c, patch) => { prefs[c] = { ...(prefs[c] ?? {}), ...patch }; return prefs[c]! } },
      getUserName: () => '大人',
      setUserName: async () => {},
      // 测试里不起 qlmanage:假的渲染,数调用次数
      portraitRender: async () => { portraitRenders++; return portraitResult },
      todos: {
        facts: {
          findFacts: (_k, _p, _q, status) => ({ results: status === 'active'
            ? [{ id: 7, contact: 'wx_f', predicate: '还书', value: '答应还《三体》', time_ref: null, updated_at: 100 }] : [] }),
          setFactStatus: () => ({ ok: true }),
        },
        names: () => [{ username: 'wx_f', display: '小飞' }],
      },
      stickers: { list: () => [{ file: 'bear.png', tags: ['开心'] }], dir: join(stateDir, 'stickers') },
      // P3d-3 起表情原图归表情那个功能,经 featureRoutes 交进来(同 wire-settings-panel.ts);面板自己的 stickers 只给首屏 state
      featureRoutes: [stickerPhoneRoutes({ list: () => [{ file: 'bear.png' }], dir: join(stateDir, 'stickers') })],
      log: () => {},
      now: () => nowMs,
    })
  })
  afterEach(async () => { await panel.stop(); rmSync(stateDir, { recursive: true, force: true }) })

  it('pairing: short token mints a durable device token that survives short-token expiry', async () => {
    const { port } = await panel.start(0)
    const base = `http://127.0.0.1:${port}`
    const t = panel.issueToken()
    const r = await (await fetch(`${base}/set/api/pair?t=${t}`, { method: 'POST' })).json() as { ok: boolean; device_token: string }
    expect(r.ok).toBe(true)
    expect(r.device_token.length).toBeGreaterThanOrEqual(32)
    nowMs += SETTINGS_LINK_TTL_MS + 1
    expect((await fetch(`${base}/m/api/state?d=${r.device_token}`)).status).toBe(200)   // device token still valid
    expect((await fetch(`${base}/m/api/state?t=${t}`)).status).toBe(401)                // short token dead
  })

  describe('推送路由', () => {
    const TOK = 'ab'.repeat(32)
    function mkPanel(push?: unknown) {
      return makeSettingsPanel({
        stateDir, ownerChatId: () => OWNER,
        chatPrefs: { get: () => ({}), set: (_c, p) => p },
        getUserName: () => '大人', setUserName: async () => {}, log: () => {}, now: () => nowMs,
        remote: { isEnabled: () => false, setEnabled: () => {}, requestRestart: () => {} },
        push: push as never,
      })
    }
    async function up(p: SettingsPanel) {
      const { port } = await p.start(0)
      const base = `http://127.0.0.1:${port}`
      const link = p.issueToken()
      const r = await (await fetch(`${base}/set/api/pair?t=${link}`, { method: 'POST' })).json() as { device_token: string }
      const id = (p.state() as { remote: { devices: Array<{ id: string }> } }).remote.devices[0]!.id
      const call = (path: string, tok: string, body: unknown) =>
        fetch(`${base}${path}?t=${tok}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
      // 链接令牌一次性(plan 7a):配对后给一枚新码,「链接令牌不许登记」那条要的是一枚还活着的链接令牌。
      return { link: p.issueToken(), token: r.device_token, id, call }
    }
    const mkPush = (over: Record<string, unknown> = {}) => ({ register: vi.fn(() => true), test: vi.fn(), unregister: vi.fn(), forgetAll: vi.fn(), ...over })

    it('设备令牌登记 APNs token ⇒ 交给 push.register(按设备 id)', async () => {
      const push = mkPush()
      const p = mkPanel(push)
      const { token, id, call } = await up(p)
      const r = await call('/m/api/push/register', token, { platform: 'apns', token: TOK })
      expect(r.status).toBe(200)
      expect(await r.json()).toEqual({ ok: true })
      expect(push.register).toHaveBeenCalledWith(id, 'apns', TOK)
      await p.stop()
    })
    it('链接令牌不许登记 ⇒ 403(先挡在路由表那道门,审计 10-20)', async () => {
      const push = mkPush()
      const p = mkPanel(push)
      const { link, call } = await up(p)
      const r = await call('/m/api/push/register', link, { platform: 'apns', token: TOK })
      expect(r.status).toBe(403)
      expect(await r.json()).toEqual({ error: 'route_not_allowed' })
      await p.stop()
    })
    it('平台 / token 不合法 ⇒ 400 invalid;没接线 ⇒ 503', async () => {
      const p = mkPanel(mkPush())
      const { token, call } = await up(p)
      expect((await call('/m/api/push/register', token, { platform: 'sms', token: 'x' })).status).toBe(400)
      expect((await call('/m/api/push/register', token, { platform: 'apns', token: 'zz' })).status).toBe(400)
      await p.stop()
      const bare = mkPanel(undefined)
      const b = await up(bare)
      expect((await b.call('/m/api/push/register', b.token, { platform: 'apns', token: TOK })).status).toBe(503)
      await bare.stop()
    })
    it('测试通知 ⇒ 回中继结果', async () => {
      const push = mkPush({ test: vi.fn(async () => ({ ok: false, code: 'BadDeviceToken' })) })
      const p = mkPanel(push)
      const { token, id, call } = await up(p)
      const r = await call('/m/api/push/test', token, {})
      expect(await r.json()).toEqual({ ok: true, result: { ok: false, code: 'BadDeviceToken' } })
      expect(push.test).toHaveBeenCalledWith(id)
      await p.stop()
    })
    it('撤销 / 全忘设备 ⇒ 同时退推送登记', async () => {
      const push = mkPush()
      const p = mkPanel(push)
      const { id } = await up(p)
      await p.apply({ op: 'revoke_device', id })
      expect(push.unregister).toHaveBeenCalledWith(id)
      await p.apply({ op: 'forget_devices' })
      expect(push.forgetAll).toHaveBeenCalled()
      await p.stop()
    })
  })

  it('/m without token serves the localStorage bootstrap (200), API stays 401', async () => {
    const { port } = await panel.start(0)
    const base = `http://127.0.0.1:${port}`
    const page = await fetch(`${base}/m`)
    expect(page.status).toBe(200)
    expect(await page.text()).toContain('deviceToken')
    expect((await fetch(`${base}/m/api/state`)).status).toBe(401)
  })

  it('phone state: todos with display names, portrait svg, sticker tags', async () => {
    const { port } = await panel.start(0)
    const base = `http://127.0.0.1:${port}`
    // 理念 2(10-21):链接页面不调 /m/api/state ⇒ 只给设备(App 在用)
    expect((await fetch(`${base}/m/api/state?t=${panel.issueToken()}`)).status).toBe(403)
    const t = await deviceOf(panel, base)
    const s2 = await (await fetch(`${base}/m/api/state?d=${t}`)).json() as { todos: { active: Array<{ display: string }> }; portrait: string | null; stickers: Array<{ tags: string[] }> }
    expect(s2.todos.active[0]!.display).toBe('小飞')
    expect(s2.portrait).toContain('<svg')
    expect(s2.stickers[0]!.tags).toEqual(['开心'])
  })

  it('phone state: portraitPng(给原生 App)按 SVG 缓存,第二次不再画;画不出 ⇒ 字段不出现', async () => {
    const { port } = await panel.start(0)
    const base = `http://127.0.0.1:${port}`
    const t = await deviceOf(panel, base)
    const read = async () => (await (await fetch(`${base}/m/api/state?d=${t}`)).json()) as Record<string, unknown>
    expect((await read()).portraitPng).toBe('UE5HIQ==')
    expect((await read()).portraitPng).toBe('UE5HIQ==')
    expect(portraitRenders).toBe(1)
    // 换一张画、这次画不出:字段不出现,portrait 照给
    wf(join(stateDir, 'memory', OWNER, 'portrait.svg'), '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 320"><circle cx="2" cy="2" r="1" fill="none" stroke="#5a3f2d"/></svg>')
    portraitResult = null
    const s = await read()
    expect('portraitPng' in s).toBe(false)
    expect(s.portrait).toContain('<svg')
  })

  it('sticker ?b64=1 returns JSON data-URI payload (tunnel/shell mode images)', async () => {
    const { port } = await panel.start(0)
    const base = `http://127.0.0.1:${port}`
    // 理念 2(10-21):贴纸只给设备(链接页面不调)
    expect((await fetch(`${base}/m/api/sticker/bear.png?b64=1&t=${panel.issueToken()}`)).status).toBe(403)
    const t = await deviceOf(panel, base)
    const r = await (await fetch(`${base}/m/api/sticker/bear.png?b64=1&d=${t}`)).json() as { ok: boolean; mime: string; data: string }
    expect(r.ok).toBe(true)
    expect(r.mime).toBe('image/png')
    expect(Buffer.from(r.data, 'base64').toString()).toBe('png-bytes')
  })

  it('sticker image serving guards path traversal', async () => {
    const { port } = await panel.start(0)
    const base = `http://127.0.0.1:${port}`
    const t = await deviceOf(panel, base)
    expect((await fetch(`${base}/m/api/sticker/bear.png?d=${t}`)).status).toBe(200)
    expect((await fetch(`${base}/m/api/sticker/..%2F..%2Fagent-config.json?d=${t}`)).status).toBe(404)
  })

  it('serves the CC brand PNG without a token and declares its actual PWA dimensions', async () => {
    const { port } = await panel.start(0)
    const base = `http://127.0.0.1:${port}`
    const icon = await fetch(`${base}/m/icon.png`)
    expect(icon.status).toBe(200)
    expect(icon.headers.get('content-type')).toBe('image/png')
    const bytes = Buffer.from(await icon.arrayBuffer())
    expect(bytes.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    expect(bytes.equals(readFileSync(new URL('../../../apps/desktop/src/wechat-cc-logo.png', import.meta.url)))).toBe(true)
    const manifest = await (await fetch(`${base}/m/manifest.json`)).json() as { icons: Array<{ src: string; sizes: string; type: string }> }
    expect(manifest.icons).toEqual([{
      src: '/m/icon.png', sizes: `${bytes.readUInt32BE(16)}x${bytes.readUInt32BE(20)}`, type: 'image/png',
    }])
  })

  it('/m 首屏是「此刻」;一个主页(U5)后只剩这一页,列表在它上面,回忆和口袋三块去了 App', async () => {
    const { port } = await panel.start(0)
    const t = panel.issueToken()
    const html = await (await fetch(`http://127.0.0.1:${port}/m?t=${t}`)).text()
    expect(html).toContain('id="p-today"')
    expect(html).toContain('id="m-list"')
    expect(html).not.toContain('id="p-matters"')
    expect(html).toContain('/v1/home')
    expect(html).toContain('cc.home.v2:')
    for (const id of ['id="p-pocket"', 'id="p-memory"', 'id="todos"', 'id="portrait"', 'id="stickers"']) expect(html).not.toContain(id)
  })
})

describe('随身 CC 首屏:伙伴的一天', () => {
  const OWNER2 = 'owner2@im.wechat'
  const NOW = Date.parse('2026-09-06T08:00:00.000Z')
  let dir: string
  let seenUntil: string | null
  let presenceImpl: () => Promise<import('../../domain/companion-presence').Presence | null>
  let planThrows: boolean
  const rows = () => [
    { id: 'j1', ts: '2026-09-06T02:43:36.412Z', chat_id: OWNER2, title: '好玩的东西', url: 'https://x', note: '', status: 'new', kind: 'hunt', image_svg: null },
  ] as import('../../adapters/store/journal-store').CatchRow[]
  const plans = () => [
    { at: '2026-09-06T03:03:55.347Z', chatId: OWNER2, candidates: ['visit'], decision: 'none', why: '没朋友,在家歇着。', source: 'model' },
  ] as import('../../domain/companion-plan').PlanLogEntry[]
  const mk = (over: Partial<Parameters<typeof makeSettingsPanel>[0]> = {}) => makeSettingsPanel({
    stateDir: dir,
    ownerChatId: () => OWNER2,
    chatPrefs: { get: () => ({}), set: () => ({}) },
    getUserName: () => '大人',
    setUserName: async () => {},
    feed: {
      journal: { list: () => rows() },
      planLogDays: () => { if (planThrows) throw new Error('boom'); return plans() },
      turnsRecent: () => [{ chatId: OWNER2, endedAt: Date.parse('2026-09-05T01:00:00.000Z'), outcome: 'completed', mode: 'solo', startedAt: Date.parse('2026-09-05T01:00:00.000Z') }],
      timezone: () => 'Asia/Shanghai',
    },
    presence: () => presenceImpl(),
    seen: { read: () => seenUntil, write: (iso) => { seenUntil = iso } },
    log: () => {},
    now: () => NOW,
    ...over,
  })
  // derivePresence 从不给 kind:'idle' 配非空 label(桌宠靠 kind 本身表达闲着)——
  // 之前这里造的 { kind:'idle', label:'在家' } 是 derivePresence 永远不会产出的
  // 组合,掩盖了手机页把空 label 拼成裸「现在:」的 C1 bug。
  const okPresence = async () => ({ presence: 'ok' as const, activity: { kind: 'idle' as const, label: '', since: null }, news: { unread: 0, latest_kind: null, latest_title: null } })

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sp-feed-'))
    seenUntil = null
    presenceImpl = okPresence
    planThrows = false
  })
  afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

  async function withPanel(p: ReturnType<typeof makeSettingsPanel>, fn: (base: string, t: string) => Promise<void>) {
    const server=serve({hostname:'127.0.0.1',port:0,fetch:req=>p.handleRequest(req)});await server.ready
    try { await fn(`http://127.0.0.1:${server.port}`, p.issueToken()) } finally { server.stop(true);await p.stop() }
  }

  it('home:三源合并、presence、unread、synced_at、today', async () => {
    await withPanel(mk(), async (base, link) => {
      const t=await deviceOf({issueToken:()=>link},base)
      const r = await (await fetch(`${base}/m/api/home?t=${t}`)).json() as Record<string, unknown>
      expect(r.ok).toBe(true)
      expect(r.synced_at).toBe('2026-09-06T08:00:00.000Z')
      expect(r.today).toBe('2026-09-06')
      expect(r.presence).toMatchObject({ presence: 'ok' })
      expect(r.unread).toBe(3)
      expect(r.seen_until).toBeNull()
      expect((r.events as Array<{ id: string }>).map(e => e.id)).toEqual([`thought:${OWNER2}:2026-09-06T03:03:55.347Z`, 'journal:j1', 'chat_day:2026-09-05'])
      expect(r.sources_degraded).toEqual([])
      expect(r.next_cursor).toBeNull()
    })
  })
  it('home:presence 抛 → null + presence_error;单源抛 → degraded 仍 200', async () => {
    presenceImpl = async () => { throw new Error('nope') }
    planThrows = true
    await withPanel(mk(), async (base, link) => {
      const t=await deviceOf({issueToken:()=>link},base)
      const res = await fetch(`${base}/m/api/home?t=${t}`)
      expect(res.status).toBe(200)
      const r = await res.json() as Record<string, unknown>
      expect(r.presence).toBeNull()
      expect(r.presence_error).toBe('unavailable')
      expect(r.sources_degraded).toEqual(['thought'])
      expect((r.events as unknown[]).length).toBe(2)
    })
  })
  it('home returns an authenticated decision shortcut, not an approval payload', async()=>{
    const task={id:'deadbeef',kind:'task',title:'首页调整',status:'open',updatedAt:NOW}
    await withPanel(mk({matters:{list:()=>[task],detail:()=>({matter:task,task:{id:task.id,status:'running'},runId:'r1',permissions:[{id:'request1',taskId:task.id,description:'private command'}]}),say:async()=>({}),seenOnPhone:()=>{}}}),async(base,t)=>{
      expect((await fetch(`${base}/m/api/home`)).status).toBe(401)
      const response=await (await fetch(`${base}/m/api/home?t=${t}`)).json() as {work:unknown}
      expect(response.work).toEqual({focus:{id:'deadbeef',title:'首页调整',kind:'decision'},partial:false})
      expect(JSON.stringify(response.work)).not.toContain('private command')
    })
  })
  it('home:feed dep 缺 → 三项 degraded、空 events,仍 200', async () => {
    await withPanel(mk({ feed: undefined }), async (base, t) => {
      const r = await (await fetch(`${base}/m/api/home?t=${t}`)).json() as Record<string, unknown>
      expect(r.ok).toBe(true)
      expect(r.sources_degraded).toEqual(['journal', 'thought', 'chat_day'])
      expect(r.events).toEqual([])
    })
  })
  it('home:turnsRecent 没接线时抛 → chat_day 读成 degraded,不是「接了但没聊天」(M4)', async () => {
    // 镜像 wiring/pipeline-deps.ts 里 feed.turnsRecent 在 opts.turns 缺失时的
    // 真实实现(抛,而不是回退成 [])—— rule 4 要求的「一个源该说读不到,不能
    // 悄悄说成健康的空」,这里锁的就是 collectSources 接住这个抛之后的行为。
    const feedTurnsThrows = {
      journal: { list: () => rows() },
      planLogDays: () => plans(),
      turnsRecent: () => { throw new Error('turns 未接线') },
      timezone: () => 'Asia/Shanghai',
    }
    await withPanel(mk({ feed: feedTurnsThrows }), async (base, link) => {
      const t=await deviceOf({issueToken:()=>link},base)
      const r = await (await fetch(`${base}/m/api/home?t=${t}`)).json() as Record<string, unknown>
      expect(r.ok).toBe(true)
      expect(r.sources_degraded).toEqual(['chat_day'])
      expect((r.events as unknown[]).length).toBe(2)
    })
  })
  it('T5 link: home retains presence/work without personal feed or news, while paired devices keep them',async()=>{
    presenceImpl=async()=>({...await okPresence(),news:{unread:9,latest_kind:'thought',latest_title:'PRIVATE-NEWS'}})
    await withPanel(mk(),async(base,link)=>{
      const limited=await (await fetch(`${base}/v1/home?t=${link}`)).json() as any
      expect(limited.events).toEqual([]);expect(limited.unread).toBe(0);expect(limited.presence.presence).toBe('ok');expect(JSON.stringify(limited)).not.toContain('PRIVATE-NEWS')
      const token=await deviceOf({issueToken:()=>link},base),paired=await (await fetch(`${base}/v1/home?d=${token}`)).json() as any
      expect(paired.events).toHaveLength(3);expect(paired.presence.news.latest_title).toBe('PRIVATE-NEWS')
    })
  })
  it('T5 device: revoking a device during a private GET withholds the delayed response',async()=>{
    let release!: (presence:import('../../domain/companion-presence').Presence)=>void
    presenceImpl=()=>new Promise(r=>{release=r})
    await withPanel(mk(),async(base,link)=>{
      const token=await deviceOf({issueToken:()=>link},base),reading=fetch(`${base}/v1/home?d=${token}`)
      await vi.waitFor(()=>expect(release).toBeTypeOf('function'))
      const revoked=await fetch(`${base}/set/api/apply?d=${token}&_via=tunnel`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({op:'unpair_self'})});expect(revoked.status).toBe(200)
      release({...await okPresence(),news:{unread:1,latest_kind:'thought',latest_title:'PRIVATE-DELAYED'}})
      const result=await reading;expect(result.status).toBe(401);expect(await result.text()).not.toContain('PRIVATE-DELAYED')
    })
  })
  it('seen:写入、夹到 now、单调不后退、非法 400、没接 503', async () => {
    await withPanel(mk(), async (base, link) => {
      // 理念 2(10-21):链接页面不调 seen ⇒ 只给设备
      expect((await fetch(`${base}/m/api/seen?t=${link}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ until: '2026-09-06T07:00:00.000Z' }) })).status).toBe(403)
      const t = await deviceOf({ issueToken: () => link }, base)
      const post = (until: unknown) => fetch(`${base}/m/api/seen?t=${t}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ until }) })
      expect(await (await post('2026-09-06T07:00:00.000Z')).json()).toEqual({ ok: true, seen_until: '2026-09-06T07:00:00.000Z' })
      expect(await (await post('2099-01-01T00:00:00.000Z')).json()).toEqual({ ok: true, seen_until: '2026-09-06T08:00:00.000Z' })
      expect(await (await post('2026-09-06T06:00:00.000Z')).json()).toEqual({ ok: true, seen_until: '2026-09-06T08:00:00.000Z' })
      const bad = await post('yesterday')
      expect(bad.status).toBe(400)
      expect(await bad.json()).toEqual({ ok: false, error: 'invalid_until' })
      const home = await (await fetch(`${base}/m/api/home?t=${t}`)).json() as { unread: number; seen_until: string }
      expect(home.unread).toBe(0)
      expect(home.seen_until).toBe('2026-09-06T08:00:00.000Z')
    })
    await withPanel(mk({ seen: undefined }), async (base, link) => {
      const t = await deviceOf({ issueToken: () => link }, base)
      const r = await fetch(`${base}/m/api/seen?t=${t}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ until: '2026-09-06T07:00:00.000Z' }) })
      expect(r.status).toBe(503)
    })
  })
  it('两个路由都要令牌', async () => {
    await withPanel(mk(), async (base) => {
      expect((await fetch(`${base}/m/api/home`)).status).toBe(401)
      expect((await fetch(`${base}/m/api/seen`, { method: 'POST' })).status).toBe(401)
    })
  })
})

// ── 模型与后端(2026-09-08):一处看全、一处改全 ────────────────────────
describe('settings panel — 模型与后端', () => {
  function build(extra: { registered?: string[]; cached?: unknown; hasKey?: boolean; config?: Record<string, unknown> } = {}) {
    const stateDir = mkdtempSync(join(tmpdir(), 'settings-models-'))
    mkdirSync(join(stateDir, 'memory', OWNER), { recursive: true })
    writeFileSync(join(stateDir, 'agent-config.json'), JSON.stringify({ provider: 'claude', model: 'claude-opus-5', openaiBaseUrl: 'https://llm.example/v1', openaiModel: 'DeepSeek', openaiAliases: { ds: 'DeepSeek' }, agyModel: 'gemini-3.7-flash-high', ...(extra.config ?? {}) }))
    const audit = vi.fn()
    const panel = makeSettingsPanel({
      stateDir,
      ownerChatId: () => OWNER,
      chatPrefs: { get: () => ({}), set: (_c, p) => p },
      getUserName: () => '大人',
      setUserName: async () => {},
      audit,
      llm: {
        registered: () => extra.registered ?? ['claude', 'agy', 'openai'],
        cached: () => (extra.cached ?? { checked_at: 't', default_provider: 'claude', results: [
          { provider: 'claude', ok: true, latency_ms: 120 },
          { provider: 'agy', ok: false, latency_ms: 0, error: 'Not logged in' },
        ] }) as never,
        hasKey: () => extra.hasKey ?? true,
      },
      log: () => {},
    })
    return { panel, stateDir, audit, cleanup: () => rmSync(stateDir, { recursive: true, force: true }) }
  }

  it('state().models: seven providers with registered/status/model, openai block (no key value), aliases, cheap', () => {
    const { panel, cleanup } = build()
    try {
      const m = (panel.state() as { models: any }).models
      expect(m.default_provider).toBe('claude')
      const byId = Object.fromEntries(m.providers.map((p: any) => [p.id, p]))
      expect(Object.keys(byId)).toEqual(['claude', 'codex', 'cursor', 'openai', 'gemini', 'agy', 'grok'])   // lib/provider-ids order
      expect(byId.claude).toMatchObject({ registered: true, status: 'ok', model: 'claude-opus-5', latency_ms: 120 })
      expect(byId.agy).toMatchObject({ registered: true, status: 'broken', error: 'Not logged in', model: 'gemini-3.7-flash-high' })
      expect(byId.openai).toMatchObject({ registered: true, status: 'unknown', model: 'DeepSeek' })   // registered, never probed
      expect(byId.cursor).toMatchObject({ registered: false, status: 'unconfigured' })
      expect(byId.cursor.hint).toContain('cursor-agent')
      expect(m.openai).toEqual({ base_url: 'https://llm.example/v1', model: 'DeepSeek', has_key: true, aliases: { ds: 'DeepSeek' } })
      expect(JSON.stringify(m)).not.toContain('sk-')
      expect(m.cheap).toBe('auto')
    } finally { cleanup() }
  })

  it('mobile setup hints send the owner to desktop without exposing install/login commands', () => {
    const { panel, cleanup } = build({ registered: ['grok'] })
    try {
      const providers = (panel.state() as { models: any }).models.providers
      const grok = providers.find((p: any) => p.id === 'grok')
      expect(grok.error).toContain('到电脑上点一下接入')
      expect(grok.error).not.toMatch(/HOME=|grok login/)
      const cursor = providers.find((p: any) => p.id === 'cursor')
      expect(cursor.hint).toContain('到电脑上点一下接入')
      expect(cursor.hint).not.toMatch(/curl| login/)
    } finally { cleanup() }
  })

  it('registered Grok exposes its dedicated login without pretending to have a shared trusted token', () => {
    const { panel, cleanup } = build({ registered: ['claude', 'grok'] })
    try {
      const m = (panel.state() as { models: any }).models
      expect(m.providers.find((p: any) => p.id === 'grok')).toMatchObject({ status: 'broken', error: expect.stringContaining('Grok 还没在 CC 里登录') })
      expect(m.shared_token).not.toContain('grok')
      expect(m.guest_blocked).toContain('grok')
      expect(m.default_provider).toBe('claude')
    } finally { cleanup() }
  })

  it('state().models degrades without the llm dep: everything unconfigured/unknown, has_key false', () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'settings-models-'))
    mkdirSync(join(stateDir, 'memory', OWNER), { recursive: true })
    writeFileSync(join(stateDir, 'agent-config.json'), JSON.stringify({ provider: 'claude' }))
    try {
      const panel = makeSettingsPanel({ stateDir, ownerChatId: () => OWNER, chatPrefs: { get: () => ({}), set: (_c, p) => p }, getUserName: () => null, setUserName: async () => {}, log: () => {} })
      const m = (panel.state() as { models: any }).models
      expect(m.providers.every((p: any) => p.status === 'unconfigured')).toBe(true)
      expect(m.openai.has_key).toBe(false)
    } finally { rmSync(stateDir, { recursive: true, force: true }) }
  })

  it('apply set_llm_key: lands in daemon.env, key never reaches the audit line', async () => {
    const { panel, stateDir, audit, cleanup } = build()
    try {
      const r = await panel.apply({ op: 'set_llm_key', provider: 'openai', key: 'sk-secret-123', base_url: 'https://llm.example/v1', model: 'DeepSeek' })
      expect(r).toEqual({ ok: true })
      expect(readFileSync(join(stateDir, 'daemon.env'), 'utf8')).toContain('WECHAT_OPENAI_API_KEY=sk-secret-123')
      expect(audit).toHaveBeenCalled()
      expect(JSON.stringify(audit.mock.calls)).not.toContain('sk-secret')
      expect((await panel.apply({ op: 'set_llm_key', provider: 'claude', key: 'x' })).ok).toBe(false)
    } finally { cleanup() }
  })

  it('apply set_alias / del_alias round-trip through agent-config; subcommand names and bad model ids are refused', async () => {
    const { panel, stateDir, cleanup } = build()
    try {
      expect((await panel.apply({ op: 'set_alias', alias: 'kimi', model: 'kimi-k2.7-code' })).ok).toBe(true)
      expect(JSON.parse(readFileSync(join(stateDir, 'agent-config.json'), 'utf8')).openaiAliases).toEqual({ ds: 'DeepSeek', kimi: 'kimi-k2.7-code' })
      expect((await panel.apply({ op: 'set_alias', alias: 'list', model: 'DeepSeek' })).ok).toBe(false)
      expect((await panel.apply({ op: 'set_alias', alias: 'x', model: 'has space' })).ok).toBe(false)
      expect((await panel.apply({ op: 'del_alias', alias: 'ds' })).ok).toBe(true)
      expect((await panel.apply({ op: 'del_alias', alias: 'ds' })).ok).toBe(false)
      expect(JSON.parse(readFileSync(join(stateDir, 'agent-config.json'), 'utf8')).openaiAliases).toEqual({ kimi: 'kimi-k2.7-code' })
      expect((await panel.apply({ op: 'del_alias', alias: 'kimi' })).ok).toBe(true)
      expect(JSON.parse(readFileSync(join(stateDir, 'agent-config.json'), 'utf8'))).not.toHaveProperty('openaiAliases')
    } finally { cleanup() }
  })

  it('state().models exposes trusted_providers (null = all) and which providers share one key', () => {
    const { panel, cleanup } = build({ config: { trusted_providers: ['claude', 'openai'] } })
    try {
      const m = (panel.state() as { models: any }).models
      expect(m.trusted_providers).toEqual(['claude', 'openai'])
      // cursor moved to ACP (2026-09-18, acp-cursor-chat.ts) — its MCP child
      // is injected per session/new with the real tier now, so it's no
      // longer a shared-token provider like agy: no 🔑 badge.
      expect([...m.shared_token].sort()).toEqual(['agy'])
      // …but a guest still can't use it: ACP Cursor edits the workspace without
      // a permission card (guestSafe:false), so it joins the "访客不可用" list.
      // Codex too (2026-10-10): its read-only sandbox can still read any file on the machine.
      expect([...m.guest_blocked].sort()).toEqual(['agy', 'codex', 'cursor', 'grok'])
    } finally { cleanup() }
  })

  it('geminiModel and trusted_providers are panel-writable too (owner: 不能我不用就不做)', async () => {
    const { panel, stateDir, cleanup } = build()
    try {
      expect((await panel.apply({ op: 'set_config', key: 'geminiModel', value: 'gemini-3.7-flash' })).ok).toBe(true)
      expect((await panel.apply({ op: 'set_config', key: 'trusted_providers', value: 'claude,agy' })).ok).toBe(true)
      const cfg = JSON.parse(readFileSync(join(stateDir, 'agent-config.json'), 'utf8'))
      expect(cfg.geminiModel).toBe('gemini-3.7-flash')
      expect(cfg.trusted_providers).toEqual(['claude', 'agy'])
    } finally { cleanup() }
  })

  it('the new config keys are panel-writable (openaiModel/openaiBaseUrl/agyModel/cursorModel/cheap_eval_provider)', async () => {
    const { panel, stateDir, cleanup } = build()
    try {
      for (const [k, v] of [['openaiModel', 'Qwen3.8'], ['openaiBaseUrl', 'http://10.84.91.33:8088/v1'], ['agyModel', 'gemini-3.7-pro'], ['cursorModel', 'auto'], ['cheap_eval_provider', 'agy']] as const) {
        expect((await panel.apply({ op: 'set_config', key: k, value: v })).ok).toBe(true)
      }
      const cfg = JSON.parse(readFileSync(join(stateDir, 'agent-config.json'), 'utf8'))
      expect(cfg).toMatchObject({ openaiModel: 'Qwen3.8', openaiBaseUrl: 'http://10.84.91.33:8088/v1', agyModel: 'gemini-3.7-pro', cursorModel: 'auto', cheapEvalProvider: 'agy' })
      expect((await panel.apply({ op: 'set_config', key: 'cheap_eval_provider', value: 'auto' })).ok).toBe(true)
      expect(JSON.parse(readFileSync(join(stateDir, 'agent-config.json'), 'utf8'))).not.toHaveProperty('cheapEvalProvider')
    } finally { cleanup() }
  })
})

describe('settings panel — 默认大脑', () => {
  it('set_config provider writes agent-config and asks the daemon to restart; unchanged value does not restart', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'settings-provider-'))
    mkdirSync(join(stateDir, 'memory', OWNER), { recursive: true })
    writeFileSync(join(stateDir, 'agent-config.json'), JSON.stringify({ provider: 'claude' }))
    const requestRestart = vi.fn()
    try {
      const panel = makeSettingsPanel({ stateDir, ownerChatId: () => OWNER, chatPrefs: { get: () => ({}), set: (_c, p) => p }, getUserName: () => null, setUserName: async () => {}, requestRestart, log: () => {} })
      expect(await panel.apply({ op: 'set_config', key: 'provider', value: 'agy' })).toEqual({ ok: true, restart: 'requested' })
      expect(requestRestart).toHaveBeenCalledWith('provider-change')
      expect(JSON.parse(readFileSync(join(stateDir, 'agent-config.json'), 'utf8')).provider).toBe('agy')
      expect(await panel.apply({ op: 'set_config', key: 'provider', value: 'agy' })).toEqual({ ok: true })
      expect(requestRestart).toHaveBeenCalledTimes(1)
      const noRestart = makeSettingsPanel({ stateDir, ownerChatId: () => OWNER, chatPrefs: { get: () => ({}), set: (_c, p) => p }, getUserName: () => null, setUserName: async () => {}, log: () => {} })
      expect(await noRestart.apply({ op: 'set_config', key: 'provider', value: 'claude' })).toEqual({ ok: true, restart: 'required' })
    } finally { rmSync(stateDir, { recursive: true, force: true }) }
  })
})

describe('「一件事」手机路由(2026-09-16)', () => {
  let stateDir: string, panel: SettingsPanel
  const MATTER = { id: 'deadbeef', kind: 'task', title: '整理周报', projectPath: '/work/report', status: 'replied', ownerChatId: OWNER, createdAt: 1, updatedAt: 2 }
  const matters = { list: vi.fn(() => [MATTER]), detail: vi.fn(() => ({ matter: MATTER, bindings: [], sessions: [], task: null, events: [{ kind: 'text', text: '做好了', createdAt: 3 }] })), say: vi.fn(async () => ({ kind: 'task', task: { id: 'deadbeef' } })), seenOnPhone: vi.fn() }
  const make = (withMatters: boolean) => makeSettingsPanel({
    stateDir, ownerChatId: () => OWNER, ...(withMatters ? { matters } : {}),
    chatPrefs: { get: () => ({}), set: (_c: string, patch: Record<string, unknown>) => patch }, getUserName: () => '大人', setUserName: async () => {}, log: () => {},
  } as never)
  beforeEach(() => { stateDir = seedStateDir(); vi.clearAllMocks() })
  afterEach(async () => { await panel.stop(); rmSync(stateDir, { recursive: true, force: true }) })

  it('lists, details and says — same data as the desktop, and every look marks the phone surface', async () => {
    panel = make(true)
    const { port } = await panel.start(0), base = `http://127.0.0.1:${port}`, d = await deviceOf(panel, base), t = panel.issueToken()
    const list = await (await fetch(`${base}/m/api/matters?status=open,replied&t=${d}`)).json() as { ok: boolean; matters: unknown[] }
    expect(list).toEqual({ ok: true, matters: [MATTER] })
    expect(matters.list).toHaveBeenCalledWith({ legacy: ['open', 'replied'], limit: 200 })
    expect(matters.seenOnPhone).toHaveBeenCalledWith('deadbeef')
    const detail = await (await fetch(`${base}/m/api/matter?id=deadbeef&t=${d}`)).json() as { ok: boolean; matter: { id: string }; events: unknown[] }
    expect(detail.ok).toBe(true); expect(detail.matter.id).toBe('deadbeef'); expect(detail.events).toHaveLength(1)
    // 链接令牌不能送话给执行者(审计 10-20)
    expect((await fetch(`${base}/m/api/matter/say?t=${t}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: 'deadbeef', text: '再改一版' }) })).status).toBe(403)
    const said = await (await fetch(`${base}/m/api/matter/say?t=${d}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: 'deadbeef', text: '再改一版' }) })).json() as { ok: boolean }
    expect(said.ok).toBe(true); expect(matters.say).toHaveBeenCalledWith('deadbeef', '再改一版')
    expect((await fetch(`${base}/m/api/matters?status=weird&t=${t}`)).status).toBe(400)
    expect((await fetch(`${base}/m/api/matter?id=nope&t=${t}`)).status).toBe(400)
    expect((await fetch(`${base}/m/api/matter/say?t=${d}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: 'deadbeef', text: ' ' }) })).status).toBe(400)
    expect((await fetch(`${base}/m/api/matters`)).status).toBe(401)
  })
  it('终端会话的那件事不进默认列表(App 主页另有终端行,两份就重了);点名 kind=terminal 才给', async () => {
    const term = { ...MATTER, id: 'cccc0001', kind: 'terminal', status: 'open' }, act = { ...MATTER, id: 'dddd0001', kind: 'act', status: 'open' }
    matters.list.mockReturnValue([MATTER, term, act] as never)
    panel = make(true)
    const { port } = await panel.start(0), base = `http://127.0.0.1:${port}`, t = await deviceOf(panel, base)
    const ids = async (q: string) => ((await (await fetch(`${base}/m/api/matters?${q}t=${t}`)).json()) as { matters: Array<{ id: string }> }).matters.map(m => m.id)
    expect(await ids('')).toEqual(['deadbeef'])
    expect(await ids('status=open,replied&')).toEqual(['deadbeef'])
    expect(await ids('kind=terminal&')).toEqual(['deadbeef', 'cccc0001', 'dddd0001'])
    matters.list.mockReset(); matters.list.mockImplementation(() => [MATTER])
  })
  it('点名 kind=act ⇒ 行带上发起方与最近那一轮(M5c「CC 最近在忙」);不点名 / 点别的种类不去读轮;没接 withActs ⇒ 原样(老接线)', async () => {
    const act = { ...MATTER, id: 'dddd0001', kind: 'act', status: 'open' }
    const latest = { id: 't1', status: 'completed', startedAt: 1, endedAt: 2, steps: [] }
    const withActs = vi.fn((rows: Array<Record<string, unknown>>) => rows.map(m => m.kind === 'act' ? { ...m, act: { who: 'letters', latest } } : m))
    matters.list.mockImplementation(() => [act] as never)
    panel = makeSettingsPanel({
      stateDir, ownerChatId: () => OWNER, matters: { ...matters, withActs },
      chatPrefs: { get: () => ({}), set: (_c: string, patch: Record<string, unknown>) => patch }, getUserName: () => '大人', setUserName: async () => {}, log: () => {},
    } as never)
    const { port } = await panel.start(0), base = `http://127.0.0.1:${port}`, t = await deviceOf(panel, base)
    const get = async (q: string) => ((await (await fetch(`${base}/m/api/matters?${q}t=${t}`)).json()) as { matters: Array<{ id: string; act?: unknown }> }).matters
    expect(await get('kind=act&')).toEqual([{ ...act, act: { who: 'letters', latest } }])
    expect(matters.list).toHaveBeenLastCalledWith({ kind: 'act', legacy: ['open', 'replied', 'done'], limit: 200 })
    expect(withActs).toHaveBeenCalledTimes(1)
    await get('kind=task&'); await get('')
    expect(withActs).toHaveBeenCalledTimes(1)
    await panel.stop()
    panel = make(true)
    const p2 = await panel.start(0), d2 = await deviceOf(panel, `http://127.0.0.1:${p2.port}`)
    const plain = ((await (await fetch(`http://127.0.0.1:${p2.port}/m/api/matters?kind=act&t=${d2}`)).json()) as { matters: unknown[] }).matters
    expect(plain).toEqual([act])
    matters.list.mockReset(); matters.list.mockImplementation(() => [MATTER])
  })
  it('一件事带上任务真正的状态(一个主页 U5):status / phase / 等你几项 —— matter 的 open/done 说不清停下了、没做成、等你', async () => {
    const waiting = { ...MATTER, id: 'aaaa0001', status: 'open' }, stopped = { ...MATTER, id: 'aaaa0002', status: 'open' }, chat = { ...MATTER, id: 'aaaa0003', kind: 'chat' }
    matters.list.mockReturnValueOnce([waiting, stopped, chat] as never)
    const original = matters.detail.getMockImplementation()!
    matters.detail.mockImplementation(((id: string) => id === 'aaaa0001'
      ? { matter: waiting, task: { id, status: 'running', phase: 'working' }, runId: 'r1', permissions: [{ taskId: id }], questions: [{ taskId: id }, { taskId: 'other' }] }
      : id === 'aaaa0002' ? { matter: stopped, task: { id, status: 'interrupted', phase: 'interrupted' }, permissions: [], questions: [] }
      : { matter: chat, task: null }) as never)
    panel = make(true)
    const { port } = await panel.start(0), base = `http://127.0.0.1:${port}`, t = await deviceOf(panel, base)
    const r = await (await fetch(`${base}/m/api/matters?t=${t}`)).json() as { matters: Array<{ id: string; taskState?: unknown }> }
    expect(r.matters.map(m => [m.id, m.taskState])).toEqual([
      ['aaaa0001', { status: 'running', phase: 'working', pending: 2 }],
      ['aaaa0002', { status: 'interrupted', phase: 'interrupted', pending: 0 }],
      ['aaaa0003', undefined],
    ])
    expect(matters.detail).not.toHaveBeenCalledWith('aaaa0003')
    matters.detail.mockImplementation(original)
  })
  it('不带 status ⇒ 默认只要 open / replied / done(归档的自检噪声不占前 50)', async () => {
    panel = make(true)
    const { port } = await panel.start(0), base = `http://127.0.0.1:${port}`, t = panel.issueToken()
    await fetch(`${base}/m/api/matters?t=${t}`)
    expect(matters.list).toHaveBeenLastCalledWith({ legacy: ['open', 'replied', 'done'], limit: 200 })
    await fetch(`${base}/m/api/matters?kind=task&t=${t}`)
    expect(matters.list).toHaveBeenLastCalledWith({ kind: 'task', legacy: ['open', 'replied', 'done'], limit: 200 })
    await fetch(`${base}/m/api/matters?status=archived&t=${t}`)
    expect(matters.list).toHaveBeenLastCalledWith({ legacy: ['archived'], limit: 200 })
  })
  it('聊天 matter 只留主人的;筛完再截 50(别人的聊天不到手机、也不挤掉任务)', async () => {
    const chat = (id: string, owner: string) => ({ ...MATTER, id, kind: 'chat', ownerChatId: owner })
    const guests = Array.from({ length: 60 }, (_, i) => chat(`aa${String(i).padStart(6, '0')}`, 'guest@im.wechat'))
    const tasks = Array.from({ length: 55 }, (_, i) => ({ ...MATTER, id: `bb${String(i).padStart(6, '0')}` }))
    const mine = chat('cccccccc', OWNER)
    matters.list.mockReturnValueOnce([...guests, mine, ...tasks] as never)
    panel = make(true)
    const { port } = await panel.start(0), base = `http://127.0.0.1:${port}`, t = await deviceOf(panel, base)
    const r = await (await fetch(`${base}/m/api/matters?t=${t}`)).json() as { matters: Array<{ id: string; kind: string }> }
    expect(r.matters).toHaveLength(50)
    expect(r.matters.some(m => m.id.startsWith('aa'))).toBe(false)
    expect(r.matters[0]!.id).toBe('cccccccc')
    expect(r.matters.slice(1).every(m => m.kind === 'task')).toBe(true)
  })
  it('别人的聊天 matter:列表里没有,按 id 直接打开也是 404(不读出消息、不登记手机露面)', async () => {
    const guest = { ...MATTER, id: 'aaaaaaaa', kind: 'chat', ownerChatId: 'guest@im.wechat' }
    matters.detail.mockReturnValueOnce({ matter: guest, bindings: [], sessions: [], task: null, events: [{ kind: 'text', text: '客人的私事', createdAt: 3 }] } as never)
    panel = make(true)
    const { port } = await panel.start(0), base = `http://127.0.0.1:${port}`, t = panel.issueToken()
    const r = await fetch(`${base}/m/api/matter?id=aaaaaaaa&t=${t}`)
    expect(r.status).toBe(404)
    expect(JSON.stringify(await r.json())).not.toContain('客人的私事')
    expect(matters.seenOnPhone).not.toHaveBeenCalled()
  })
  it('链接令牌拿不到回复附带的旁白 / 附件名(replyExtras、messageId 只给已配对设备)', async () => {
    const withExtras = () => ({ matter: MATTER, bindings: [], sessions: [], task: null, events: [{ kind: 'text', text: '好了', createdAt: 3, messageId: 'm1', replyExtras: { narration: ['CC 在想的过程'], attachments: [{ kind: 'file', name: '私密.pdf' }] } }] })
    matters.detail.mockReturnValueOnce(withExtras() as never).mockReturnValueOnce(withExtras() as never)
    panel = make(true)
    const { port } = await panel.start(0), base = `http://127.0.0.1:${port}`, d = await deviceOf(panel, base), t = panel.issueToken()
    const viaLink = await (await fetch(`${base}/m/api/matter?id=deadbeef&t=${t}`)).json() as { events: Array<Record<string, unknown>> }
    expect(viaLink.events).toEqual([])
    expect(JSON.stringify(viaLink)).not.toContain('好了')
    expect(JSON.stringify(viaLink)).not.toContain('私密.pdf')
    const viaDevice = await (await fetch(`${base}/m/api/matter?id=deadbeef&t=${d}`)).json() as { events: Array<Record<string, unknown>> }
    expect(viaDevice.events[0]).toMatchObject({ messageId: 'm1', replyExtras: { attachments: [{ kind: 'file', name: '私密.pdf' }] } })
  })
  it('is 503 when the matter registry is not wired, and maps not-found / busy', async () => {
    panel = make(false)
    const { port } = await panel.start(0), base = `http://127.0.0.1:${port}`, t = panel.issueToken()
    expect((await fetch(`${base}/m/api/matters?t=${t}`)).status).toBe(503)
    await panel.stop()
    panel = make(true)
    const again = await panel.start(0), b2 = `http://127.0.0.1:${again.port}`, d2 = await deviceOf(panel, b2), t2 = panel.issueToken()
    matters.detail.mockImplementationOnce(() => { throw new Error('matter_not_found') })
    expect((await fetch(`${b2}/m/api/matter?id=00000000&t=${t2}`)).status).toBe(404)
    matters.say.mockImplementationOnce(async () => { throw new Error('workbench_busy') })
    expect((await fetch(`${b2}/m/api/matter/say?t=${d2}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: 'deadbeef', text: 'x' }) })).status).toBe(409)
  })
})

describe('GET /m/api/matter/insight', () => {
  async function panelWith(insight?: unknown) {
    const panel = makeSettingsPanel({ stateDir: seedStateDir(), ownerChatId: () => OWNER, chatPrefs: { get: () => ({}), set: () => ({}) }, getUserName: () => null, setUserName: async () => {}, log: () => {}, ...(insight ? { insight } : {}) } as never)
    const { port } = await panel.start(0), base = `http://127.0.0.1:${port}`
    // 理念 2(10-21):链接页面不调这条 ⇒ 只给设备
    return { panel, base, t: await deviceOf(panel, base), link: panel.issueToken() }
  }
  it('没接线 ⇒ 503;id 不合法 ⇒ 400;链接令牌 ⇒ 403', async () => {
    const a = await panelWith()
    expect((await fetch(`${a.base}/m/api/matter/insight?id=deadbeef&t=${a.link}`)).status).toBe(403)
    expect((await fetch(`${a.base}/m/api/matter/insight?id=deadbeef&t=${a.t}`)).status).toBe(503)
    await a.panel.stop()
    const b = await panelWith({ forMatter: vi.fn() })
    expect((await fetch(`${b.base}/m/api/matter/insight?id=nope&t=${b.t}`)).status).toBe(400)
    await b.panel.stop()
  })
  it('成功 ⇒ 透传;lang 归一;未找到 ⇒ 404;其它异常 ⇒ 500', async () => {
    const forMatter = vi.fn(async () => ({ explanations: {}, progress: null }))
    const p = await panelWith({ forMatter })
    const r = await fetch(`${p.base}/m/api/matter/insight?id=deadbeef&lang=fr&t=${p.t}`)
    expect(await r.json()).toEqual({ ok: true, explanations: {}, progress: null })
    expect(forMatter).toHaveBeenCalledWith('deadbeef', 'en')
    forMatter.mockRejectedValueOnce(new Error('matter_not_found'))
    expect((await fetch(`${p.base}/m/api/matter/insight?id=deadbeef&t=${p.t}`)).status).toBe(404)
    forMatter.mockRejectedValueOnce(new Error('boom'))
    expect((await fetch(`${p.base}/m/api/matter/insight?id=deadbeef&t=${p.t}`)).status).toBe(500)
    await p.panel.stop()
  })
})

describe('GET /m/api/matter/changes', () => {
  async function panelWith(changes?: unknown) {
    const panel = makeSettingsPanel({ stateDir: seedStateDir(), ownerChatId: () => OWNER, chatPrefs: { get: () => ({}), set: () => ({}) }, getUserName: () => null, setUserName: async () => {}, log: () => {}, ...(changes ? { changes } : {}) } as never)
    const { port } = await panel.start(0), base = `http://127.0.0.1:${port}`
    // 理念 2(10-21):链接页面不调这条 ⇒ 只给设备
    return { panel, base, t: await deviceOf(panel, base), link: panel.issueToken() }
  }
  const T = (createdAt: number) => ({ createdAt, status: 'complete' as const, files: [{ path: 'a.ts', kind: 'modified' as const, diff: '+x' }] })
  it('没接线 ⇒ 503;id 不合法 ⇒ 400;链接令牌 ⇒ 403', async () => {
    const a = await panelWith()
    expect((await fetch(`${a.base}/m/api/matter/changes?id=deadbeef&t=${a.link}`)).status).toBe(403)
    expect((await fetch(`${a.base}/m/api/matter/changes?id=deadbeef&t=${a.t}`)).status).toBe(503)
    await a.panel.stop()
    const b = await panelWith(vi.fn())
    expect((await fetch(`${b.base}/m/api/matter/changes?id=nope&t=${b.t}`)).status).toBe(400)
    await b.panel.stop()
  })
  it('两轮 ⇒ 最近一轮;空 ⇒ turn:null;not_found ⇒ 404;其它 ⇒ 500', async () => {
    const changes = vi.fn(() => [T(1), T(9)])
    const p = await panelWith(changes)
    const r = await (await fetch(`${p.base}/m/api/matter/changes?id=deadbeef&t=${p.t}`)).json() as { ok: boolean; turn: { createdAt: number } }
    expect(r.ok).toBe(true)
    expect(r.turn.createdAt).toBe(9)
    changes.mockReturnValueOnce([])
    expect(await (await fetch(`${p.base}/m/api/matter/changes?id=deadbeef&t=${p.t}`)).json()).toEqual({ ok: true, turn: null })
    changes.mockImplementationOnce(() => { throw new Error('not_found') })
    expect((await fetch(`${p.base}/m/api/matter/changes?id=deadbeef&t=${p.t}`)).status).toBe(404)
    changes.mockImplementationOnce(() => { throw new Error('boom') })
    expect((await fetch(`${p.base}/m/api/matter/changes?id=deadbeef&t=${p.t}`)).status).toBe(500)
    await p.panel.stop()
  })
})

describe('POST /m/api/matter/review-mark|review-return', () => {
  async function panelWith(review?: unknown) {
    const panel = makeSettingsPanel({ stateDir: seedStateDir(), ownerChatId: () => OWNER, chatPrefs: { get: () => ({}), set: () => ({}) }, getUserName: () => null, setUserName: async () => {}, log: () => {}, ...(review ? { review } : {}) } as never)
    const { port } = await panel.start(0)
    const base = `http://127.0.0.1:${port}`
    // 退回只给设备令牌(#456 评审),标记也是(理念 2,10-21):先配对拿设备令牌;link 是 /set 链接令牌
    const paired = await (await fetch(`${base}/set/api/pair?t=${panel.issueToken()}`, { method: 'POST' })).json() as { device_token: string }
    const link = panel.issueToken()
    const post = (path: string, body: unknown, tok = paired.device_token) => fetch(`${base}${path}?t=${tok}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    return { panel, post, link }
  }
  it('没接线 ⇒ 503;参数不对 ⇒ 400 且不碰工作台', async () => {
    const a = await panelWith()
    expect((await a.post('/m/api/matter/review-mark', { id: 'deadbeef', artifactId: 'a1', path: 'a.ts', mark: 'accepted' })).status).toBe(503)
    await a.panel.stop()
    const review = { mark: vi.fn(), ret: vi.fn() }
    const b = await panelWith(review)
    expect((await b.post('/m/api/matter/review-mark', { id: 'nope', artifactId: 'a1', path: 'a.ts', mark: 'accepted' })).status).toBe(400)
    expect((await b.post('/m/api/matter/review-mark', { id: 'deadbeef', artifactId: 'a1', path: 'a.ts', mark: 'maybe' })).status).toBe(400)
    expect((await b.post('/m/api/matter/review-return', { id: 'deadbeef', artifactId: 'a1', paths: 'a.ts', comment: 'x' })).status).toBe(400)
    expect(review.mark).not.toHaveBeenCalled()
    expect(review.ret).not.toHaveBeenCalled()
    await b.panel.stop()
  })
  // 理念 2(10-21):标记也收回了(链接页面不调),两条都 403
  it('链接令牌:退回与标记都 403(不碰工作台)', async () => {
    const review = { mark: vi.fn(), ret: vi.fn(async () => ({})) }
    const p = await panelWith(review)
    const r = await p.post('/m/api/matter/review-return', { id: 'deadbeef', artifactId: 'a1', paths: ['a.ts'], comment: '改回去' }, p.link)
    expect(r.status).toBe(403)
    expect(review.ret).not.toHaveBeenCalled()
    expect((await p.post('/m/api/matter/review-mark', { id: 'deadbeef', artifactId: 'a1', path: 'a.ts', mark: 'accepted' }, p.link)).status).toBe(403)
    expect(review.mark).not.toHaveBeenCalled()
    await p.panel.stop()
  })
  it('标记与退回原样转给工作台;工作台的错误码按手机那套映射', async () => {
    const review = { mark: vi.fn(), ret: vi.fn(async () => ({})) }
    const p = await panelWith(review)
    expect(await (await p.post('/m/api/matter/review-mark', { id: 'deadbeef', artifactId: 'a1', path: 'a.ts', mark: 'accepted' })).json()).toEqual({ ok: true })
    expect(review.mark).toHaveBeenCalledWith('deadbeef', { artifactId: 'a1', path: 'a.ts', mark: 'accepted' })
    expect(await (await p.post('/m/api/matter/review-return', { id: 'deadbeef', artifactId: 'a1', paths: ['a.ts'], comment: '变量名改回去' })).json()).toEqual({ ok: true })
    expect(review.ret).toHaveBeenCalledWith('deadbeef', { artifactId: 'a1', paths: ['a.ts'], comment: '变量名改回去' })
    review.ret.mockRejectedValueOnce(new Error('workbench_busy'))
    expect(await (await p.post('/m/api/matter/review-return', { id: 'deadbeef', artifactId: 'a1', paths: ['a.ts'], comment: 'x' })).json()).toEqual({ ok: false, error: 'workbench_busy' })
    review.mark.mockImplementationOnce(() => { throw new Error('review_file_unmarkable') })
    expect((await p.post('/m/api/matter/review-mark', { id: 'deadbeef', artifactId: 'a1', path: 'big.bin', mark: 'accepted' })).status).toBe(400)
    review.mark.mockImplementationOnce(() => { throw new Error('invalid_review_reference') })
    expect((await p.post('/m/api/matter/review-mark', { id: 'deadbeef', artifactId: 'gone', path: 'a.ts', mark: 'accepted' })).status).toBe(400)
    review.mark.mockImplementationOnce(() => { throw new Error('not_found') })
    expect((await p.post('/m/api/matter/review-mark', { id: 'deadbeef', artifactId: 'a1', path: 'a.ts', mark: 'accepted' })).status).toBe(404)
    await p.panel.stop()
  })
})

describe('POST /m/api/matter/review-comment|review-comments-send(行评论,切片 4)', () => {
  const CID = '22222222-2222-4222-8222-222222222222', SHA = 'a'.repeat(64), ART = 'abcdef12'
  const create = { id: 'deadbeef', commentId: CID, artifactId: ART, path: 'src/a.ts', hunk: 0, hunkSha256: SHA, body: '这块别动' }
  async function panelWith(review?: unknown) {
    const panel = makeSettingsPanel({ stateDir: seedStateDir(), ownerChatId: () => OWNER, chatPrefs: { get: () => ({}), set: () => ({}) }, getUserName: () => null, setUserName: async () => {}, log: () => {}, ...(review ? { review } : {}) } as never)
    const { port } = await panel.start(0)
    const base = `http://127.0.0.1:${port}`
    // 送给执行者的话就是指令 ⇒ 只给设备令牌(#456 评审);link 是 /set 链接令牌
    const paired = await (await fetch(`${base}/set/api/pair?t=${panel.issueToken()}`, { method: 'POST' })).json() as { device_token: string }
    const link = panel.issueToken()
    const post = (path: string, body: unknown, tok = paired.device_token) => fetch(`${base}${path}?t=${tok}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: typeof body === 'string' ? body : JSON.stringify(body) })
    return { panel, post, link }
  }
  it('没接线(老接线只有 mark / ret)⇒ 503;参数不对 ⇒ 400 且不碰工作台', async () => {
    const a = await panelWith({ mark: vi.fn(), ret: vi.fn() })
    expect((await a.post('/m/api/matter/review-comment', create)).status).toBe(503)
    expect((await a.post('/m/api/matter/review-comments-send', { id: 'deadbeef' })).status).toBe(503)
    await a.panel.stop()
    const review = { mark: vi.fn(), ret: vi.fn(), comment: vi.fn(), sendComments: vi.fn() }
    const b = await panelWith(review)
    const bad: unknown[] = [
      { ...create, id: 'nope' }, { ...create, commentId: 'x' }, { ...create, hunk: -1 }, { ...create, hunk: 1.5 }, { ...create, hunkSha256: 'z' },
      { ...create, body: '  ' }, { ...create, body: 'x'.repeat(2001) }, { ...create, artifactId: 'A!' }, { ...create, path: '' },
      // 手机只评论整块:带行号 / 改正文 / 多余的键一律 400
      { ...create, rowStart: 0, rowEnd: 1 }, { id: 'deadbeef', commentId: CID, body: '改' }, { ...create, quote: '+x' },
      { id: 'deadbeef', commentId: CID, delete: 'yes' }, [create],
    ]
    for (const body of bad) expect((await b.post('/m/api/matter/review-comment', body)).status, JSON.stringify(body)).toBe(400)
    expect((await b.post('/m/api/matter/review-comment', '{坏')).status).toBe(400)
    for (const body of [{ id: 'nope' }, { id: 'deadbeef', summary: 3 }, { id: 'deadbeef', summary: 'x'.repeat(2001) }, { id: 'deadbeef', inputRequestId: 'x' }, { id: 'deadbeef', restartToken: SHA }])
      expect((await b.post('/m/api/matter/review-comments-send', body)).status, JSON.stringify(body)).toBe(400)
    expect(review.comment).not.toHaveBeenCalled(); expect(review.sendComments).not.toHaveBeenCalled()
    await b.panel.stop()
  })
  it('链接令牌:建 / 删 / 发出都 403,不碰工作台', async () => {
    const review = { mark: vi.fn(), ret: vi.fn(), comment: vi.fn(), sendComments: vi.fn() }
    const p = await panelWith(review)
    expect((await p.post('/m/api/matter/review-comment', create, p.link)).status).toBe(403)
    expect((await p.post('/m/api/matter/review-comment', { id: 'deadbeef', commentId: CID, delete: true }, p.link)).status).toBe(403)
    expect((await p.post('/m/api/matter/review-comments-send', { id: 'deadbeef' }, p.link)).status).toBe(403)
    expect(review.comment).not.toHaveBeenCalled(); expect(review.sendComments).not.toHaveBeenCalled()
    await p.panel.stop()
  })
  it('建 / 删原样转给工作台(id 转小写);发出只回三个数(回执与任务视图不给手机)', async () => {
    const { PHONE_API_SCHEMAS } = await import('@wechat-cc/protocol')
    const review = { mark: vi.fn(), ret: vi.fn(), comment: vi.fn(() => ({ comment: { id: CID } })), sendComments: vi.fn(async () => ({ input: { id: 'li', text: '秘密' }, sent: 2, remaining: 1, skippedDiscarded: 0 })) }
    const p = await panelWith(review)
    const r1 = await (await p.post('/m/api/matter/review-comment', { ...create, commentId: CID.toUpperCase() })).json()
    expect(r1).toEqual({ ok: true, commentId: CID }); PHONE_API_SCHEMAS['POST /m/api/matter/review-comment']!.parse(r1)
    expect(review.comment).toHaveBeenCalledWith('deadbeef', { commentId: CID, artifactId: ART, path: 'src/a.ts', hunk: 0, hunkSha256: SHA, body: '这块别动' })
    const r2 = await (await p.post('/m/api/matter/review-comment', { id: 'deadbeef', commentId: CID, delete: true })).json()
    expect(r2).toEqual({ ok: true, deleted: true }); PHONE_API_SCHEMAS['POST /m/api/matter/review-comment']!.parse(r2)
    expect(review.comment).toHaveBeenLastCalledWith('deadbeef', { commentId: CID, delete: true })
    const RID = '33333333-3333-4333-8333-333333333333'
    const r3 = await (await p.post('/m/api/matter/review-comments-send', { id: 'deadbeef', summary: '整体还行', inputRequestId: RID })).json()
    expect(r3).toEqual({ ok: true, sent: 2, remaining: 1, skippedDiscarded: 0 }); PHONE_API_SCHEMAS['POST /m/api/matter/review-comments-send']!.parse(r3)
    expect(review.sendComments).toHaveBeenCalledWith('deadbeef', { summary: '整体还行', inputRequestId: RID })
    await p.panel.stop()
  })
  it('错误码按手机那套映射:只带短码,不带细节', async () => {
    const { PHONE_API_SCHEMAS } = await import('@wechat-cc/protocol')
    const review = { mark: vi.fn(), ret: vi.fn(), comment: vi.fn(), sendComments: vi.fn() }
    const p = await panelWith(review)
    const cases: Array<[string, number]> = [
      ['review_hunk_stale', 409], ['review_comment_sent', 409], ['review_comment_conflict', 409], ['review_comment_limit', 409], ['review_round_discarded', 409],
      ['review_comment_not_found', 404], ['review_file_unmarkable', 400], ['invalid_review_reference', 400], ['not_found', 404], ['workbench_busy', 409],
    ]
    for (const [code, status] of cases) {
      review.comment.mockImplementationOnce(() => { throw Object.assign(new Error(code), { detail: '/Users/me/secret' }) })
      const res = await p.post('/m/api/matter/review-comment', create)
      expect(res.status, code).toBe(status)
      const body = await res.json()
      expect(body, code).toEqual({ ok: false, error: code === 'not_found' ? 'matter_not_found' : code })
      PHONE_API_SCHEMAS['POST /m/api/matter/review-comment']!.parse(body)
    }
    for (const [code, status] of [['restart_confirmation_required', 409], ['workbench_busy', 409], ['review_comment_not_found', 404], ['rewind_needs_owner', 409], ['boom /Users/x', 500]] as const) {
      review.sendComments.mockRejectedValueOnce(new Error(code))
      const res = await p.post('/m/api/matter/review-comments-send', { id: 'deadbeef' })
      expect(res.status, code).toBe(status)
      const body = await res.json()
      expect(body).toEqual({ ok: false, error: status === 500 ? 'unavailable' : code })
      PHONE_API_SCHEMAS['POST /m/api/matter/review-comments-send']!.parse(body)
    }
    await p.panel.stop()
  })
})

describe('GET|POST /m/api/matter/rewind(撤掉这一轮,回退切片 4)', () => {
  const TOKEN = 'f'.repeat(64)
  const PREVIEW = { token: TOKEN, round: 2, rounds: [2], files: { count: 1, paths: [{ status: 'M', path: 'a.ts' }] }, extraChanges: null, droppedCommits: { count: 0, elsewhere: false }, rebuildHint: '先重新构建', session: 'none', devServer: false, goalWillStop: false }
  async function up(matters: Record<string, unknown>) {
    const panel = makeSettingsPanel({ stateDir: seedStateDir(), ownerChatId: () => OWNER, chatPrefs: { get: () => ({}), set: () => ({}) }, getUserName: () => null, setUserName: async () => {}, log: () => {}, matters: { list: () => [], detail: async () => ({}), say: async () => ({}), seenOnPhone: () => {}, ...matters } } as never)
    const { port } = await panel.start(0)
    const base = `http://127.0.0.1:${port}`
    const paired = await (await fetch(`${base}/set/api/pair?t=${panel.issueToken()}`, { method: 'POST' })).json() as { device_token: string }
    const link = panel.issueToken()
    const get = (q: string, tok = paired.device_token) => fetch(`${base}/m/api/matter/rewind?${q}&t=${tok}`)
    const post = (body: unknown, tok = paired.device_token) => fetch(`${base}/m/api/matter/rewind?t=${tok}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    return { panel, get, post, link }
  }
  it('设备令牌:预览与执行原样转给 matters,回包过协议', async () => {
    const { PHONE_API_SCHEMAS } = await import('@wechat-cc/protocol')
    const rewindPreview = vi.fn(async () => PREVIEW), rewind = vi.fn(async () => ({ discarded: ['a2'] }))
    const p = await up({ rewindPreview, rewind })
    const g = await (await p.get('id=deadbeef&artifactId=abcdef12')).json()
    expect(g).toEqual({ ok: true, preview: PREVIEW }); PHONE_API_SCHEMAS['GET /m/api/matter/rewind']!.parse(g)
    expect(rewindPreview).toHaveBeenCalledWith('deadbeef', 'abcdef12')
    const r = await (await p.post({ id: 'deadbeef', artifactId: 'abcdef12', token: TOKEN })).json()
    expect(r).toEqual({ ok: true, discarded: ['a2'] }); PHONE_API_SCHEMAS['POST /m/api/matter/rewind']!.parse(r)
    expect(rewind).toHaveBeenCalledWith('deadbeef', 'abcdef12', TOKEN)
    await p.panel.stop()
  })
  it('链接令牌(10 分钟、可能随 URL 外泄)够不着:403 route_not_allowed,不碰 matters', async () => {
    const rewindPreview = vi.fn(async () => PREVIEW), rewind = vi.fn(async () => ({ discarded: [] }))
    const p = await up({ rewindPreview, rewind })
    expect((await p.get('id=deadbeef&artifactId=abcdef12', p.link)).status).toBe(403)
    const r = await p.post({ id: 'deadbeef', artifactId: 'abcdef12', token: TOKEN }, p.link)
    expect(r.status).toBe(403); expect(await r.json()).toEqual({ error: 'route_not_allowed' })
    expect(rewindPreview).not.toHaveBeenCalled(); expect(rewind).not.toHaveBeenCalled()
    await p.panel.stop()
  })
  it('正文恰好 {id, artifactId, token};查询串多了 / 少了 / to 不许带 ⇒ 400', async () => {
    const rewindPreview = vi.fn(async () => PREVIEW), rewind = vi.fn(async () => ({ discarded: [] }))
    const p = await up({ rewindPreview, rewind })
    for (const q of ['id=deadbeef', 'id=nope&artifactId=abcdef12', 'id=deadbeef&artifactId=abcdef12&to=end', 'id=deadbeef&artifactId=..%2Fx'])
      expect((await p.get(q)).status, q).toBe(400)
    for (const b of [{ id: 'deadbeef', artifactId: 'abcdef12' }, { id: 'deadbeef', artifactId: 'abcdef12', token: 'x' }, { id: 'deadbeef', artifactId: 'abcdef12', token: TOKEN, to: 'end' }, { id: 'nope', artifactId: 'abcdef12', token: TOKEN }])
      expect((await p.post(b)).status, JSON.stringify(b)).toBe(400)
    expect(rewindPreview).not.toHaveBeenCalled(); expect(rewind).not.toHaveBeenCalled()
    await p.panel.stop()
  })
  it('工作台的回退码按手机那套映射:409 一组原样;422 只带 reason;502 带 rolledBack;没接 ⇒ 503', async () => {
    const { PHONE_API_SCHEMAS } = await import('@wechat-cc/protocol')
    const err = (code: string, extra: Record<string, unknown> = {}) => Object.assign(new Error(code), extra)
    const rewindPreview = vi.fn(), rewind = vi.fn()
    const p = await up({ rewindPreview, rewind })
    const cases: Array<[Error, number, Record<string, unknown>]> = [
      [err('rewind_needs_owner'), 409, { ok: false, error: 'rewind_needs_owner' }],
      [err('rewind_confirmation_stale'), 409, { ok: false, error: 'rewind_confirmation_stale' }],
      [err('rewind_not_latest'), 409, { ok: false, error: 'rewind_not_latest' }],
      [err('rewind_ignored_conflict', { paths: ['/secret/x'] }), 409, { ok: false, error: 'rewind_ignored_conflict' }],
      [err('workbench_busy'), 409, { ok: false, error: 'workbench_busy' }],
      [err('rewind_unavailable', { reason: 'no_checkpoint', detail: '/secret' }), 422, { ok: false, error: 'rewind_unavailable', reason: 'no_checkpoint' }],
      [err('rewind_failed', { rolledBack: false, backupRef: 'refs/tendhearth/x' }), 502, { ok: false, error: 'rewind_failed', rolledBack: false }],
      [err('not_worktree'), 422, { ok: false, error: 'not_worktree' }],
    ]
    for (const [e, status, body] of cases) {
      rewind.mockRejectedValueOnce(e)
      const r = await p.post({ id: 'deadbeef', artifactId: 'abcdef12', token: TOKEN })
      expect(r.status, e.message).toBe(status)
      const j = await r.json(); expect(j).toEqual(body); PHONE_API_SCHEMAS['POST /m/api/matter/rewind']!.parse(j)
    }
    await p.panel.stop()
    const q = await up({})
    expect((await q.get('id=deadbeef&artifactId=abcdef12')).status).toBe(503)
    await q.panel.stop()
  })
})

describe('phone curated memory', () => {
  it('a throwing memory view answers 500 instead of leaving the phone waiting', async () => {
    const p = makeSettingsPanel({
      stateDir: mkdtempSync(join(tmpdir(), 'sp-mem-err-')), ownerChatId: () => null,
      chatPrefs: { get: () => ({}), set: (_id, patch) => patch },
      getUserName: () => null, setUserName: async () => {}, log: () => {},
      // P3d-3 起「CC 记得你」两条归记忆那个功能,经 featureRoutes 交进来(同 wire-settings-panel.ts)
      featureRoutes: [memoryPhoneRoutes({ curated: () => { throw new Error('EACCES') } })],
    })
    const { port } = await p.start(0)
    try {
      // 收敛 5b:记忆只给设备令牌(链接令牌的读收回了)
      const r = await fetch(`http://127.0.0.1:${port}/m/api/memory?d=${await deviceOf(p, `http://127.0.0.1:${port}`)}`)
      expect(r.status).toBe(500)
      expect(await r.json()).toEqual({ ok: false, error: 'unavailable' })
    } finally { await p.stop() }
  })
  it('serves the presence art (「此刻」形象画) behind the token — moved out of the inlined /m page, 手机协议包 v2 Task 4 fix round 1', async () => {
    const p = makeSettingsPanel({
      stateDir: mkdtempSync(join(tmpdir(), 'sp-art-presence-')), ownerChatId: () => null,
      chatPrefs: { get: () => ({}), set: (_id, patch) => patch },
      getUserName: () => null, setUserName: async () => {}, log: () => {},
    })
    const { port } = await p.start(0)
    try {
      const base = `http://127.0.0.1:${port}`
      expect((await fetch(`${base}/v1/phone/art/presence`)).status).toBe(401)
      const resp = await fetch(`${base}/v1/phone/art/presence?t=${p.issueToken()}`)
      // 200,不是 403 route_not_allowed —— 证明路由确实登记在 PHONE_ROUTES(phone-routes.ts)里。
      expect(resp.status).toBe(200)
      const r = await resp.json() as { ok: boolean; mime: string; unlit: string; lit: string }
      expect(r.ok).toBe(true)
      expect(r.mime).toBe('image/png')
      expect(Buffer.from(r.unlit, 'base64').subarray(1, 4).toString()).toBe('PNG')
      expect(Buffer.from(r.lit, 'base64').subarray(1, 4).toString()).toBe('PNG')
    } finally { await p.stop() }
  })
  it('serves the curated memory view behind the token', async () => {
    const view = { updated_at: '2026-09-25T04:05:00.000Z', when_label: '今天凌晨 4 点', mood: 'changed' as const, failures: 0,
      changes: [{ kind: 'add' as const, label: '新记下' as const, section: '承诺' as const, text: '周五回话' }],
      sections: [{ name: '偏好' as const, items: [{ id: 'b1', text: '回复直接', display: '回复直接', due: null, due_label: null, person: null, changed: true, sources: [] }] }] }
    const p = makeSettingsPanel({
      stateDir: mkdtempSync(join(tmpdir(), 'sp-mem-')), ownerChatId: () => null,
      chatPrefs: { get: () => ({}), set: (_id, patch) => patch },
      getUserName: () => null, setUserName: async () => {}, log: () => {},
      featureRoutes: [memoryPhoneRoutes({ curated: () => view })],
    })
    const { port } = await p.start(0)
    try {
      const base = `http://127.0.0.1:${port}`
      expect((await fetch(`${base}/m/api/memory`)).status).toBe(401)
      // 收敛 5b(2026-10-21):链接令牌读不到记忆了,设备令牌照旧
      expect((await fetch(`${base}/m/api/memory?t=${p.issueToken()}`)).status).toBe(403)
      const r = await (await fetch(`${base}/m/api/memory?d=${await deviceOf(p, base)}`)).json()
      expect(r).toEqual({ ok: true, ...view })
    } finally { await p.stop() }
  })
  it('memory correct (2026-10-06): token-gated; exactly id + verdict; unknown entry ⇒ 404', async () => {
    const correctMemory = vi.fn(async (id: string) => { if (id === 'dead') throw new Error('memory_entry_not_found'); return { text: 'x' } })
    const p = makeSettingsPanel({
      stateDir: mkdtempSync(join(tmpdir(), 'sp-memc-')), ownerChatId: () => null,
      chatPrefs: { get: () => ({}), set: (_id, patch) => patch },
      getUserName: () => null, setUserName: async () => {}, log: () => {},
      featureRoutes: [memoryPhoneRoutes({ correct: correctMemory })],
    })
    const { port } = await p.start(0)
    try {
      // 理念 2(10-21):链接页面不调记忆纠错 ⇒ 只给设备;链接令牌 403、不碰记忆
      const base = `http://127.0.0.1:${port}`, tok = await deviceOf(p, base)
      const post = (body: unknown, t: string | null = tok) => fetch(`${base}/m/api/memory/correct${t ? `?t=${t}` : ''}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
      expect((await post({ id: 'b1', verdict: 'wrong' }, null)).status).toBe(401)
      expect((await post({ id: 'b1', verdict: 'wrong' }, p.issueToken())).status).toBe(403)
      expect(correctMemory).not.toHaveBeenCalled()
      expect((await post({ id: 'b1', verdict: 'wrong' })).status).toBe(200)
      expect(correctMemory).toHaveBeenCalledWith('b1', 'wrong')
      for (const b of [{ id: 'b1' }, { id: 'b1', verdict: 'nope' }, { id: '../x', verdict: 'delete' }, { id: 'b1', verdict: 'delete', extra: 1 }]) expect((await post(b)).status).toBe(400)
      expect((await post({ id: 'dead', verdict: 'delete' })).status).toBe(404)
      expect(correctMemory).toHaveBeenCalledTimes(2)
    } finally { await p.stop() }
  })
  it('收回的话与恢复(架构终态 G6):只给设备;正文恰好 key;不在了 ⇒ 404;恢复回那句「随之删掉的笔记行不会回来」', async () => {
    const restoreMemory = vi.fn(async (key: string) => key === 'c:gone' ? null : { restored: ['m:aa01'] })
    const items = [{ key: 'c:~1', section: '偏好', text: '只喝美式', day: '2026-10-26', verdict: 'wrong', note: '' }]
    const p = makeSettingsPanel({
      stateDir: mkdtempSync(join(tmpdir(), 'sp-memr-')), ownerChatId: () => null,
      chatPrefs: { get: () => ({}), set: (_id, patch) => patch },
      getUserName: () => null, setUserName: async () => {}, log: () => {},
      memoryRetractions: () => items, restoreMemory,
    })
    const { port } = await p.start(0)
    try {
      const base = `http://127.0.0.1:${port}`, tok = await deviceOf(p, base)
      expect((await fetch(`${base}/m/api/memory/retractions?t=${p.issueToken()}`)).status).toBe(403)
      expect(await (await fetch(`${base}/m/api/memory/retractions?d=${tok}`)).json()).toEqual({ ok: true, items })
      const post = (body: unknown, t: string | null = tok) => fetch(`${base}/m/api/memory/restore${t ? `?t=${t}` : ''}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
      expect((await post({ key: 'c:~1' }, p.issueToken())).status).toBe(403)
      const ok = await (await post({ key: 'c:~1' })).json()
      expect(ok).toMatchObject({ ok: true, restored: ['m:aa01'] })
      expect(ok.note).toContain('不会回来')
      for (const b of [{}, { key: 'm:aa01' }, { key: 'c:x', extra: 1 }, { key: 'c: x' }]) expect((await post(b)).status).toBe(400)
      expect((await post({ key: 'c:gone' })).status).toBe(404)
    } finally { await p.stop() }
  })

})

describe('settings panel — 多机协同与容灾(PAI)', () => {
  let stateDir: string
  const audit = vi.fn()
  const SECRET = 'S3-SECRET-ACCESS-KEY-do-not-leak'
  const HAND_TOKEN = 'hand-auth-token-0123456789abcdef'
  /** deps 故意多带秘密字段:面板得逐字段抄,一个都不许漏进 state。 */
  const leakyState = () => ({
    hubHa: { configured: true, role: 'standby', epoch: 7, primaryOnline: false, appPromoted: true, wechatPromoted: false, canConfirmWechatTakeover: true, leaseToken: HAND_TOKEN },
    continuity: {
      configured: true, clusterId: 'home-cluster', targetSummary: 's3://bucket/prefix (r2)', publishingEnabled: true,
      lastSync: { at: '2026-12-06T08:00:00.000Z', ok: true, epoch: 7 },
      target: { kind: 's3', accessKeyId: 'AKIA', secretAccessKey: SECRET }, masterKey: SECRET,
    },
    hands: [{ id: 'win', name: '书房台式机', online: true, capabilities: ['exec', 'gpu'], seats: [{ seatId: 's1', provider: 'claude', egressTag: 'jp', apiKey: SECRET }], authToken: HAND_TOKEN, token: HAND_TOKEN }],
  }) as never
  const paiDeps = () => ({
    readState: vi.fn(leakyState),
    confirmWechatTakeover: vi.fn(async () => ({ ok: true, steps: ['fenced primary', 'wechat polling on'] })),
    syncContinuityNow: vi.fn(async () => ({ ok: true, epoch: 8 })),
    mintHandInvite: vi.fn(async (o: { id: string; name?: string }) => ({ ok: true, uri: `wcc-hand://v1?h=${o.id}&k=${HAND_TOKEN}`, handId: o.id })),
    revokeHand: vi.fn(async () => ({ ok: true })),
  })
  let pai: ReturnType<typeof paiDeps>
  const make = (over: Partial<Parameters<typeof makePanel>[0]> = {}) => makeSettingsPanel({
    stateDir, ownerChatId: () => OWNER, chatPrefs: { get: () => ({}), set: () => ({}) },
    getUserName: () => '大人', setUserName: async () => {}, audit, log: () => {}, pai, ...over,
  })
  beforeEach(() => { stateDir = seedStateDir(); pai = paiDeps(); audit.mockClear() })
  afterEach(() => rmSync(stateDir, { recursive: true, force: true }))

  /** 经面板的 HTTP 处理器发 apply(不起监听);`via` = 'tunnel' 就带上隧道那个查询参数。 */
  const httpApply = async (p: SettingsPanel, body: unknown, via?: 'tunnel') => {
    const r = await p.handleRequest(new Request(`http://127.0.0.1/set/api/apply?t=${p.issueToken()}${via ? `&_via=${via}` : ''}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    }))
    return await r.json() as Record<string, unknown>
  }

  it('state.pai:按声明的形状抄一遍,秘密字段(S3 密钥、手的令牌)一个都不出去', async () => {
    const p = make()
    const s = p.state() as { pai: unknown }
    expect(s.pai).toEqual({
      hubHa: { configured: true, role: 'standby', epoch: 7, primaryOnline: false, appPromoted: true, wechatPromoted: false, canConfirmWechatTakeover: true },
      continuity: { configured: true, clusterId: 'home-cluster', targetSummary: 's3://bucket/prefix (r2)', publishingEnabled: true, lastSync: { at: '2026-12-06T08:00:00.000Z', ok: true, epoch: 7 } },
      hands: [{ id: 'win', name: '书房台式机', online: true, capabilities: ['exec', 'gpu'], seats: [{ seatId: 's1', provider: 'claude', egressTag: 'jp' }] }],
    })
    // 经 HTTP 读到的整份 state 也一样干净
    const res = await p.handleRequest(new Request(`http://127.0.0.1/set/api/state?t=${p.issueToken()}`))
    const text = await res.text()
    expect(text).toContain('书房台式机')
    expect(text).not.toContain(SECRET)
    expect(text).not.toContain(HAND_TOKEN)
    expect(text).not.toMatch(/secretAccessKey|authToken|masterKey|leaseToken/)
  })

  it('state.pai:没接 ⇒ null;readState 抛 ⇒ null,整页设置照常', () => {
    expect((make({ pai: undefined }).state() as { ok: boolean; pai: unknown })).toMatchObject({ ok: true, pai: null })
    const broken = make({ pai: { readState: () => { throw new Error('hub-ha state unreadable') } } })
    expect(broken.state()).toMatchObject({ ok: true, name: '大人', pai: null })
  })

  it('state.pai:单机什么都没配 ⇒ 两块都是 null、手是空表(页面只出「添加算力电脑」小卡)', () => {
    const p = make({ pai: { readState: () => ({ hubHa: null, continuity: null, hands: [] }) } })
    expect((p.state() as { pai: unknown }).pai).toEqual({ hubHa: null, continuity: null, hands: [] })
  })

  it('confirm_wechat_takeover:成功带 steps 并审计;经隧道也能做(手机一键接管)', async () => {
    const p = make()
    expect(await p.apply({ op: 'confirm_wechat_takeover' })).toEqual({ ok: true, steps: ['fenced primary', 'wechat polling on'] })
    expect(audit).toHaveBeenCalledWith('主备接管:主人手动确认接管微信面')
    expect(await httpApply(p, { op: 'confirm_wechat_takeover' }, 'tunnel')).toEqual({ ok: true, steps: ['fenced primary', 'wechat polling on'] })
    expect(pai.confirmWechatTakeover).toHaveBeenCalledTimes(2)
    pai.confirmWechatTakeover.mockResolvedValueOnce({ ok: false, error: 'primary_still_online' } as never)
    expect(await p.apply({ op: 'confirm_wechat_takeover' })).toEqual({ ok: false, error: 'primary_still_online' })
  })

  it('sync_continuity_now:成功带 epoch;经隧道也能做', async () => {
    const p = make()
    expect(await p.apply({ op: 'sync_continuity_now' })).toEqual({ ok: true, epoch: 8 })
    expect(await httpApply(p, { op: 'sync_continuity_now' }, 'tunnel')).toEqual({ ok: true, epoch: 8 })
    pai.syncContinuityNow.mockResolvedValueOnce({ ok: false, error: 'target_unreachable' } as never)
    expect(await p.apply({ op: 'sync_continuity_now' })).toEqual({ ok: false, error: 'target_unreachable' })
  })

  it('mint_hand_invite:局域网回口令;口令不进审计;经隧道 lan_only 且不铸', async () => {
    const p = make()
    const r = await httpApply(p, { op: 'mint_hand_invite', id: 'win-desktop', name: ' 书房台式机 ' })
    expect(r).toEqual({ ok: true, uri: `wcc-hand://v1?h=win-desktop&k=${HAND_TOKEN}`, handId: 'win-desktop' })
    expect(pai.mintHandInvite).toHaveBeenCalledWith({ id: 'win-desktop', name: '书房台式机' })
    expect(JSON.stringify(audit.mock.calls)).not.toContain(HAND_TOKEN)
    expect(JSON.stringify(audit.mock.calls)).toContain('win-desktop')
    // 没给显示名也行
    expect(await p.apply({ op: 'mint_hand_invite', id: 'nas' })).toMatchObject({ ok: true, handId: 'nas' })
    expect(pai.mintHandInvite).toHaveBeenLastCalledWith({ id: 'nas' })
    pai.mintHandInvite.mockClear()
    expect(await httpApply(p, { op: 'mint_hand_invite', id: 'win-desktop' }, 'tunnel')).toEqual({ ok: false, error: 'lan_only' })
    expect(pai.mintHandInvite).not.toHaveBeenCalled()
  })

  it('mint_hand_invite:坏 id / 坏显示名 ⇒ 拒,不碰 deps', async () => {
    const p = make()
    for (const id of ['', 'Win', '-win', 'win_desktop', 'a'.repeat(65), '../x', 'win desktop', 7, undefined]) {
      expect(await p.apply({ op: 'mint_hand_invite', id }), String(id)).toEqual({ ok: false, error: 'invalid_id' })
    }
    expect(await p.apply({ op: 'mint_hand_invite', id: 'a'.repeat(64) })).toMatchObject({ ok: true })
    pai.mintHandInvite.mockClear()
    for (const name of ['名'.repeat(65), 42, 'bad\u0000name', 'line\nbreak']) {
      expect(await p.apply({ op: 'mint_hand_invite', id: 'win', name }), String(name)).toEqual({ ok: false, error: 'invalid_name' })
    }
    expect(pai.mintHandInvite).not.toHaveBeenCalled()
    pai.mintHandInvite.mockResolvedValueOnce({ ok: false, error: 'relay_not_configured' } as never)
    expect(await p.apply({ op: 'mint_hand_invite', id: 'win' })).toEqual({ ok: false, error: 'relay_not_configured' })
  })

  it('revoke_relay_hand:局域网成功并审计;经隧道 lan_only;坏 id 拒', async () => {
    const p = make()
    expect(await httpApply(p, { op: 'revoke_relay_hand', id: 'win' })).toEqual({ ok: true })
    expect(pai.revokeHand).toHaveBeenCalledWith('win')
    expect(audit).toHaveBeenCalledWith(expect.stringContaining('移除中继手 win'))
    pai.revokeHand.mockClear()
    expect(await httpApply(p, { op: 'revoke_relay_hand', id: 'win' }, 'tunnel')).toEqual({ ok: false, error: 'lan_only' })
    for (const id of ['WIN', '', '../etc', 'x'.repeat(65), null]) {
      expect(await p.apply({ op: 'revoke_relay_hand', id }), String(id)).toEqual({ ok: false, error: 'invalid_id' })
    }
    expect(pai.revokeHand).not.toHaveBeenCalled()
    pai.revokeHand.mockResolvedValueOnce({ ok: false, error: 'unknown_hand' } as never)
    expect(await p.apply({ op: 'revoke_relay_hand', id: 'ghost' })).toEqual({ ok: false, error: 'unknown_hand' })
  })

  it('缺哪个动作 ⇒ 那个 op 回 unavailable(没接 pai 也一样)', async () => {
    const bare = make({ pai: { readState: leakyState } })
    const none = make({ pai: undefined })
    for (const p of [bare, none]) {
      expect(await p.apply({ op: 'confirm_wechat_takeover' })).toEqual({ ok: false, error: 'unavailable' })
      expect(await p.apply({ op: 'sync_continuity_now' })).toEqual({ ok: false, error: 'unavailable' })
      expect(await p.apply({ op: 'mint_hand_invite', id: 'win' })).toEqual({ ok: false, error: 'unavailable' })
      expect(await p.apply({ op: 'revoke_relay_hand', id: 'win' })).toEqual({ ok: false, error: 'unavailable' })
    }
    expect(audit).not.toHaveBeenCalled()
  })

  it('动作抛错 ⇒ internal(不把异常原文给手机)', async () => {
    pai.syncContinuityNow.mockRejectedValueOnce(new Error(`boom ${SECRET}`))
    const r = await make().apply({ op: 'sync_continuity_now' })
    expect(r).toEqual({ ok: false, error: 'internal' })
  })

  it('state.pai.skills / recentProgress:逐字段抄,多带的字段(技能正文、令牌)不出去;类型不对落成安全值;没给 ⇒ 不出这两个键', async () => {
    const raw = {
      hubHa: null, continuity: null, hands: [],
      skills: [
        { slug: 'pdf-tools', name: 'PDF 工具', filesCount: 3, body: `SKILL BODY ${SECRET}`, path: '/Users/x/.claude/skills/pdf-tools' },
        { slug: 42, name: null, filesCount: 'many' },
        { slug: 'neg', name: 'Neg', filesCount: -5.7 },
        null, 'junk',
      ],
      recentProgress: [
        { handId: 'win', taskId: 't-1', kind: 'step', summary: '跑完单元测试', at: 1765000000000, authToken: HAND_TOKEN, raw: { secret: SECRET } },
        { handId: 'win', taskId: 't-2', kind: 'step', summary: 'x'.repeat(500), at: 'yesterday' },
      ],
    }
    const p = make({ pai: { readState: () => raw as never } })
    const got = (p.state() as { pai: Record<string, unknown> }).pai
    expect(got.skills).toEqual([
      { slug: 'pdf-tools', name: 'PDF 工具', filesCount: 3 },
      { slug: '', name: '', filesCount: 0 },
      { slug: 'neg', name: 'Neg', filesCount: 0 },
    ])
    expect(got.recentProgress).toEqual([
      { handId: 'win', taskId: 't-1', kind: 'step', summary: '跑完单元测试', at: 1765000000000 },
      { handId: 'win', taskId: 't-2', kind: 'step', summary: 'x'.repeat(200), at: 0 },
    ])
    const text = await (await p.handleRequest(new Request(`http://127.0.0.1/set/api/state?t=${p.issueToken()}`))).text()
    expect(text).toContain('pdf-tools')
    expect(text).toContain('跑完单元测试')
    expect(text).not.toContain(SECRET)
    expect(text).not.toContain(HAND_TOKEN)
    expect(text).not.toMatch(/SKILL BODY|\.claude\/skills|authToken/)
    // 老 deps 不给这两个字段 ⇒ state.pai 里也不出现(页面就不画那两块)
    expect(Object.keys((make().state() as { pai: object }).pai).sort()).toEqual(['continuity', 'hands', 'hubHa'])
    // 不是数组 ⇒ 当没给
    const odd = make({ pai: { readState: () => ({ hubHa: null, continuity: null, hands: [], skills: 'x', recentProgress: { a: 1 } }) as never } })
    expect(Object.keys((odd.state() as { pai: object }).pai).sort()).toEqual(['continuity', 'hands', 'hubHa'])
  })

  it('state.pai:技能最多 200 个、进度最多 20 条', () => {
    const raw = {
      hubHa: null, continuity: null, hands: [],
      skills: Array.from({ length: 250 }, (_, i) => ({ slug: `s${i}`, name: `S${i}`, filesCount: 1 })),
      recentProgress: Array.from({ length: 40 }, (_, i) => ({ handId: 'win', taskId: `t${i}`, kind: 'step', summary: `#${i}`, at: i })),
    }
    const got = (make({ pai: { readState: () => raw } }).state() as { pai: { skills: unknown[]; recentProgress: Array<{ taskId: string }> } }).pai
    expect(got.skills).toHaveLength(200)
    expect(got.recentProgress).toHaveLength(20)
    expect(got.recentProgress[0]!.taskId).toBe('t0')
  })

  it('sync_skills_vault:局域网同步并审计,回同步 / 跳过的清单;经隧道 lan_only 且不碰 deps', async () => {
    const syncSkillsVault = vi.fn(async () => ({ ok: true, synced: ['pdf-tools', 'git-flow'], skippedUnmanaged: ['my-own'], extra: SECRET }))
    const p = make({ pai: { ...pai, syncSkillsVault } as never })
    expect(await httpApply(p, { op: 'sync_skills_vault' })).toEqual({ ok: true, synced: ['pdf-tools', 'git-flow'], skippedUnmanaged: ['my-own'] })
    expect(syncSkillsVault).toHaveBeenCalledTimes(1)
    expect(audit).toHaveBeenCalledWith('主权技能库:同步到本机 CLI')
    syncSkillsVault.mockClear(); audit.mockClear()
    expect(await httpApply(p, { op: 'sync_skills_vault' }, 'tunnel')).toEqual({ ok: false, error: 'lan_only' })
    expect(syncSkillsVault).not.toHaveBeenCalled()
    expect(audit).not.toHaveBeenCalled()
  })

  it('sync_skills_vault:没给清单就不带;失败回短错误;抛错 ⇒ internal;没接 ⇒ unavailable', async () => {
    const syncSkillsVault = vi.fn(async (): Promise<{ ok: boolean; synced?: string[]; error?: string }> => ({ ok: true }))
    const p = make({ pai: { ...pai, syncSkillsVault } })
    expect(await p.apply({ op: 'sync_skills_vault' })).toEqual({ ok: true })
    syncSkillsVault.mockResolvedValueOnce({ ok: false, error: `vault_unreadable ${'y'.repeat(300)}` })
    const failed = await p.apply({ op: 'sync_skills_vault' })
    expect(failed.ok).toBe(false)
    expect(failed.error!.length).toBeLessThanOrEqual(160)
    syncSkillsVault.mockResolvedValueOnce({ ok: false })
    expect(await p.apply({ op: 'sync_skills_vault' })).toEqual({ ok: false, error: 'failed' })
    syncSkillsVault.mockRejectedValueOnce(new Error(`boom ${SECRET}`))
    expect(await p.apply({ op: 'sync_skills_vault' })).toEqual({ ok: false, error: 'internal' })
    audit.mockClear()
    expect(await make().apply({ op: 'sync_skills_vault' })).toEqual({ ok: false, error: 'unavailable' })
    expect(await make({ pai: undefined }).apply({ op: 'sync_skills_vault' })).toEqual({ ok: false, error: 'unavailable' })
    expect(audit).not.toHaveBeenCalled()
  })
})
