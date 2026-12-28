// src/features/social/routes.test.ts
// 社交模块自己挂的路由(架构终态 A5):处理器拿到的 `social` 一定接上了 ——
// 「没接 ⇒ 503」归路由层的模块门(daemon/internal-api/module-gate.test.ts)。
import { describe, it, expect } from 'vitest'
import { socialRoutes as routes, type SocialRoutesDeps } from './routes'
import { minTierFor } from '../../daemon/internal-api/route-tiers'

const qs = () => new URLSearchParams()
const socialRoutes = (social: unknown) => routes({ social } as SocialRoutesDeps)

describe('POST /v1/social/visit', () => {
  it('POST /v1/social/visit 起跑就回,不等两三分钟', async () => {
    let called: string | undefined = 'unset'
    const r0 = socialRoutes({ startVisit: async (t?: string) => { called = t; await new Promise(r => setTimeout(r, 50)); return { ok: true, id: 'v', channel: 'c' } } })
    const t0 = Date.now()
    const r = await r0['POST /v1/social/visit']!(qs(), { target: '阿柚' })
    expect(Date.now() - t0).toBeLessThan(40)
    expect(r.body).toEqual({ ok: true, started: true })
    expect(called).toBe('阿柚')
    expect((await r0['POST /v1/social/visit']!(qs(), { target: 42 })).status).toBe(400)
  })
  it('tier 是 trusted;笔友 / 心愿 / 介绍的路由不在了', () => {
    expect(minTierFor('POST /v1/social/visit')).toBe('trusted')
    expect(Object.keys(socialRoutes({}))).toEqual(['POST /v1/social/visit'])
  })
})
