import { afterEach, describe, expect, it, vi } from 'vitest'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startModules, type ModuleTimers } from '../../daemon/modules/container'
import { createSealedBundleAdapter } from '../../adapters/continuity/sealed-bundle'
import { createDirSyncTarget } from '../../adapters/continuity/sync-target'
import type { ContinuityBundlePort } from '../../ports/continuity'
import {
  continuityFeature,
  createContinuityService,
  isContinuitySyncConfigured,
  loadContinuityMasterKey,
  readContinuitySyncConfig,
  syncIntervalMs,
  type ContinuityService,
  type ContinuitySyncConfig,
} from './index'

const temps: string[] = []
function tmp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix))
  temps.push(d)
  return d
}
afterEach(() => {
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true })
  delete process.env.WECHAT_CONTINUITY_KEY
})

function seedStateDir(note: string): string {
  const dir = tmp('continuity-feat-')
  mkdirSync(join(dir, 'memory', 'chat1'), { recursive: true })
  writeFileSync(join(dir, 'memory', 'chat1', 'profile.md'), note)
  writeFileSync(join(dir, 'agent-config.json'), '{"provider":"claude"}')
  return dir
}

/** The real sealed-bundle adapter, recording the temp paths the service hands it. */
function recordingBundle(): ContinuityBundlePort & { paths: string[] } {
  const real = createSealedBundleAdapter()
  const paths: string[] = []
  return {
    paths,
    exportSealedBundle: async (o) => { paths.push(o.outPath); return real.exportSealedBundle(o) },
    inspectSealedBundle: async (o) => { paths.push(o.bundlePath); return real.inspectSealedBundle(o) },
    restoreSealedBundle: async (o) => { paths.push(o.bundlePath); return real.restoreSealedBundle(o) },
  }
}

const key = () => new Uint8Array(randomBytes(32))

describe('continuity service (real sealed bundle + dir target)', () => {
  it('syncOnce seals and pushes; another computer pulls and restores it; temp files are cleaned up', async () => {
    const masterKey = key()
    const remote = tmp('continuity-remote-')
    const src = seedStateDir('原机的记忆')
    const bundle = recordingBundle()
    const svc = createContinuityService({ stateDir: src, clusterId: 'home', masterKey, syncTarget: createDirSyncTarget(remote), bundle, sourceComputerId: 'mac-a' })

    const ptr = await svc.syncOnce({ epoch: 2 })
    expect(ptr).toMatchObject({ clusterId: 'home', epoch: 2, key: 'home/epoch-2.wcc-bundle' })
    expect(existsSync(join(remote, 'home', 'epoch-2.wcc-bundle'))).toBe(true)
    expect(svc.lastSync()).toMatchObject({ ok: true, pointer: ptr })

    const dst = seedStateDir('新机原来的东西')
    const bundle2 = recordingBundle()
    const svc2 = createContinuityService({ stateDir: dst, clusterId: 'home', masterKey, syncTarget: createDirSyncTarget(remote), bundle: bundle2, initiallyPublishing: false })
    const pulled = await svc2.pullAndRestoreLatest({ daemonRunning: () => false })
    expect(pulled?.pointer).toEqual(ptr)
    expect(pulled?.result.ok).toBe(true)
    expect(readFileSync(join(dst, 'memory', 'chat1', 'profile.md'), 'utf8')).toBe('原机的记忆')
    expect(JSON.parse(readFileSync(join(dst, 'continuity-epoch.json'), 'utf8'))).toMatchObject({ clusterId: 'home', epoch: 2 })

    expect(bundle.paths.length).toBeGreaterThan(0)
    expect(bundle2.paths.length).toBeGreaterThan(0)
    for (const p of [...bundle.paths, ...bundle2.paths]) expect(existsSync(p)).toBe(false)
  })

  it('epoch defaults to the local continuity epoch (≥ 1), or the injected Hub epoch', async () => {
    const remote = tmp('continuity-remote-')
    const src = seedStateDir('x')
    const svc = createContinuityService({ stateDir: src, clusterId: 'c', masterKey: key(), syncTarget: createDirSyncTarget(remote), bundle: createSealedBundleAdapter() })
    expect((await svc.syncOnce()).epoch).toBe(1)
    writeFileSync(join(src, 'continuity-epoch.json'), JSON.stringify({ clusterId: 'c', epoch: 4 }))
    expect((await svc.syncOnce()).epoch).toBe(4)
    const hub = createContinuityService({ stateDir: src, clusterId: 'c', masterKey: key(), syncTarget: createDirSyncTarget(remote), bundle: createSealedBundleAdapter(), currentEpoch: () => 9 })
    expect((await hub.syncOnce()).epoch).toBe(9)
  })

  it('publishing disabled (standby / fenced) ⇒ syncOnce refuses and nothing is written', async () => {
    const remote = tmp('continuity-remote-')
    const svc = createContinuityService({ stateDir: seedStateDir('x'), clusterId: 'c', masterKey: key(), syncTarget: createDirSyncTarget(remote), bundle: createSealedBundleAdapter() })
    svc.setPublishingEnabled(false)
    expect(svc.publishingEnabled()).toBe(false)
    await expect(svc.syncOnce({ epoch: 1 })).rejects.toThrow(/publishing is disabled/)
    expect(existsSync(join(remote, 'c'))).toBe(false)
    svc.setPublishingEnabled(true)
    await svc.syncOnce({ epoch: 1 })
    expect(existsSync(join(remote, 'c', 'latest.json'))).toBe(true)
  })

  it('pull: nothing published ⇒ null; a bundle from another cluster under this pointer ⇒ refused, state untouched', async () => {
    const masterKey = key()
    const remote = tmp('continuity-remote-')
    const dst = seedStateDir('不要动我')
    const svc = createContinuityService({ stateDir: dst, clusterId: 'home', masterKey, syncTarget: createDirSyncTarget(remote), bundle: createSealedBundleAdapter() })
    expect(await svc.pullAndRestoreLatest()).toBeNull()

    // publish as cluster "other", then graft its bundle under home's pointer
    const other = createContinuityService({ stateDir: seedStateDir('别的集群'), clusterId: 'other', masterKey, syncTarget: createDirSyncTarget(remote), bundle: createSealedBundleAdapter() })
    const p = await other.syncOnce({ epoch: 1 })
    mkdirSync(join(remote, 'home'), { recursive: true })
    writeFileSync(join(remote, 'home', 'epoch-1.wcc-bundle'), readFileSync(join(remote, 'other', 'epoch-1.wcc-bundle')))
    writeFileSync(join(remote, 'home', 'latest.json'), JSON.stringify({ ...p, clusterId: 'home', key: 'home/epoch-1.wcc-bundle' }))
    const r = await svc.pullAndRestoreLatest()
    expect(r?.result).toMatchObject({ ok: false, error: 'corrupt_bundle' })
    expect(readFileSync(join(dst, 'memory', 'chat1', 'profile.md'), 'utf8')).toBe('不要动我')
  })

  it('pull respects daemonRunning', async () => {
    const masterKey = key()
    const remote = tmp('continuity-remote-')
    await createContinuityService({ stateDir: seedStateDir('a'), clusterId: 'c', masterKey, syncTarget: createDirSyncTarget(remote), bundle: createSealedBundleAdapter() }).syncOnce({ epoch: 1 })
    const svc = createContinuityService({ stateDir: seedStateDir('b'), clusterId: 'c', masterKey, syncTarget: createDirSyncTarget(remote), bundle: createSealedBundleAdapter() })
    expect((await svc.pullAndRestoreLatest({ daemonRunning: () => true }))?.result).toEqual({ ok: false, error: 'daemon_running' })
  })
})

