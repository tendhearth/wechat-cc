/**
 * The continuity service: seal this computer's state → push it to the sync target, and the reverse
 * (pull the latest sealed bundle → restore it). Calls are serialized: a periodic push and a manual
 * pull never interleave. Publishing can be switched off (standby / fenced Hub): a computer that is
 * not the primary must never overwrite the cluster's latest snapshot with its stale state.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadAgentConfig } from '../../lib/agent-config'
import { readHubHaState } from '../../lib/hub-ha-state'
import { writeFileAtomic } from '../../lib/json-file'
import { readJsonFile } from '../../lib/read-json-file'
import { PENDING_CONTINUITY_RESTORE_FILE } from '../../lib/startup-check'
import { CONTINUITY_EPOCH_FILENAME } from '../../adapters/continuity/sealed-bundle'
import type { ContinuityBundlePort, RestoreSealedBundleResult } from '../../ports/continuity'
import type { ContinuityRemotePointer, ContinuitySyncTargetPort } from '../../ports/continuity-sync'

export interface ContinuityServiceDeps {
  stateDir: string
  clusterId: string
  masterKey: Uint8Array
  syncTarget: ContinuitySyncTargetPort
  bundle: ContinuityBundlePort
  /** Recorded in the manifest. Default: hostname(). */
  sourceComputerId?: string
  includeClusterIdentity?: boolean
  /**
   * Epoch to publish at when syncOnce isn't given one. Default: the highest of the local continuity-epoch.json, the
   * persisted Hub HA owned epoch (hub-ha-state.json) and the configured hub_ha.initialEpoch — at least 1.
   */
  currentEpoch?: () => number
  /** Default true. */
  initiallyPublishing?: boolean
  now?: () => Date
}

export interface PullAndRestoreResult {
  pointer: ContinuityRemotePointer
  result: RestoreSealedBundleResult
}

export interface ContinuityLastSync {
  at: string
  ok: boolean
  pointer?: ContinuityRemotePointer
  error?: string
}

/**
 * A sealed bundle staged for restore at the next boot, before the db is opened (a running daemon holds the db and
 * can't restore over itself). Written by {@link ContinuityService.stageLatestForPromotion}, consumed by
 * applyPendingContinuityRestore.
 */
export { PENDING_CONTINUITY_RESTORE_FILE }

export interface ContinuityService {
  readonly clusterId: string
  /** Seal now and push. Throws when publishing is disabled or the push fails. */
  syncOnce(opts?: { epoch?: number }): Promise<ContinuityRemotePointer>
  /** Download the latest bundle and restore it. null ⇒ nothing was ever published for this cluster. */
  pullAndRestoreLatest(opts?: { daemonRunning?: () => boolean; force?: boolean }): Promise<PullAndRestoreResult | null>
  setPublishingEnabled(enabled: boolean): void
  publishingEnabled(): boolean
  lastSync(): ContinuityLastSync | null
  /** Replace the epoch source syncOnce publishes at (e.g. the live Hub HA epoch, once promotion owns a new one). */
  setEpochSource(fn: () => number): void
  /**
   * Promotion, step 1 (the daemon is running, so nothing is restored yet): download the latest bundle, verify it is
   * this cluster's, decrypts under our key, and may be restored here without an epoch rollback — then stage it as
   * <stateDir>/{@link PENDING_CONTINUITY_RESTORE_FILE} for applyPendingContinuityRestore on the next boot.
   * `nextEpoch` (the epoch this Hub is about to own) additionally refuses a snapshot from a *newer* epoch: another
   * Hub got there first. null ⇒ nothing was ever published. Any verification failure throws; nothing is staged.
   */
  stageLatestForPromotion(nextEpoch?: number): Promise<ContinuityRemotePointer | null>
  /** True while a staged bundle waits to be applied at the next boot. */
  hasPendingRestore(): boolean
}

/** The Hub HA epoch this computer has owned (hub-ha-state.json) or was configured with; 0 if neither / unreadable. */
function hubHaEpoch(stateDir: string): number {
  const read = readHubHaState(stateDir)
  const persisted = read.ok && read.state ? read.state.ownedEpoch : 0
  const configured = loadAgentConfig(stateDir).hub_ha?.initialEpoch ?? 0
  return Math.max(persisted, configured)
}

/** Local epoch of this state dir (what the last restore recorded); 1 if never restored. Unreadable ⇒ throws. */
export function localContinuityEpoch(stateDir: string): number {
  const p = join(stateDir, CONTINUITY_EPOCH_FILENAME)
  if (!existsSync(p)) return 1
  const raw = readJsonFile<unknown>(p)
  const epoch = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>).epoch : undefined
  if (typeof epoch !== 'number' || !Number.isSafeInteger(epoch) || epoch < 0) throw new Error(`continuity: ${CONTINUITY_EPOCH_FILENAME} has no valid epoch`)
  return Math.max(1, epoch)
}

const errMsg = (err: unknown): string => (err instanceof Error ? err.message : String(err))

