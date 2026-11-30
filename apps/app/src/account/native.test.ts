import { afterEach, expect, it, vi } from 'vitest'

const extra = vi.hoisted(() => ({} as { e2eBuild?: boolean; accountEnabled?: boolean }))
vi.mock('expo-constants', () => ({ default: { expoConfig: { extra } } }))
vi.mock('expo-secure-store', () => ({ AFTER_FIRST_UNLOCK: 'after-first-unlock' }))

afterEach(() => {
  delete extra.e2eBuild
  delete extra.accountEnabled
  vi.unstubAllGlobals()
})

it.each(['development', 'e2e'])('%s test-account access cannot initialize the multi-computer catalog without explicit opt-in', async build => {
  vi.resetModules()
  vi.stubGlobal('__DEV__', build === 'development')
  extra.e2eBuild = build === 'e2e'
  const account = await import('./native')
  expect(account.ACCOUNT_TEST_BUILD).toBe(true)
  expect(account.ACCOUNT_SURFACE_ENABLED).toBe(true)
  expect(account.ACCOUNT_ENABLED).toBe(false)
  expect((await import('../net/secure-store')).computerPairings).toBeUndefined()
  vi.resetModules()
  extra.accountEnabled = true
  expect((await import('../net/secure-store')).computerPairings).toBeDefined()
})
