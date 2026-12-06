/**
 * The continuity service: seal this computer's state → push it to the sync target, and the reverse
 * (pull the latest sealed bundle → restore it). Calls are serialized: a periodic push and a manual
 * pull never interleave. Publishing can be switched off (standby / fenced Hub): a computer that is
 * not the primary must never overwrite the cluster's latest snapshot with its stale state.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { readJsonFile } from '../../lib/read-json-file'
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
  /** Epoch to publish at when syncOnce isn't given one (the Hub epoch, once wired). Default: the local continuity-epoch.json, at least 1. */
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

export interface ContinuityService {
  readonly clusterId: string
  /** Seal now and push. Throws when publishing is disabled or the push fails. */
  syncOnce(opts?: { epoch?: number }): Promise<ContinuityRemotePointer>
  /** Download the latest bundle and restore it. null ⇒ nothing was ever published for this cluster. */
  pullAndRestoreLatest(opts?: { daemonRunning?: () => boolean; force?: boolean }): Promise<PullAndRestoreResult | null>
  setPublishingEnabled(enabled: boolean): void
  publishingEnabled(): boolean
  lastSync(): ContinuityLastSync | null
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
  const epochSource = d.currentEpoch ?? (() => localContinuityEpoch(d.stateDir))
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
  }
}