export function createContinuityService(d: ContinuityServiceDeps): ContinuityService {
  const clock = d.now ?? (() => new Date())
  let epochSource: () => number = d.currentEpoch
    ?? (() => Math.max(1, localContinuityEpoch(d.stateDir), hubHaEpoch(d.stateDir)))
  let publishing = d.initiallyPublishing !== false
  let last: ContinuityLastSync | null = null
  let queue: Promise<unknown> = Promise.resolve()

  function serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = queue.then(fn, fn)
    queue = run.catch(() => undefined)
    return run
  }

  async function sealAndPush(epoch: number): Promise<ContinuityRemotePointer> {
    const now = clock()
    const work = mkdtempSync(join(tmpdir(), 'wcc-continuity-sync-'))
    try {
      const outPath = join(work, 'snapshot.wcc-bundle')
      await d.bundle.exportSealedBundle({
        stateDir: d.stateDir, outPath, masterKey: d.masterKey, clusterId: d.clusterId,
        sourceComputerId: d.sourceComputerId ?? hostname(), epoch,
        includeClusterIdentity: d.includeClusterIdentity === true, now,
      })
      const bundleBytes = new Uint8Array(readFileSync(outPath))
      return await d.syncTarget.putBundle({ clusterId: d.clusterId, epoch, bundleBytes, now })
    } finally {
      rmSync(work, { recursive: true, force: true })
    }
  }

  return {
    clusterId: d.clusterId,
    syncOnce(opts = {}) {
      return serial(async () => {
        // Checked inside the queue: a fence that lands while a push waits its turn still wins.
        if (!publishing) throw new Error('continuity: publishing is disabled (this computer is not the primary)')
        try {
          const epoch = opts.epoch ?? epochSource()
          if (!Number.isSafeInteger(epoch) || epoch < 1) throw new RangeError(`continuity: invalid epoch ${epoch}`)
          const pointer = await sealAndPush(epoch)
          last = { at: clock().toISOString(), ok: true, pointer }
          return pointer
        } catch (err) {
          last = { at: clock().toISOString(), ok: false, error: errMsg(err) }
          throw err
        }
      })
    },
    pullAndRestoreLatest(opts = {}) {
      return serial(async () => {
        const latest = await d.syncTarget.getLatestBundle(d.clusterId)
        if (!latest) return null
        const work = mkdtempSync(join(tmpdir(), 'wcc-continuity-pull-'))
        try {
          const bundlePath = join(work, 'latest.wcc-bundle')
          writeFileSync(bundlePath, latest.bundleBytes, { mode: 0o600 })
          // The target is untrusted storage: make sure it handed us *this* cluster's bundle before touching state.
          const peek = await d.bundle.inspectSealedBundle({ bundlePath, masterKey: d.masterKey })
          if (!peek.ok) return { pointer: latest.pointer, result: peek }
          if (peek.header.clusterId !== d.clusterId || peek.header.epoch !== latest.pointer.epoch) {
            return { pointer: latest.pointer, result: { ok: false, error: 'corrupt_bundle', detail: `bundle is ${peek.header.clusterId}@${peek.header.epoch}, pointer says ${d.clusterId}@${latest.pointer.epoch}` } }
          }
          const result = await d.bundle.restoreSealedBundle({
            stateDir: d.stateDir, bundlePath, masterKey: d.masterKey, force: opts.force, daemonRunning: opts.daemonRunning, now: clock(),
          })
          return { pointer: latest.pointer, result }
        } finally {
          rmSync(work, { recursive: true, force: true })
        }
      })
    },
    setPublishingEnabled(enabled) { publishing = enabled },
    publishingEnabled: () => publishing,
    lastSync: () => last,
    setEpochSource(fn) { epochSource = fn },
    stageLatestForPromotion(nextEpoch) {
      return serial(async () => {
        if (nextEpoch !== undefined && (!Number.isSafeInteger(nextEpoch) || nextEpoch < 1)) {
          throw new RangeError(`continuity: invalid promotion epoch ${nextEpoch}`)
        }
        const latest = await d.syncTarget.getLatestBundle(d.clusterId)
        if (!latest) return null
        const work = mkdtempSync(join(tmpdir(), 'wcc-continuity-stage-'))
        try {
          const bundlePath = join(work, 'latest.wcc-bundle')
          writeFileSync(bundlePath, latest.bundleBytes, { mode: 0o600 })
          const peek = await d.bundle.inspectSealedBundle({ bundlePath, masterKey: d.masterKey, stateDir: d.stateDir })
          if (!peek.ok) throw new Error(`continuity: latest snapshot can't be opened (${peek.error}${peek.detail ? `: ${peek.detail}` : ''})`)
          if (peek.header.clusterId !== d.clusterId || peek.header.epoch !== latest.pointer.epoch) {
            throw new Error(`continuity: bundle is ${peek.header.clusterId}@${peek.header.epoch}, pointer says ${d.clusterId}@${latest.pointer.epoch}`)
          }
          if (peek.epochAllowed === false) {
            throw new Error(`continuity: latest snapshot epoch ${peek.header.epoch} would roll back local state (epoch ${peek.currentEpoch ?? 'unreadable'})`)
          }
          if (nextEpoch !== undefined && peek.header.epoch > nextEpoch) {
            throw new Error(`continuity: latest snapshot epoch ${peek.header.epoch} is newer than the promotion epoch ${nextEpoch}; another Hub already took over`)
          }
          writeFileAtomic(join(d.stateDir, PENDING_CONTINUITY_RESTORE_FILE), latest.bundleBytes, { mode: 0o600 })
          return latest.pointer
        } finally {
          rmSync(work, { recursive: true, force: true })
        }
      })
    },
    hasPendingRestore: () => existsSync(join(d.stateDir, PENDING_CONTINUITY_RESTORE_FILE)),
  }
}
