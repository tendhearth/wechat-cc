/**
 * continuity-policy — pure rules for the sealed sovereign continuity bundle
 * (moving one cluster's "body" — db + memory + configs, optionally its relay
 * identity — from one computer to another) and for graded failover between
 * a primary and a standby computer.
 *
 * Pure TypeScript: no I/O, no node built-ins. The adapter
 * (src/adapters/continuity/sealed-bundle.ts) does the sealing and the disk.
 *
 * Three invariants live here so every caller shares them:
 *  - NEVER_EXPORT_FILES never leave the machine (the loopback token, the
 *    daemon's env/secrets, the process lock).
 *  - Epochs only move forward: restoring an older bundle over a newer state
 *    is a rollback of the bot's life and needs an explicit `force`.
 *  - Failover is graded by surface: the App reconnects fast (90s), while
 *    WeChat takeover is expensive and risky (two daemons on one account),
 *    so it waits 20 minutes unless the owner confirms by hand.
 */

/** Files that make "the same cluster" on a new computer (relay keypair, paired phones). Only exported on explicit opt-in. */
export const CLUSTER_IDENTITY_FILES = ['relay-identity.json', 'settings-devices.json'] as const
export type ClusterIdentityFile = typeof CLUSTER_IDENTITY_FILES[number]

/**
 * Per-bot WeChat account files under `accounts/<botId>/` that travel with the cluster identity, so a standby that
 * takes over WeChat logs in as the same bot without a new QR scan. Nothing else under accounts/ is ever carried.
 */
export const PORTABLE_ACCOUNT_FILES = ['account.json', 'token', 'sync_buf'] as const

/** Files that must never be in a bundle, whatever the options: secrets, the loopback API token, the process lock. */
export const NEVER_EXPORT_FILES = ['daemon.env', 'internal-api-info.json', 'daemon.lock'] as const

const ACCOUNT_ENTRY = /^accounts\/([A-Za-z0-9._@-]{1,128})\/(account\.json|token|sync_buf)$/

/** A bot id that is safe as one path segment under accounts/ (and isn't a retired, superseded account dir). */
export function isPortableAccountBotId(botId: string): boolean {
  return /^[A-Za-z0-9._@-]{1,128}$/.test(botId) && !botId.includes('..') && !botId.includes('.superseded.')
    && botId !== '.'
}

/**
 * May `relPath` appear as a key of a bundle's cluster identity files? Exactly the CLUSTER_IDENTITY_FILES, or
 * `accounts/<botId>/<PORTABLE_ACCOUNT_FILES>` with a safe botId — and never a never-export file.
 * Exact forward-slash form only: no `./`, no backslashes, no traversal.
 */
export function isAllowedClusterIdentityEntry(relPath: string): boolean {
  if (typeof relPath !== 'string' || isNeverExportFile(relPath)) return false
  if ((CLUSTER_IDENTITY_FILES as readonly string[]).includes(relPath)) return true
  const m = ACCOUNT_ENTRY.exec(relPath)
  return m !== null && isPortableAccountBotId(m[1]!)
}

export interface ContinuityManifestV1 {
  version: 1
  clusterId: string
  sourceComputerId: string
  /** Monotonic generation of this cluster's state. 1 = first export. */
  epoch: number
  /** ISO-8601 timestamp of the export. */
  createdAt: string
  includesClusterIdentity: boolean
  /** Lowercase hex SHA-256 of the .tar.gz archive bytes. */
  archiveSha256: string
  archiveBytes: number
  /** Relative paths inside the archive (as reported by the backup). */
  entries: string[]
}

export type ParseManifestResult =
  | { ok: true; manifest: ContinuityManifestV1 }
  | { ok: false; reason: string }

function normalizeRelPath(relPath: string): string {
  let p = relPath.replace(/\\/g, '/')
  while (p.startsWith('./')) p = p.slice(2)
  return p
}

/**
 * True if `relPath` names a never-export file, either exactly or as the
 * basename at any depth. Case-insensitive, since macOS and Windows filesystems
 * are, and `Daemon.env` there is the same file.
 */
export function isNeverExportFile(relPath: string): boolean {
  const p = normalizeRelPath(relPath).replace(/\/+$/, '').toLowerCase()
  const base = p.slice(p.lastIndexOf('/') + 1)
  return NEVER_EXPORT_FILES.some(f => p === f || base === f)
}

function isSafeRelEntry(entry: string): boolean {
  if (entry.length === 0 || entry.includes('\0')) return false
  const p = normalizeRelPath(entry)
  if (p.startsWith('/') || /^[a-zA-Z]:/.test(p)) return false
  return !p.split('/').some(seg => seg === '..')
}

const SHA256_HEX = /^[0-9a-f]{64}$/

