import { describe, it, expect } from 'vitest'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { makeIdleCheck, ignoredBusyLabel, wireCliUpgrade } from './wire'
import { CLI_SPECS } from '../../domain/cli-upgrade/specs'

describe('CLI upgrade idle gate — never interrupt', () => {
  const base = { anyInFlight: () => false, liveSessionProviders: () => [] as string[], busyLabels: () => [] as string[] }

  it('只当手时默认不自动升级执行者，运行中显式打开或关闭都照配置', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'cc-hand-upgrade-'))
    const { upgrader, lifecycle } = wireCliUpgrade({
      ...base, stateDir, handOnly: true, holdBusy: () => () => {}, log: () => {},
      notify: async () => {}, verify: async () => ({ status: 'skipped', detail: '' }),
    })
    const set = (cli_auto_upgrade: unknown) => writeFileSync(join(stateDir, 'agent-config.json'), JSON.stringify({ cli_auto_upgrade }))
    try {
      expect(upgrader.status().enabled).toBe(false)
      set({ check_hour: 3 })
      expect(upgrader.status()).toMatchObject({ enabled: false, check_hour: 3 })
      set({ enabled: true, per_cli: { codex: { enabled: false } } })
      expect(upgrader.status().enabled).toBe(true)
      expect(upgrader.status().clis.find(c => c.id === 'codex')?.auto).toBe(false)
      // 这台停用的 provider 不自动升级(默认那家写进停用名单不算)
      writeFileSync(join(stateDir, 'agent-config.json'), JSON.stringify({ provider: 'codex', disabled_providers: ['claude', 'codex'], cli_auto_upgrade: { enabled: true } }))
      expect(upgrader.status().clis.filter(c => !c.auto).map(c => c.id)).toEqual(['claude'])
      set({ enabled: false })
      expect(upgrader.status().enabled).toBe(false)
    } finally {
      await lifecycle.stop()
      rmSync(stateDir, { recursive: true, force: true })
    }
  })

  it('idle when nothing runs', () => {
    expect(makeIdleCheck(base)(CLI_SPECS.codex)).toEqual({ idle: true })
  })
  it('any in-flight turn ⇒ not idle', () => {
    expect(makeIdleCheck({ ...base, anyInFlight: () => true })(CLI_SPECS.codex).idle).toBe(false)
  })
  it('a live (cached) session of THIS provider ⇒ not idle; another provider’s session does not block', () => {
    const check = makeIdleCheck({ ...base, liveSessionProviders: () => ['claude'] })
    expect(check(CLI_SPECS.claude).idle).toBe(false)
    expect(check(CLI_SPECS.codex).idle).toBe(true)
  })
  it('busy registry holders block (workbench task, A2A, terminal resume) — except our own token and the request asking us', () => {
    expect(makeIdleCheck({ ...base, busyLabels: () => ['workbench/t1'] })(CLI_SPECS.cursor)).toMatchObject({ idle: false })
    expect(makeIdleCheck({ ...base, busyLabels: () => ['cli-upgrade:codex', 'api:POST /v1/cli/upgrade'] })(CLI_SPECS.cursor)).toEqual({ idle: true })
    expect(ignoredBusyLabel('api:POST /v1/selftest/converse')).toBe(false)
  })
  it('a throwing probe counts as busy (fail safe)', () => {
    expect(makeIdleCheck({ ...base, anyInFlight: () => { throw new Error('x') } })(CLI_SPECS.agy).idle).toBe(false)
  })
})
