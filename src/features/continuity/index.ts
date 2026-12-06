/**
 * 主权延续同步(2026-12-06)—— 一个功能一个目录(架构终态 A3)。
 *
 * 定期把这台电脑的「身体」(db + 记忆 + 配置,可选集群身份)封成加密延续包(src/adapters/continuity/sealed-bundle.ts),
 * 推到同步目标(目录,或 S3 兼容桶:Cloudflare R2 / MinIO / S3 / B2,见 sync-target.ts);备机 / 新电脑反过来拉最新一份恢复。
 * 目标只见到密文;主密钥只在主人手里(wechat-cc backup keygen)。
 *
 * 配置在 agent-config.json 的 continuity_sync(没配 ⇒ 模块 off)。可选模块:坏了只降级。
 * 不是主机(备机 / 被纪元挡下)时 setPublishingEnabled(false):绝不能拿旧状态盖掉集群的最新快照。
 *
 *  - service.ts:封包 → 推、拉 → 恢复,串行;升主时 stageLatestForPromotion 把最新一份验过、暂存成
 *    continuity-pending-restore.wcc-bundle,下次开机(还没开 db)由 applyPendingContinuityRestore 落盘;
 *  - 这个文件:配置 / 主密钥的读法 + 模块清单;module.ts(接进 daemon 的那一份)只有 daemon-modules.ts 引。
 */
import { existsSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { DaemonModule } from '../../daemon/modules/container'
import { loadAgentConfig, type ContinuitySyncSettings } from '../../lib/agent-config'
import { createSealedBundleAdapter, restoreSealedBundle } from '../../adapters/continuity/sealed-bundle'
import { createDirSyncTarget, createS3SyncTarget } from '../../adapters/continuity/sync-target'
import { CONTINUITY_KEY_ENV, CONTINUITY_KEY_FILENAME, parseMasterKey, readMasterKeyFile } from '../../adapters/continuity/master-key'
import type { ContinuityBundlePort } from '../../ports/continuity'
import type { ContinuitySyncTargetPort } from '../../ports/continuity-sync'
import { PENDING_CONTINUITY_RESTORE_FILE, createContinuityService, type ContinuityService } from './service'

export type ContinuitySyncConfig = ContinuitySyncSettings
export type { ContinuityService, ContinuityLastSync, PullAndRestoreResult } from './service'
export { PENDING_CONTINUITY_RESTORE_FILE, createContinuityService, localContinuityEpoch } from './service'
export type { ContinuityRemotePointer, ContinuitySyncTargetPort } from '../../ports/continuity-sync'

export const SYNC_INTERVAL_MINUTES_FALLBACK = 60
/** Timers can't wait longer than a signed 32-bit millisecond count (~24.8 days). */
const MAX_TIMER_MS = 0x7fffffff

/** continuity_sync from agent-config.json; null when absent or malformed (loadAgentConfig drops a bad block). */
export function readContinuitySyncConfig(stateDir: string): ContinuitySyncConfig | null {
  return loadAgentConfig(stateDir).continuity_sync ?? null
}

export function isContinuitySyncConfigured(stateDir: string): boolean {
  return readContinuitySyncConfig(stateDir) !== null
}

/**
 * The owner's master key: keyFile (relative ⇒ under stateDir) if given, else <stateDir>/continuity.key,
 * else $WECHAT_CONTINUITY_KEY. Nothing anywhere ⇒ null. A key that exists but is malformed, or an explicit
 * keyFile that is missing, throws — a typo must not read as "no key configured".
 */
export function loadContinuityMasterKey(stateDir: string, keyFile?: string): Uint8Array | null {
  if (keyFile !== undefined && keyFile !== '') return readMasterKeyFile(resolve(stateDir, keyFile))
  const local = join(stateDir, CONTINUITY_KEY_FILENAME)
  if (existsSync(local)) return readMasterKeyFile(local)
  const env = process.env[CONTINUITY_KEY_ENV]
  if (env !== undefined && env.trim() !== '') return parseMasterKey(env, `$${CONTINUITY_KEY_ENV}`)
  return null
}

/**
 * Boot step, before anything opens the db: apply a bundle staged by stageLatestForPromotion. Keeps this computer's
 * machine-local agent-config keys (hub_ha, continuity_sync, …). Nothing staged ⇒ false. A staged bundle that can't
 * be applied throws and stays on disk — booting on top of a half-decided promotion is worse than not booting.
 */
export async function applyPendingContinuityRestore(stateDir: string, log?: (tag: string, line: string) => void): Promise<boolean> {
  const pendingPath = join(stateDir, PENDING_CONTINUITY_RESTORE_FILE)
  if (!existsSync(pendingPath)) return false
  const cfg = readContinuitySyncConfig(stateDir)
  const masterKey = loadContinuityMasterKey(stateDir, cfg?.keyFile)
  if (!masterKey) throw new Error(`continuity: a staged restore is pending but there is no master key (set keyFile / $${CONTINUITY_KEY_ENV}, or put continuity.key back)`)
  const res = await restoreSealedBundle({ stateDir, bundlePath: pendingPath, masterKey, daemonRunning: () => false, preserveMachineLocalConfig: true })
  if (!res.ok) throw new Error(`continuity: failed to apply staged restore: ${res.error}`)
  rmSync(pendingPath, { force: true })
  log?.('CONTINUITY', `applied staged snapshot (epoch ${res.manifest.epoch}) before opening db`)
  return true
}

export function syncTargetFromConfig(stateDir: string, target: ContinuitySyncConfig['target']): ContinuitySyncTargetPort {
  if (target.kind === 'dir') return createDirSyncTarget(resolve(stateDir, target.dirPath))
  return createS3SyncTarget({
    endpoint: target.endpoint, bucket: target.bucket, region: target.region,
    accessKeyId: target.accessKeyId, secretAccessKey: target.secretAccessKey, prefix: target.prefix,
  })
}

/** Periodic sync interval in ms: ≥ 1 minute, capped to what a timer can hold. */
export function syncIntervalMs(intervalMinutes: number | undefined): number {
  const minutes = typeof intervalMinutes === 'number' && Number.isFinite(intervalMinutes) && intervalMinutes > 0 ? intervalMinutes : SYNC_INTERVAL_MINUTES_FALLBACK
  return Math.min(Math.max(1, minutes) * 60_000, MAX_TIMER_MS)
}

export interface ContinuityFeatureDeps {
  stateDir: string
  /** Injected config (tests); production reads agent-config.json. */
  config?: ContinuitySyncConfig
  masterKey?: Uint8Array
  syncTarget?: ContinuitySyncTargetPort
  bundle?: ContinuityBundlePort
  sourceComputerId?: string
  /** Epoch to publish at (the Hub epoch, once wired). Falls back to the local continuity epoch. */
  currentEpoch?: () => number
  /** True unless given; a standby wires this false and flips it on promotion. */
  initiallyPublishing?: boolean
  now?: () => Date
}

export function continuityFeature(deps: ContinuityFeatureDeps): DaemonModule<ContinuityService> {
  const configOf = (): ContinuitySyncConfig | null => deps.config ?? readContinuitySyncConfig(deps.stateDir)
  return {
    name: 'continuity',
    optional: true,
    enabled: () => configOf() !== null,
    init(ctx) {
      const config = configOf()
      if (!config) throw new Error('continuity: continuity_sync is not configured')
      const masterKey = deps.masterKey ?? loadContinuityMasterKey(deps.stateDir, config.keyFile)
      if (!masterKey) throw new Error(`continuity: no master key (run "wechat-cc backup keygen", or set keyFile / $${CONTINUITY_KEY_ENV})`)
      const service = createContinuityService({
        stateDir: deps.stateDir,
        clusterId: config.clusterId,
        masterKey,
        syncTarget: deps.syncTarget ?? syncTargetFromConfig(deps.stateDir, config.target),
        bundle: deps.bundle ?? createSealedBundleAdapter(),
        sourceComputerId: deps.sourceComputerId,
        includeClusterIdentity: config.includeClusterIdentity === true,
        currentEpoch: deps.currentEpoch,
        initiallyPublishing: deps.initiallyPublishing,
        now: deps.now,
      })
      const intervalMs = syncIntervalMs(config.intervalMinutes)
      ctx.interval('periodic-sync', intervalMs, async () => {
        if (!service.publishingEnabled()) return
        try {
          const p = await service.syncOnce()
          ctx.log(`continuity: pushed ${p.key} (${p.bytes} bytes, epoch ${p.epoch})`)
        } catch (err) {
          ctx.log(`continuity: periodic sync failed: ${err instanceof Error ? err.message : String(err)}`)
        }
      })
      ctx.log(`continuity: cluster ${config.clusterId} → ${config.target.kind} target every ${Math.round(intervalMs / 60_000)} min`)
      return service
    },
  }
}
