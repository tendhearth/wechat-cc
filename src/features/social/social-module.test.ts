import { describe, expect, it } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startModules } from '../../daemon/modules/container'
import { socialModule, INERT_SOCIAL } from './social-module'
import type { SocialDeps, SocialWiring } from './wire-social'

function setup(agent: Record<string, unknown>) {
  const stateDir = mkdtempSync(join(tmpdir(), 'social-module-'))
  const logs: string[] = []
  // 只够走到 wireSocial 的便宜模型那一道判断(之前它只解构入参)
  const deps = { stateDir, configuredAgent: agent, log: (_t: string, l: string) => logs.push(l), registry: { getCheapEval: () => undefined } } as unknown as SocialDeps
  return { deps, logs }
}
async function run(s: ReturnType<typeof setup>) {
  const mods = await startModules([socialModule(s.deps)], { log: () => {} })
  return { social: mods.provided<SocialWiring>('social') ?? INERT_SOCIAL, states: Object.fromEntries(mods.status().map(x => [x.name, [x.state, x.error]])), mods }
}

describe('社交模块(第三批 3b 第 3 步):开关就是 social_enabled(连同 social_disclosure_policy)', () => {
  it('social_enabled 没开 / 没写披露策略 ⇒ off;下游拿到 INERT_SOCIAL', async () => {
    for (const agent of [{}, { social_enabled: true }, { social_disclosure_policy: 'p' }]) {
      const r = await run(setup(agent))
      expect(r.social).toBe(INERT_SOCIAL)
      expect(r.states).toEqual({ social: ['off', undefined] })
    }
  })
  it('**开着却没有便宜模型 ⇒ degraded,写明原因**(以前记 off —— off 是「主人关的」,那是假话)', async () => {
    const r = await run(setup({ social_enabled: true, social_disclosure_policy: 'p' }))
    expect(r.social).toBe(INERT_SOCIAL)
    expect(r.states).toEqual({ social: ['degraded', 'no cheap-eval model available from any registered provider'] })
  })
  it('开着、有便宜模型 ⇒ ok:能出门,也给桌宠看得到在不在家', async () => {
    const s = setup({ social_enabled: true, social_disclosure_policy: 'p' })
    const r = await run({ ...s, deps: { ...s.deps, registry: { getCheapEval: () => async () => '' } } as unknown as SocialDeps })
    expect(r.states).toEqual({ social: ['ok', undefined] })
    expect(r.social.social!.activeVisit()).toBe(null)
    expect(await r.social.social!.startVisit('没有这一家')).toEqual({ ok: false, reason: 'unknown_neighbor' })
  })
})
