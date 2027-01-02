import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { makeHandEntryHome } from './hand-entry'
import { makeSettingsPanel } from './settings-panel'
import { withPanelV1 } from './test-panel-v1'

const OWNER = 'owner_chat@im.wechat'

describe('makeHandEntryHome (家里侧的手桌面主入口)', () => {
  const temps: string[] = []
  afterEach(() => {
    while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true })
  })

  function seedStateDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'hand-entry-'))
    temps.push(dir)
    mkdirSync(join(dir, 'memory', OWNER), { recursive: true })
    writeFileSync(join(dir, 'agent-config.json'), JSON.stringify({ provider: 'claude', bot_name: 'CC' }))
    return dir
  }

  it('帮手电脑与异步撤销在落网前一律拒绝并丢弃在途响应，二进制响应转成 bodyBase64', async () => {
    let active = false
    const handleHandRequest = vi.fn(async (req: Request) => {
      if (new URL(req.url).pathname === '/m/api/sticker/wave.png') {
        return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200, headers: { 'content-type': 'image/png' } })
      }
      active = false
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } })
    })
    const handler = makeHandEntryHome({
      isOwnActive: () => active,
      handleHandRequest,
    })

    // Helper computer: refused immediately before dispatch.
    expect(await handler('helper-1', { method: 'GET', path: '/v1/places' })).toEqual({ ok: false, error: 'not_own' })
    expect(handleHandRequest).not.toHaveBeenCalled()

    // Active own hand receives binary content encoded as base64.
    active = true
    const png = await handler('hand-1', { method: 'GET', path: '/m/api/sticker/wave.png' })
    expect(png).toMatchObject({ ok: true, status: 200, bodyBase64: Buffer.from([1, 2, 3, 4]).toString('base64') })

    // Revoked while handleHandRequest is awaiting: response must not leave home.
    expect(await handler('hand-1', { method: 'GET', path: '/v1/places' })).toEqual({ ok: false, error: 'not_own' })
    expect(handleHandRequest).toHaveBeenCalledTimes(2)
  })

  it('经设置面板放行手机可读路由，同时拒绝自提权和局域网写操作', async () => {
    const stateDir = seedStateDir()
    const setOwnComputer = vi.fn()
    const panel = makeSettingsPanel(withPanelV1({
      stateDir,
      ownerChatId: () => OWNER,
      chatPrefs: { get: () => ({}), set: () => ({}) },
      getUserName: () => '主人',
      setUserName: async () => {},
      log: () => {},
      pai: {
        readState: () => ({ hubHa: null, continuity: null, hands: [] }),
        setOwnComputer: (id, active) => {
          setOwnComputer(id, active)
          return { ok: true, id, active, online: true }
        },
      },
    }, { responseContracts: false }))

    const handler = makeHandEntryHome({
      isOwnActive: (id) => id === 'mbp',
      handleHandRequest: (req) => panel.handleHandRequest(req),
    })

    const caps = await handler('mbp', { method: 'GET', path: '/v1/protocol/capabilities' })
    expect(caps).toMatchObject({ ok: true, status: 200 })
    expect(JSON.parse((caps as { body: string }).body)).toMatchObject({ routes: 'v1', topics: 'v1' })

    // Forbidden: self-promotion via apply op or /v1/hands/own, pair, and LAN_ONLY_OPS.
    const opRes = await handler('mbp', {
      method: 'POST',
      path: '/set/api/apply',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ op: 'set_own_computer', id: 'mbp', active: true }),
    })
    expect(opRes).toMatchObject({ ok: true, status: 403 })

    const ownRouteRes = await handler('mbp', {
      method: 'POST',
      path: '/v1/hands/own',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'mbp', active: true }),
    })
    expect(ownRouteRes).toMatchObject({ ok: true, status: 403 })

    for (const [method, path] of [['GET', '/v1/pulls'], ['POST', '/v1/pulls/fix'], ['POST', '/v1/pulls/merge'], ['GET', '/v1/plugins/market'], ['POST', '/v1/plugins/market/add'], ['POST', '/v1/plugins/market/switch']] as const) {
      expect(await handler('mbp', { method, path, ...(method === 'POST' ? { body: '{}' } : {}) })).toMatchObject({ ok: true, status: 403 })
    }

    const pairRes = await handler('mbp', { method: 'POST', path: '/set/api/pair', body: '{}' })
    expect(pairRes).toMatchObject({ ok: true, status: 403 })

    const lanRes = await handler('mbp', {
      method: 'POST',
      path: '/set/api/apply',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ op: 'set_remote', enabled: true }),
    })
    expect(lanRes).toMatchObject({ ok: true, status: 403 })
    expect(setOwnComputer).not.toHaveBeenCalled()
  })
})