export function isValidEpoch(n: unknown): n is number {
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0
}

/** Validate an untrusted (decrypted, JSON-parsed) manifest. */
export function parseContinuityManifest(raw: unknown): ParseManifestResult {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, reason: 'manifest is not an object' }
  const m = raw as Record<string, unknown>
  if (m.version !== 1) return { ok: false, reason: 'unsupported manifest version' }
  if (typeof m.clusterId !== 'string' || m.clusterId.trim() === '') return { ok: false, reason: 'clusterId missing' }
  if (typeof m.sourceComputerId !== 'string' || m.sourceComputerId.trim() === '') return { ok: false, reason: 'sourceComputerId missing' }
  if (!isValidEpoch(m.epoch) || m.epoch < 1) return { ok: false, reason: 'epoch must be a positive integer' }
  if (typeof m.createdAt !== 'string' || Number.isNaN(Date.parse(m.createdAt))) return { ok: false, reason: 'createdAt is not a timestamp' }
  if (typeof m.includesClusterIdentity !== 'boolean') return { ok: false, reason: 'includesClusterIdentity missing' }
  if (typeof m.archiveSha256 !== 'string' || !SHA256_HEX.test(m.archiveSha256)) return { ok: false, reason: 'archiveSha256 is not lowercase hex sha-256' }
  if (typeof m.archiveBytes !== 'number' || !Number.isSafeInteger(m.archiveBytes) || m.archiveBytes < 0) return { ok: false, reason: 'archiveBytes invalid' }
  if (!Array.isArray(m.entries) || !m.entries.every(e => typeof e === 'string')) return { ok: false, reason: 'entries must be a string array' }
  const entries = m.entries as string[]
  for (const e of entries) {
    if (!isSafeRelEntry(e)) return { ok: false, reason: `unsafe entry path: ${e}` }
    if (isNeverExportFile(e)) return { ok: false, reason: `never-export file listed: ${e}` }
  }
  return {
    ok: true,
    manifest: {
      version: 1,
      clusterId: m.clusterId,
      sourceComputerId: m.sourceComputerId,
      epoch: m.epoch,
      createdAt: m.createdAt,
      includesClusterIdentity: m.includesClusterIdentity,
      archiveSha256: m.archiveSha256,
      archiveBytes: m.archiveBytes,
      entries: [...entries],
    },
  }
}

export type EpochDecision =
  | { ok: true }
  | { ok: false; reason: 'epoch_regression'; currentEpoch: number; incomingEpoch: number }
  | { ok: false; reason: 'invalid_epoch'; currentEpoch: number; incomingEpoch: number }

/**
 * May a bundle at `incomingEpoch` replace state at `currentEpoch`?
 * Equal is allowed (re-applying the same bundle is idempotent). Older needs
 * `force`. Invalid epochs (negative, fractional, NaN) are refused even with
 * `force`: a garbage number is a bug, not a rollback the owner chose.
 */
export function canRestoreEpoch(opts: { currentEpoch: number; incomingEpoch: number; force?: boolean }): EpochDecision {
  const { currentEpoch, incomingEpoch } = opts
  if (!isValidEpoch(currentEpoch) || !isValidEpoch(incomingEpoch)) {
    return { ok: false, reason: 'invalid_epoch', currentEpoch, incomingEpoch }
  }
  if (incomingEpoch >= currentEpoch || opts.force === true) return { ok: true }
  return { ok: false, reason: 'epoch_regression', currentEpoch, incomingEpoch }
}

export const DEFAULT_APP_TAKEOVER_MS = 90_000
export const DEFAULT_WECHAT_TAKEOVER_MS = 1_200_000

/**
 * Should the standby take over `surface` given the primary has been silent for `primaryOfflineMs`?
 * At or past the threshold ⇒ takeover. `manualConfirm` ⇒ immediate takeover on either surface.
 * A nonsensical offline duration (NaN, negative) ⇒ hold: never fail over on bad data.
 */
export function decideGradedFailover(opts: {
  primaryOfflineMs: number
  surface: 'app' | 'wechat'
  manualConfirm?: boolean
  appTakeoverMs?: number
  wechatTakeoverMs?: number
}): 'hold' | 'takeover' {
  if (opts.manualConfirm === true) return 'takeover'
  const offline = opts.primaryOfflineMs
  if (typeof offline !== 'number' || !Number.isFinite(offline) || offline < 0) return 'hold'
  const threshold = opts.surface === 'app'
    ? (opts.appTakeoverMs ?? DEFAULT_APP_TAKEOVER_MS)
    : (opts.wechatTakeoverMs ?? DEFAULT_WECHAT_TAKEOVER_MS)
  return offline >= threshold ? 'takeover' : 'hold'
}