describe('config + master key', () => {
  const dirTarget: ContinuitySyncConfig = { clusterId: 'home', target: { kind: 'dir', dirPath: 'remote' } }

  it('isContinuitySyncConfigured / readContinuitySyncConfig read agent-config.json; a malformed block counts as absent', () => {
    const dir = tmp('continuity-cfg-')
    expect(isContinuitySyncConfigured(dir)).toBe(false)
    writeFileSync(join(dir, 'agent-config.json'), JSON.stringify({ provider: 'claude', continuity_sync: dirTarget }))
    expect(isContinuitySyncConfigured(dir)).toBe(true)
    expect(readContinuitySyncConfig(dir)).toEqual(dirTarget)
    writeFileSync(join(dir, 'agent-config.json'), JSON.stringify({ provider: 'claude', continuity_sync: { clusterId: '../x', target: { kind: 'dir', dirPath: 'r' } } }))
    expect(isContinuitySyncConfigured(dir)).toBe(false)
    writeFileSync(join(dir, 'agent-config.json'), JSON.stringify({ provider: 'claude', continuity_sync: { clusterId: 'r2', target: { kind: 's3', endpoint: 'https://acc.r2.cloudflarestorage.com', bucket: 'b', accessKeyId: 'a', secretAccessKey: 's' } } }))
    expect(readContinuitySyncConfig(dir)?.target.kind).toBe('s3')
  })

  it('loadContinuityMasterKey: keyFile > <stateDir>/continuity.key > $WECHAT_CONTINUITY_KEY; malformed throws', () => {
    const dir = tmp('continuity-key-')
    expect(loadContinuityMasterKey(dir)).toBeNull()
    const envKey = key()
    process.env.WECHAT_CONTINUITY_KEY = Buffer.from(envKey).toString('base64url')
    expect(loadContinuityMasterKey(dir)).toEqual(envKey)
    const localKey = key()
    writeFileSync(join(dir, 'continuity.key'), Buffer.from(localKey).toString('base64url') + '\n')
    expect(loadContinuityMasterKey(dir)).toEqual(localKey)
    const fileKey = key()
    writeFileSync(join(dir, 'other.key'), Buffer.from(fileKey).toString('base64url'))
    expect(loadContinuityMasterKey(dir, 'other.key')).toEqual(fileKey)
    expect(loadContinuityMasterKey(dir, join(dir, 'other.key'))).toEqual(fileKey)
    expect(() => loadContinuityMasterKey(dir, 'missing.key')).toThrow()
    writeFileSync(join(dir, 'short.key'), Buffer.from(randomBytes(16)).toString('base64url'))
    expect(() => loadContinuityMasterKey(dir, 'short.key')).toThrow(/32-byte/)
  })

  it('syncIntervalMs: 60 min fallback, ≥ 1 min, capped at 0x7fffffff', () => {
    expect(syncIntervalMs(undefined)).toBe(3_600_000)
    expect(syncIntervalMs(15)).toBe(900_000)
    expect(syncIntervalMs(0.01)).toBe(60_000)
    expect(syncIntervalMs(1e9)).toBe(0x7fffffff)
    expect(syncIntervalMs(Number.NaN)).toBe(3_600_000)
  })
})

