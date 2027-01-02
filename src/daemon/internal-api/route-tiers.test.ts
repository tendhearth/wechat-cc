import { describe, it, expect } from 'vitest'
import { tierMeets, minTierFor, moduleFor, ROUTE_MIN_TIER } from './route-tiers'
import { makeRoutes } from './routes'
import type { InternalApiDeps } from './types'

describe('route-tiers', () => {
  it('tierMeets ranks admin > trusted > guest', () => {
    expect(tierMeets('admin', 'trusted')).toBe(true)
    expect(tierMeets('trusted', 'admin')).toBe(false)
    expect(tierMeets('guest', 'guest')).toBe(true)
    expect(tierMeets('trusted', 'guest')).toBe(true)
  })

  it('daemon-control routes require admin', () => {
    expect(minTierFor('POST /v1/daemon/restart')).toBe('admin')
    expect(minTierFor('POST /v1/sessions/release')).toBe('admin')
    expect(minTierFor('POST /v1/model')).toBe('admin')
    expect(minTierFor('GET /v1/turns')).toBe('admin')
    expect(minTierFor('GET /v1/sessions')).toBe('admin')
    expect(minTierFor('GET /v1/model')).toBe('admin')
  })

  it('settings/link 铸 admin 档链接令牌 ⇒ 自己也得 admin(spec 2026-10-01-tendhearth-pairing-ux §11.7,plan 7a 修)', () => {
    expect(ROUTE_MIN_TIER['GET /v1/settings/link']).toBe('admin')
    expect(minTierFor('GET /v1/settings/link')).toBe('admin')
  })

  it('settings/link:会话哪怕是 admin 档也拿不到(能换成手机的令牌)', async () => {
    let made = 0
    const link = makeRoutes({ deps: { settingsLink: async () => { made++; return 'x' } }, getDelegate: () => null, maybePrefix: () => '', mounted: [] } as never)['GET /v1/settings/link']!
    expect((await link(new URLSearchParams(), undefined, { tier: 'admin', origin: 'session' } as never)).status).toBe(403); expect(made).toBe(0)
    expect((await link(new URLSearchParams(), undefined, { tier: 'admin', origin: 'operator' } as never)).status).toBe(200)
  })

  it('selftest converse requires admin (2026-09-18-self-maintenance §1)', () => {
    expect(minTierFor('POST /v1/selftest/converse')).toBe('admin')
  })

  it('task permission decisions require admin', () => {
    expect(ROUTE_MIN_TIER['GET /v1/workbench/entry-options']).toBe('admin')
    expect(ROUTE_MIN_TIER['POST /v1/workbench/create-entry']).toBe('admin')
    expect(ROUTE_MIN_TIER['GET /v1/workbench/entry-receipt']).toBe('admin')
    expect(minTierFor('POST /v1/workbench/permission')).toBe('admin')
    expect(ROUTE_MIN_TIER['POST /v1/workbench/archive']).toBe('admin')
    expect(ROUTE_MIN_TIER['GET /v1/workbench/sessions']).toBe('admin')
    expect(ROUTE_MIN_TIER['GET /v1/workbench/session']).toBe('admin')
    expect(ROUTE_MIN_TIER['GET /v1/workbench/models']).toBe('admin')
    expect(ROUTE_MIN_TIER['POST /v1/workbench/prepare-continuation']).toBe('admin')
    expect(ROUTE_MIN_TIER['POST /v1/workbench/attachment']).toBe('admin')
    expect(ROUTE_MIN_TIER['GET /v1/workbench/attachment']).toBe('admin')
    expect(ROUTE_MIN_TIER['POST /v1/workbench/discard-attachment']).toBe('admin')
  })

  it('reply/health/memory-read are guest; broadcast/a2a are trusted', () => {
    expect(minTierFor('GET /v1/health')).toBe('guest')
    expect(minTierFor('POST /v1/wechat/reply')).toBe('guest')
    expect(minTierFor('POST /v1/memory/read')).toBe('guest')
    expect(minTierFor('POST /v1/wechat/broadcast')).toBe('trusted')
    expect(minTierFor('GET /v1/a2a/list')).toBe('trusted')
    expect(minTierFor('POST /v1/companion/import-local')).toBe('trusted')
  })

  it('an unlisted route defaults to admin (fail-closed)', () => {
    expect(minTierFor('POST /v1/some/new/route')).toBe('admin')
  })

  it('pair routes require trusted', () => {
    expect(minTierFor('POST /v1/pair/start')).toBe('trusted')
    expect(minTierFor('POST /v1/pair/accept')).toBe('trusted')
  })

  it('串门 requires trusted', () => {
    expect(minTierFor('POST /v1/social/visit')).toBe('trusted')
  })

  it('deleted social routes (P4 seek, 心愿 / 介绍 / 笔友信箱) have no explicit tier (fall to the admin default)', () => {
    expect(ROUTE_MIN_TIER['POST /v1/social/seek/propose']).toBeUndefined()
    expect(ROUTE_MIN_TIER['POST /v1/social/seek']).toBeUndefined()
    for (const gone of ['POST /v1/social/wish', 'GET /v1/social/wishes', 'POST /v1/social/intro/request', 'GET /v1/penpal/letters', 'POST /v1/penpal/letters']) expect((ROUTE_MIN_TIER as Record<string, unknown>)[gone]).toBeUndefined()
  })

  it('故障记录读路由是 trusted,不是 admin(真机验收 2026-07-22:桌面/CLI 的唯一凭据是文件 token)', () => {
    expect(minTierFor('GET /v1/health/incidents')).toBe('trusted')
  })

  it('atelier sharing requires the trusted desktop credential', () => {
    expect(minTierFor('POST /v1/atelier/share')).toBe('trusted')
  })

  it('觅食台 inbound toggle 是 trusted(同上:桌面/CLI 的唯一凭据是文件 token)', () => {
    expect(minTierFor('GET /v1/social/inbound')).toBe('trusted')
    expect(minTierFor('POST /v1/social/inbound')).toBe('trusted')
  })

  it('memory LLM 路由 trusted', () => {
    expect(minTierFor('POST /v1/memory/synthesize')).toBe('trusted')
    // 记忆编辑改的是主人自己的记忆:trusted 那把 file token 别人对话的会话也有 ⇒ admin(经 operator)
    expect(minTierFor('POST /v1/memory/edit')).toBe('admin')
    expect(minTierFor('POST /v1/memory/view')).toBe('admin')
    expect(minTierFor('POST /v1/memory/profile/generate')).toBe('trusted')
  })

  it('reminder routes are guest-reachable (scope enforced in-handler)', () => {
    expect(minTierFor('POST /v1/reminders/schedule')).toBe('guest')
    expect(minTierFor('POST /v1/reminders/cancel')).toBe('guest')
    expect(minTierFor('GET /v1/reminders/list')).toBe('guest')
  })

  it('桌宠 turn 是 trusted;权限拍板两条是 admin(CC 桌宠 Phase B)', () => {
    expect(minTierFor('GET /v1/companion/pet')).toBe('trusted')
    expect(minTierFor('GET /v1/permissions/pending')).toBe('admin')
    expect(minTierFor('POST /v1/permissions/resolve')).toBe('admin')
  })

  it('自改三条是 admin(代表主人发话 / 替主人开卡片 / 读主人的拍板)', () => {
    expect(minTierFor('POST /v1/self-change/notice')).toBe('admin')
    expect(minTierFor('POST /v1/self-change/ask')).toBe('admin')
    expect(minTierFor('GET /v1/self-change/decision')).toBe('admin')
  })

  it('every registered route has an explicit min tier (no accidental default-deny)', () => {
    const deps = { stateDir: '/tmp', daemonPid: 1 } as unknown as InternalApiDeps
    const routes = makeRoutes({ deps, getDelegate: () => null, maybePrefix: (_c, t) => t })
    const missing = Object.keys(routes).filter(k => ROUTE_MIN_TIER[k] === undefined)
    expect(missing, `routes missing from ROUTE_MIN_TIER: ${missing.join(', ')}`).toEqual([])
  })
})
