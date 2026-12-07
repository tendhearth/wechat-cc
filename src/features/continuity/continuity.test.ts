import { afterEach, describe, expect, it, vi } from 'vitest'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startModules, type ModuleTimers } from '../../daemon/modules/container'
import { createSealedBundleAdapter } from '../../adapters/continuity/sealed-bundle'
import { createDirSyncTarget } from '../../adapters/continuity/sync-target'
import type { ContinuityBundlePort } from '../../ports/continuity'
import type { ContinuityRemotePointer, ContinuitySyncTargetPort } from '../../ports/continuity-sync'
import { writeHubHaState } from '../../lib/hub-ha-state'
import {
  PENDING_CONTINUITY_RESTORE_FILE,
  applyPendingContinuityRestore,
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

describe('promotion: stageLatestForPromotion → applyPendingContinuityRestore', () => {
  const b64 = (k: Uint8Array) => Buffer.from(k).toString('base64url')

  /** A primary that published `epoch`, and a standby configured for the same cluster with the same key on disk. */
  async function cluster(opts: { epoch?: number; standbyKey?: Uint8Array } = {}) {
    const masterKey = key()
    const remote = tmp('continuity-remote-')
    const primary = seedStateDir('主机的记忆')
    writeFileSync(join(primary, 'agent-config.json'), JSON.stringify({
      provider: 'codex', hub_ha: { role: 'primary', initialEpoch: 1 }, yi_hub_relay: true,
      continuity_sync: { clusterId: 'home', target: { kind: 'dir', dirPath: remote } },
    }))
    const pub = createContinuityService({ stateDir: primary, clusterId: 'home', masterKey, syncTarget: createDirSyncTarget(remote), bundle: createSealedBundleAdapter() })
    const ptr = await pub.syncOnce({ epoch: opts.epoch ?? 2 })

    const standby = seedStateDir('备机原来的记忆')
    const standbyCfg = {
      provider: 'claude', hub_ha: { role: 'standby', initialEpoch: 1 },
      continuity_sync: { clusterId: 'home', target: { kind: 'dir', dirPath: remote } },
    }
    writeFileSync(join(standby, 'agent-config.json'), JSON.stringify(standbyCfg))
    writeFileSync(join(standby, 'continuity.key'), b64(opts.standbyKey ?? masterKey))
    const svc = createContinuityService({
      stateDir: standby, clusterId: 'home', masterKey: opts.standbyKey ?? masterKey, syncTarget: createDirSyncTarget(remote),
      bundle: createSealedBundleAdapter(), initiallyPublishing: false,
    })
    return { masterKey, remote, primary, standby, standbyCfg, svc, ptr }
  }
  const pendingOf = (dir: string) => join(dir, PENDING_CONTINUITY_RESTORE_FILE)

  it('exports the pending file name', () => {
    expect(PENDING_CONTINUITY_RESTORE_FILE).toBe('continuity-pending-restore.wcc-bundle')
  })

  it('happy path: stages the verified bundle (byte-exact, 0600) without touching state; boot applies it and keeps hub_ha', async () => {
    const c = await cluster()
    expect(c.svc.hasPendingRestore()).toBe(false)
    const staged = await c.svc.stageLatestForPromotion(3)
    expect(staged).toEqual(c.ptr)
    expect(c.svc.hasPendingRestore()).toBe(true)
    expect(readFileSync(pendingOf(c.standby)).equals(readFileSync(join(c.remote, 'home', 'epoch-2.wcc-bundle')))).toBe(true)
    if (process.platform !== 'win32') expect(statSync(pendingOf(c.standby)).mode & 0o777).toBe(0o600)
    // staging is not restoring: the running daemon's state is untouched
    expect(readFileSync(join(c.standby, 'memory', 'chat1', 'profile.md'), 'utf8')).toBe('备机原来的记忆')
    expect(existsSync(join(c.standby, 'continuity-epoch.json'))).toBe(false)

    const logs: string[] = []
    expect(await applyPendingContinuityRestore(c.standby, (tag, line) => logs.push(`${tag} ${line}`))).toBe(true)
    expect(existsSync(pendingOf(c.standby))).toBe(false)
    expect(c.svc.hasPendingRestore()).toBe(false)
    expect(logs).toEqual(['CONTINUITY applied staged snapshot (epoch 2) before opening db'])
    expect(readFileSync(join(c.standby, 'memory', 'chat1', 'profile.md'), 'utf8')).toBe('主机的记忆')
    expect(JSON.parse(readFileSync(join(c.standby, 'continuity-epoch.json'), 'utf8'))).toMatchObject({ clusterId: 'home', epoch: 2 })
    const cfg = JSON.parse(readFileSync(join(c.standby, 'agent-config.json'), 'utf8'))
    expect(cfg.hub_ha).toEqual(c.standbyCfg.hub_ha)                 // machine-local: the standby's own
    expect(cfg.continuity_sync).toEqual(c.standbyCfg.continuity_sync)
    expect(cfg.provider).toBe('codex')                              // cluster-shared: the primary's
    expect(cfg.yi_hub_relay).toBe(true)
    // a second boot has nothing to apply
    expect(await applyPendingContinuityRestore(c.standby)).toBe(false)
  })

  it('nothing published ⇒ null, nothing staged', async () => {
    const dir = seedStateDir('x')
    const svc = createContinuityService({ stateDir: dir, clusterId: 'home', masterKey: key(), syncTarget: createDirSyncTarget(tmp('continuity-remote-')), bundle: createSealedBundleAdapter() })
    expect(await svc.stageLatestForPromotion(2)).toBeNull()
    expect(svc.hasPendingRestore()).toBe(false)
  })

  /** Untrusted storage that hands back whatever pointer + bytes it likes (the dir target would catch size/sha itself). */
  function lyingTarget(pointer: ContinuityRemotePointer, bytes: Uint8Array): ContinuitySyncTargetPort {
    return { putBundle: async () => { throw new Error('read-only') }, getLatestBundle: async () => ({ pointer, bundleBytes: bytes }) }
  }
  function standbyWith(c: Awaited<ReturnType<typeof cluster>>, target: ContinuitySyncTargetPort): ContinuityService {
    return createContinuityService({ stateDir: c.standby, clusterId: 'home', masterKey: c.masterKey, syncTarget: target, bundle: createSealedBundleAdapter(), initiallyPublishing: false })
  }

  it('throws on a corrupt bundle; nothing staged', async () => {
    const c = await cluster()
    const svc = standbyWith(c, lyingTarget(c.ptr, new TextEncoder().encode('{"header":"garbage"}')))
    await expect(svc.stageLatestForPromotion(3)).rejects.toThrow(/corrupt_bundle/)
    expect(svc.hasPendingRestore()).toBe(false)
  })

  it('throws when the sync target itself rejects the bundle (size / sha mismatch); nothing staged', async () => {
    const c = await cluster()
    writeFileSync(join(c.remote, 'home', 'epoch-2.wcc-bundle'), '{"header":"garbage"}')
    await expect(c.svc.stageLatestForPromotion(3)).rejects.toThrow(/pointer says/)
    expect(c.svc.hasPendingRestore()).toBe(false)
  })

  it('throws under the wrong key (auth_failed); nothing staged', async () => {
    const c = await cluster({ standbyKey: key() })
    await expect(c.svc.stageLatestForPromotion(3)).rejects.toThrow(/auth_failed/)
    expect(c.svc.hasPendingRestore()).toBe(false)
  })

  it('throws on an epoch regression against local state; nothing staged', async () => {
    const c = await cluster({ epoch: 2 })
    writeFileSync(join(c.standby, 'continuity-epoch.json'), JSON.stringify({ clusterId: 'home', epoch: 5 }))
    await expect(c.svc.stageLatestForPromotion(6)).rejects.toThrow(/roll back/)
    expect(c.svc.hasPendingRestore()).toBe(false)
  })

  it('throws when the local epoch record is unreadable (epochAllowed false)', async () => {
    const c = await cluster()
    writeFileSync(join(c.standby, 'continuity-epoch.json'), '{not json')
    await expect(c.svc.stageLatestForPromotion(3)).rejects.toThrow(/roll back/)
    expect(c.svc.hasPendingRestore()).toBe(false)
  })

  it('throws when the pointer and the bundle disagree (another epoch / cluster grafted in)', async () => {
    const c = await cluster({ epoch: 2 })
    const bytes = new Uint8Array(readFileSync(join(c.remote, 'home', 'epoch-2.wcc-bundle')))
    const wrongEpoch = standbyWith(c, lyingTarget({ ...c.ptr, epoch: 3, key: 'home/epoch-3.wcc-bundle' }, bytes))
    await expect(wrongEpoch.stageLatestForPromotion(4)).rejects.toThrow(/bundle is home@2, pointer says home@3/)
    const wrongCluster = createContinuityService({ stateDir: c.standby, clusterId: 'work', masterKey: c.masterKey, syncTarget: lyingTarget({ ...c.ptr, clusterId: 'work' }, bytes), bundle: createSealedBundleAdapter() })
    await expect(wrongCluster.stageLatestForPromotion(3)).rejects.toThrow(/bundle is home@2, pointer says work@2/)
    expect(existsSync(join(c.standby, PENDING_CONTINUITY_RESTORE_FILE))).toBe(false)
  })

  it('throws when the latest snapshot is newer than the epoch being promoted to; refuses a bogus nextEpoch', async () => {
    const c = await cluster({ epoch: 5 })
    await expect(c.svc.stageLatestForPromotion(4)).rejects.toThrow(/another Hub already took over/)
    await expect(c.svc.stageLatestForPromotion(0)).rejects.toThrow(RangeError)
    expect(c.svc.hasPendingRestore()).toBe(false)
    expect(await c.svc.stageLatestForPromotion()).toEqual(c.ptr)   // no nextEpoch ⇒ no promotion-epoch check
  })

  it('a failed stage does not wedge the queue', async () => {
    const c = await cluster({ standbyKey: key() })
    await expect(c.svc.stageLatestForPromotion(3)).rejects.toThrow()
    expect(await c.svc.pullAndRestoreLatest()).toMatchObject({ result: { ok: false, error: 'auth_failed' } })
  })

  it('applyPendingContinuityRestore: no master key ⇒ throws, pending kept', async () => {
    const c = await cluster()
    await c.svc.stageLatestForPromotion(3)
    rmSync(join(c.standby, 'continuity.key'))
    await expect(applyPendingContinuityRestore(c.standby)).rejects.toThrow(/no master key/)
    expect(existsSync(pendingOf(c.standby))).toBe(true)
    expect(readFileSync(join(c.standby, 'memory', 'chat1', 'profile.md'), 'utf8')).toBe('备机原来的记忆')
  })

  it('applyPendingContinuityRestore: an unappliable staged bundle ⇒ throws, pending kept, state untouched', async () => {
    const c = await cluster()
    await c.svc.stageLatestForPromotion(3)
    writeFileSync(join(c.standby, 'continuity.key'), b64(key()))
    await expect(applyPendingContinuityRestore(c.standby)).rejects.toThrow('continuity: failed to apply staged restore: auth_failed')
    expect(existsSync(pendingOf(c.standby))).toBe(true)
    expect(readFileSync(join(c.standby, 'memory', 'chat1', 'profile.md'), 'utf8')).toBe('备机原来的记忆')
  })

  it('applyPendingContinuityRestore honours continuity_sync.keyFile', async () => {
    const c = await cluster()
    await c.svc.stageLatestForPromotion(3)
    const keyText = readFileSync(join(c.standby, 'continuity.key'), 'utf8')
    rmSync(join(c.standby, 'continuity.key'))
    writeFileSync(join(c.standby, 'elsewhere.key'), keyText)
    writeFileSync(join(c.standby, 'agent-config.json'), JSON.stringify({ ...c.standbyCfg, continuity_sync: { ...c.standbyCfg.continuity_sync, keyFile: 'elsewhere.key' } }))
    expect(await applyPendingContinuityRestore(c.standby)).toBe(true)
  })
})

describe('epoch source: setEpochSource + Hub HA fallback', () => {
  function svcFor(dir: string) {
    return createContinuityService({ stateDir: dir, clusterId: 'c', masterKey: key(), syncTarget: createDirSyncTarget(tmp('continuity-remote-')), bundle: createSealedBundleAdapter() })
  }
  const hubState = (ownedEpoch: number) => ({ v: 1 as const, ownedEpoch, role: 'primary' as const, wechatPromoted: false, updatedAt: '2026-12-06T00:00:00Z' })

  it('falls back to the persisted Hub HA owned epoch when it is the highest', async () => {
    const dir = seedStateDir('x')
    writeHubHaState(dir, hubState(7))
    expect((await svcFor(dir).syncOnce()).epoch).toBe(7)
  })

  it('falls back to the configured hub_ha.initialEpoch when it is the highest', async () => {
    const dir = seedStateDir('x')
    writeHubHaState(dir, hubState(3))
    writeFileSync(join(dir, 'agent-config.json'), JSON.stringify({ provider: 'claude', hub_ha: { role: 'standby', initialEpoch: 9 } }))
    expect((await svcFor(dir).syncOnce()).epoch).toBe(9)
  })

  it('the local continuity epoch still wins when it is the highest; a corrupt hub-ha-state counts as 0', async () => {
    const dir = seedStateDir('x')
    writeFileSync(join(dir, 'continuity-epoch.json'), JSON.stringify({ clusterId: 'c', epoch: 11 }))
    writeFileSync(join(dir, 'hub-ha-state.json'), '{broken')
    writeFileSync(join(dir, 'agent-config.json'), JSON.stringify({ provider: 'claude', hub_ha: { role: 'primary', initialEpoch: 4 } }))
    expect((await svcFor(dir).syncOnce()).epoch).toBe(11)
  })

  it('after a staged promotion is applied, the next publish moves to the Hub epoch, not the restored snapshot epoch', async () => {
    const dir = seedStateDir('x')
    writeFileSync(join(dir, 'continuity-epoch.json'), JSON.stringify({ clusterId: 'c', epoch: 2 }))
    writeHubHaState(dir, hubState(3))
    expect((await svcFor(dir).syncOnce()).epoch).toBe(3)
  })

  it('setEpochSource replaces the source for later syncs (default and injected alike)', async () => {
    const dir = seedStateDir('x')
    const svc = svcFor(dir)
    expect((await svc.syncOnce()).epoch).toBe(1)
    svc.setEpochSource(() => 12)
    expect((await svc.syncOnce()).epoch).toBe(12)
    const injected = createContinuityService({ stateDir: dir, clusterId: 'c', masterKey: key(), syncTarget: createDirSyncTarget(tmp('continuity-remote-')), bundle: createSealedBundleAdapter(), currentEpoch: () => 5 })
    injected.setEpochSource(() => 6)
    expect((await injected.syncOnce()).epoch).toBe(6)
    svc.setEpochSource(() => 0)
    await expect(svc.syncOnce()).rejects.toThrow(/invalid epoch 0/)
  })
})
