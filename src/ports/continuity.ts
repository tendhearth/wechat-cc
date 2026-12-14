/**
 * continuity port — seal / inspect / restore a sovereign continuity bundle.
 *
 * A bundle is one file: a cleartext header (authenticated as AES-GCM AAD) and
 * an encrypted payload { manifest, archive (.tar.gz of the backup set), optional
 * cluster identity files }. The master key never leaves the owner's hands;
 * nothing secret is readable without it, and any tampering with the header
 * (epoch, clusterId, …) or ciphertext fails authentication.
 *
 * Implemented by src/adapters/continuity/sealed-bundle.ts.
 */
import type { ContinuityManifestV1 } from '../domain/continuity-policy'

/** Cleartext, authenticated header. Serialized canonically (this key order) as the AEAD's AAD. */
export interface SealedBundleHeader {
  v: 1
  clusterId: string
  epoch: number
  createdAt: string
  includesClusterIdentity: boolean
}

export interface ExportSealedBundleOpts {
  stateDir: string
  /** Where the sealed bundle file is written (atomically, mode 0600). */
  outPath: string
  /** 32-byte owner master key. A per-bundle key is derived from it via HKDF-SHA256 with a random salt. */
  masterKey: Uint8Array
  clusterId: string
  sourceComputerId: string
  /** Safe integer ≥ 1. Restores refuse to go backwards in epoch without `force`. */
  epoch: number
  /** Also carry relay-identity.json / settings-devices.json and each accounts/<botId>/{account.json,token,sync_buf} (the cluster's identity). Default false. */
  includeClusterIdentity?: boolean
  now?: Date
}

export interface ExportSealedBundleResult {
  path: string
  bytes: number
  header: SealedBundleHeader
  manifest: ContinuityManifestV1
  /** Names of cluster identity files actually sealed (empty unless includeClusterIdentity). */
  clusterIdentityFiles: string[]
}

export interface InspectSealedBundleOpts {
  bundlePath: string
  masterKey: Uint8Array
  /** Optional: read-only preview of whether this bundle's epoch could be restored here. Never mutated. */
  stateDir?: string
}

export type SealedBundleOpenError = 'auth_failed' | 'corrupt_bundle'

export type InspectSealedBundleResult =
  | {
      ok: true
      header: SealedBundleHeader
      manifest: ContinuityManifestV1
      clusterIdentityFiles: string[]
      /** Present only when `stateDir` was given. */
      currentEpoch?: number
      /** Present only when `stateDir` was given: would a non-forced restore pass the epoch check? */
      epochAllowed?: boolean
    }
  | { ok: false; error: SealedBundleOpenError; detail?: string }

export interface RestoreSealedBundleOpts {
  stateDir: string
  bundlePath: string
  masterKey: Uint8Array
  /** Allow restoring an older epoch over a newer one (or over an unreadable epoch record). */
  force?: boolean
  /** Injectable probe — production passes a real daemon liveness check. */
  daemonRunning?: () => boolean
  now?: Date
  /**
   * Keep this computer's machine-local agent-config keys (hub_ha, continuity_sync, yi_hub_listen, yi_brain,
   * self_agent_id) instead of adopting the bundle's. Default true: a standby restoring the primary's snapshot must
   * not wake up configured as the primary. Pass false to adopt the bundle's config wholesale.
   */
  preserveMachineLocalConfig?: boolean
}

export type RestoreSealedBundleResult =
  | {
      ok: true
      /** Where everything replaced was moved / copied, so a bad restore is reversible. */
      undoDir: string
      restored: string[]
      manifest: ContinuityManifestV1
    }
  | { ok: false; error: 'daemon_running' }
  | { ok: false; error: SealedBundleOpenError; detail?: string }
  | { ok: false; error: 'epoch_regression'; currentEpoch: number; incomingEpoch: number }
  /** continuity-epoch.json exists but is unreadable; refusing beats silently treating it as epoch 0. `force` overrides. */
  | { ok: false; error: 'epoch_state_unreadable'; detail?: string }

export interface ContinuityBundlePort {
  exportSealedBundle(opts: ExportSealedBundleOpts): Promise<ExportSealedBundleResult>
  inspectSealedBundle(opts: InspectSealedBundleOpts): Promise<InspectSealedBundleResult>
  restoreSealedBundle(opts: RestoreSealedBundleOpts): Promise<RestoreSealedBundleResult>
}