describe('continuityFeature (DaemonModule)', () => {
  function fakeTimers() {
    const ticks: Array<{ fn: () => void; ms: number; cleared: boolean }> = []
    const timers: ModuleTimers = {
      setInterval: (fn, ms) => { ticks.push({ fn, ms, cleared: false }); return ticks.length - 1 },
      clearInterval: (h) => { ticks[h as number]!.cleared = true },
    }
    return { ticks, timers }
  }

  it('not configured ⇒ off', async () => {
    const mods = await startModules([continuityFeature({ stateDir: tmp('continuity-off-') })], { log: () => {} })
    expect(mods.status().find(s => s.name === 'continuity')?.state).toBe('off')
    await mods.stopAll()
  })

  it('configured but no master key ⇒ degraded (optional), not a boot failure', async () => {
    const dir = seedStateDir('x')
    writeFileSync(join(dir, 'agent-config.json'), JSON.stringify({ provider: 'claude', continuity_sync: { clusterId: 'home', target: { kind: 'dir', dirPath: 'remote' } } }))
    const mods = await startModules([continuityFeature({ stateDir: dir })], { log: () => {} })
    const st = mods.status().find(s => s.name === 'continuity')
    expect(st?.state).toBe('degraded')
    expect(st?.error).toMatch(/no master key/)
    await mods.stopAll()
  })

  it('registers ctx.interval("periodic-sync") from config; the tick pushes, skips while not publishing; stop clears it', async () => {
    const dir = seedStateDir('x')
    writeFileSync(join(dir, 'continuity.key'), Buffer.from(key()).toString('base64url'))
    writeFileSync(join(dir, 'agent-config.json'), JSON.stringify({ provider: 'claude', continuity_sync: { clusterId: 'home', intervalMinutes: 30, target: { kind: 'dir', dirPath: 'remote' } } }))
    const { ticks, timers } = fakeTimers()
    const logs: string[] = []
    const mods = await startModules([continuityFeature({ stateDir: dir })], { log: (_t, l) => logs.push(l), timers })
    expect(mods.status().find(s => s.name === 'continuity')?.state).toBe('ok')
    expect(ticks).toHaveLength(1)
    expect(ticks[0]!.ms).toBe(30 * 60_000)
    const svc = mods.provided<ContinuityService>('continuity')!

    svc.setPublishingEnabled(false)
    ticks[0]!.fn()
    await new Promise(r => setTimeout(r, 20))
    expect(svc.lastSync()).toBeNull()
    expect(existsSync(join(dir, 'remote', 'home'))).toBe(false)

    svc.setPublishingEnabled(true)
    ticks[0]!.fn()
    await vi.waitFor(() => expect(svc.lastSync()?.ok).toBe(true), { timeout: 10_000 })
    expect(existsSync(join(dir, 'remote', 'home', 'epoch-1.wcc-bundle'))).toBe(true)
    await vi.waitFor(() => expect(logs.some(l => l.includes('pushed home/epoch-1.wcc-bundle'))).toBe(true))

    await mods.stopAll()
    expect(ticks[0]!.cleared).toBe(true)
  })

  it('a failing periodic push is logged, not thrown', async () => {
    const dir = seedStateDir('x')
    const { ticks, timers } = fakeTimers()
    const logs: string[] = []
    const syncTarget = { putBundle: async () => { throw new Error('bucket on fire') }, getLatestBundle: async () => null }
    const mods = await startModules([continuityFeature({ stateDir: dir, config: { clusterId: 'c', target: { kind: 'dir', dirPath: 'r' } }, masterKey: key(), syncTarget })], { log: (_t, l) => logs.push(l), timers })
    ticks[0]!.fn()
    await vi.waitFor(() => expect(logs.some(l => l.includes('periodic sync failed: bucket on fire'))).toBe(true), { timeout: 10_000 })
    expect(mods.provided<ContinuityService>('continuity')!.lastSync()).toMatchObject({ ok: false, error: 'bucket on fire' })
    await mods.stopAll()
  })
})
