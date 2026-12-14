/**
 * sealed-bundle — the sovereign continuity bundle on disk.
 *
 * Export: createBackup (VACUUM INTO snapshots + memory/ + the config json
 * allowlist → .tar.gz) → optional cluster identity files → one encrypted
 * payload → envelope `{ header, salt, nonce, ct }` written atomically (0600).
 *
 * Crypto:
 *  - key   = HKDF-SHA256(masterKey, salt = 32 random bytes, info = 'tendhearth/continuity/v1/seal', 32)
 *  - seal  = AES-256-GCM, 12-byte random nonce, AAD = canonical header JSON
 *  - ct    = ciphertext ‖ 16-byte tag (same layout as @noble/ciphers gcm), base64url
 * Primitives come from node:crypto (as in the mailbox adapters): @noble/* is a
 * dependency of packages/protocol only and does not resolve from src/.
 *
 * Because the header is the AAD, editing its epoch / clusterId in the clear
 * fails authentication exactly like flipping a ciphertext byte: 'auth_failed'.
 *
 * Cluster identity (opt-in): relay-identity.json, settings-devices.json and, per live WeChat account,
 * accounts/<botId>/{account.json,token,sync_buf} — so a standby takes over the same bot without a re-scan. Names
 * are allowlisted on both sides (isAllowedClusterIdentityEntry); symlinks and superseded account dirs never travel.
 * Restored accounts get a `.multidevice` marker (the account now lives on two computers).
 *
 * Never-export: daemon.env / internal-api-info.json / daemon.lock are never
 * read here. The backup set is an allowlist, and on top of that the archive
 * listing is checked, so a future allowlist change can't leak them silently.
 */
import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from 'node:crypto'
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createBackup, restoreBackup } from '../../lib/backup'
import { writeFileAtomic, writeJsonAtomic } from '../../lib/json-file'
import { readJsonFile } from '../../lib/read-json-file'
import { spawnSync } from '../../lib/runtime/process'
import {
  CLUSTER_IDENTITY_FILES,
  PORTABLE_ACCOUNT_FILES,
  canRestoreEpoch,
  isAllowedClusterIdentityEntry,
  isNeverExportFile,
  isPortableAccountBotId,
  isValidEpoch,
  parseContinuityManifest,
  type ContinuityManifestV1,
} from '../../domain/continuity-policy'
import type {
  ContinuityBundlePort,
  ExportSealedBundleOpts,
  ExportSealedBundleResult,
  InspectSealedBundleOpts,
  InspectSealedBundleResult,
  RestoreSealedBundleOpts,
  RestoreSealedBundleResult,
  SealedBundleHeader,
  SealedBundleOpenError,
} from '../../ports/continuity'

export const CONTINUITY_EPOCH_FILENAME = 'continuity-epoch.json'
const ACCOUNTS_DIRNAME = 'accounts'
/** Same marker as cli/account-transfer's MULTIDEVICE_MARKER: the account is shared, so a -14 takeover is a graceful standby. */
const MULTIDEVICE_MARKER = '.multidevice'

const SEAL_INFO = new TextEncoder().encode('tendhearth/continuity/v1/seal')
const SALT_BYTES = 32
const NONCE_BYTES = 12
const TAG_BYTES = 16
const KEY_BYTES = 32

// Static invariant: the identity allowlist can never name a never-export file.
for (const name of CLUSTER_IDENTITY_FILES) {
  if (isNeverExportFile(name)) throw new Error(`continuity: ${name} is both cluster-identity and never-export`)
}

/** Canonical header JSON (fixed key order) — the AAD. Always rebuilt from typed fields, never from raw input text. */
export function canonicalHeaderJson(h: SealedBundleHeader): string {
  return JSON.stringify({ v: 1, clusterId: h.clusterId, epoch: h.epoch, createdAt: h.createdAt, includesClusterIdentity: h.includesClusterIdentity })
}

function deriveKey(masterKey: Uint8Array, salt: Uint8Array): Buffer {
  return Buffer.from(hkdfSync('sha256', masterKey, salt, SEAL_INFO, KEY_BYTES))
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function assertMasterKey(masterKey: Uint8Array): void {
  if (!(masterKey instanceof Uint8Array) || masterKey.length !== KEY_BYTES) {
    throw new RangeError(`continuity: masterKey must be ${KEY_BYTES} bytes`)
  }
}

interface SealedPayload {
  manifest: ContinuityManifestV1
  archiveBase64: string
  clusterIdentityFiles: Record<string, string>
}

/** A decrypted, fully validated bundle. */
export interface OpenedSealedBundle {
  header: SealedBundleHeader
  manifest: ContinuityManifestV1
  archive: Buffer
  clusterIdentityFiles: Record<string, string>
}

type OpenResult = { ok: true; bundle: OpenedSealedBundle } | { ok: false; error: SealedBundleOpenError; detail?: string }

function listArchive(archivePath: string): string[] {
  const r = spawnSync(['tar', '-tzf', archivePath])
  if (r.exitCode !== 0) throw new Error(`continuity: tar listing failed: ${r.stderr.toString().slice(0, 500)}`)
  return r.stdout.toString().split(/\r?\n/).map(s => s.trim()).filter(Boolean)
}

/**
 * Existing cluster identity files as text: CLUSTER_IDENTITY_FILES, plus accounts/<botId>/{PORTABLE_ACCOUNT_FILES}
 * for every live (non-superseded, non-symlinked) account dir. Never touches anything else.
 */
export function readClusterIdentityFiles(stateDir: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const name of CLUSTER_IDENTITY_FILES) {
    const p = join(stateDir, name)
    let st
    try { st = lstatSync(p) } catch { continue }
    // A symlink here could point at a secret; only a regular file is sealed.
    if (!st.isFile()) throw new Error(`continuity: ${name} is not a regular file; refusing to seal it`)
    out[name] = readFileSync(p, 'utf8')
  }

  const accountsDir = join(stateDir, ACCOUNTS_DIRNAME)
  let accountsSt
  try { accountsSt = lstatSync(accountsDir) } catch { accountsSt = null }
  if (accountsSt?.isDirectory()) {
    for (const botId of readdirSync(accountsDir).sort()) {
      // Superseded dirs are retired duplicates; odd names can't be a safe path segment on the other side.
      if (!isPortableAccountBotId(botId)) continue
      const botDir = join(accountsDir, botId)
      let dirSt
      try { dirSt = lstatSync(botDir) } catch { continue }
      if (!dirSt.isDirectory()) continue   // symlinked account dir ⇒ skipped, never followed
      for (const file of PORTABLE_ACCOUNT_FILES) {
        const p = join(botDir, file)
        let st
        try { st = lstatSync(p) } catch { continue }
        if (!st.isFile()) continue       // symlink / dir ⇒ skipped
        const rel = `${ACCOUNTS_DIRNAME}/${botId}/${file}`
        if (!isAllowedClusterIdentityEntry(rel)) continue
        out[rel] = readFileSync(p, 'utf8')
      }
    }
  }
  return out
}

/** Injection seam for tests only (the repo forbids mocking internal modules); production uses the real backup. */
export interface ExportSealedBundleDeps {
  createBackup?: typeof createBackup
}

export async function exportSealedBundle(opts: ExportSealedBundleOpts, deps: ExportSealedBundleDeps = {}): Promise<ExportSealedBundleResult> {
  assertMasterKey(opts.masterKey)
  if (!Number.isSafeInteger(opts.epoch) || opts.epoch < 1) throw new RangeError('continuity: epoch must be a safe integer ≥ 1')
  if (typeof opts.clusterId !== 'string' || opts.clusterId.trim() === '') throw new TypeError('continuity: clusterId is required')
  if (typeof opts.sourceComputerId !== 'string' || opts.sourceComputerId.trim() === '') throw new TypeError('continuity: sourceComputerId is required')

  const now = opts.now ?? new Date()
  const work = mkdtempSync(join(tmpdir(), 'wcc-continuity-export-'))
  try {
    const backup = await (deps.createBackup ?? createBackup)({ stateDir: opts.stateDir, outDir: work, now })
    const leaked = [...backup.entries, ...listArchive(backup.path)].filter(isNeverExportFile)
    if (leaked.length > 0) throw new Error(`continuity: refusing to seal never-export files: ${leaked.join(', ')}`)
    const archive = readFileSync(backup.path)

    const clusterIdentityFiles = opts.includeClusterIdentity ? readClusterIdentityFiles(opts.stateDir) : {}
    const identityNames = Object.keys(clusterIdentityFiles)
    const includesClusterIdentity = identityNames.length > 0
    const createdAt = now.toISOString()

    const manifest: ContinuityManifestV1 = {
      version: 1,
      clusterId: opts.clusterId,
      sourceComputerId: opts.sourceComputerId,
      epoch: opts.epoch,
      createdAt,
      includesClusterIdentity,
      archiveSha256: sha256Hex(archive),
      archiveBytes: archive.length,
      entries: [...backup.entries],
    }
    const checked = parseContinuityManifest(manifest)
    if (!checked.ok) throw new Error(`continuity: built an invalid manifest: ${checked.reason}`)

    const header: SealedBundleHeader = { v: 1, clusterId: opts.clusterId, epoch: opts.epoch, createdAt, includesClusterIdentity }
    const payload: SealedPayload = { manifest, archiveBase64: archive.toString('base64'), clusterIdentityFiles }

    const salt = randomBytes(SALT_BYTES)
    const nonce = randomBytes(NONCE_BYTES)
    const key = deriveKey(opts.masterKey, salt)
    let ct: Buffer
    try {
      const cipher = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: TAG_BYTES })
      cipher.setAAD(Buffer.from(canonicalHeaderJson(header), 'utf8'))
      ct = Buffer.concat([cipher.update(Buffer.from(JSON.stringify(payload), 'utf8')), cipher.final(), cipher.getAuthTag()])
    } finally {
      key.fill(0)
    }

    const envelope = { header, salt: salt.toString('base64url'), nonce: nonce.toString('base64url'), ct: ct.toString('base64url') }
    const text = JSON.stringify(envelope) + '\n'
    writeFileAtomic(opts.outPath, text, { mode: 0o600 })
    return { path: opts.outPath, bytes: Buffer.byteLength(text), header, manifest, clusterIdentityFiles: identityNames }
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

const B64URL = /^[A-Za-z0-9_-]*$/

function decodeB64url(v: unknown): Buffer | null {
  if (typeof v !== 'string' || !B64URL.test(v)) return null
  return Buffer.from(v, 'base64url')
}

function parseHeader(raw: unknown): SealedBundleHeader | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const h = raw as Record<string, unknown>
  if (h.v !== 1) return null
  if (typeof h.clusterId !== 'string' || h.clusterId.trim() === '') return null
  if (!isValidEpoch(h.epoch) || h.epoch < 1) return null
  if (typeof h.createdAt !== 'string') return null
  if (typeof h.includesClusterIdentity !== 'boolean') return null
  return { v: 1, clusterId: h.clusterId, epoch: h.epoch, createdAt: h.createdAt, includesClusterIdentity: h.includesClusterIdentity }
}

/** Read, decrypt and fully validate a bundle. Reads only `bundlePath`. */
export function openSealedBundle(bundlePath: string, masterKey: Uint8Array): OpenResult {
  assertMasterKey(masterKey)
  const corrupt = (detail: string): OpenResult => ({ ok: false, error: 'corrupt_bundle', detail })

  let envelope: unknown
  try { envelope = readJsonFile(bundlePath) } catch (err) {
    return corrupt(err instanceof Error ? err.message : String(err))
  }
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) return corrupt('envelope is not an object')
  const env = envelope as Record<string, unknown>
  const header = parseHeader(env.header)
  if (!header) return corrupt('invalid header')
  const salt = decodeB64url(env.salt)
  const nonce = decodeB64url(env.nonce)
  const sealed = decodeB64url(env.ct)
  if (!salt || salt.length !== SALT_BYTES) return corrupt('invalid salt')
  if (!nonce || nonce.length !== NONCE_BYTES) return corrupt('invalid nonce')
  if (!sealed || sealed.length < TAG_BYTES) return corrupt('invalid ciphertext')

  const key = deriveKey(masterKey, salt)
  let plain: Buffer
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, nonce, { authTagLength: TAG_BYTES })
    decipher.setAAD(Buffer.from(canonicalHeaderJson(header), 'utf8'))
    decipher.setAuthTag(sealed.subarray(sealed.length - TAG_BYTES))
    plain = Buffer.concat([decipher.update(sealed.subarray(0, sealed.length - TAG_BYTES)), decipher.final()])
  } catch {
    return { ok: false, error: 'auth_failed' }
  } finally {
    key.fill(0)
  }

  let payload: unknown
  try { payload = JSON.parse(plain.toString('utf8')) } catch { return corrupt('payload is not JSON') }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return corrupt('payload is not an object')
  const p = payload as Record<string, unknown>

  const parsed = parseContinuityManifest(p.manifest)
  if (!parsed.ok) return corrupt(`manifest: ${parsed.reason}`)
  const manifest = parsed.manifest
  if (manifest.clusterId !== header.clusterId || manifest.epoch !== header.epoch
    || manifest.createdAt !== header.createdAt || manifest.includesClusterIdentity !== header.includesClusterIdentity) {
    return corrupt('manifest disagrees with header')
  }

  if (typeof p.archiveBase64 !== 'string') return corrupt('archive missing')
  const archive = Buffer.from(p.archiveBase64, 'base64')
  if (archive.length !== manifest.archiveBytes) return corrupt('archive size mismatch')
  if (sha256Hex(archive) !== manifest.archiveSha256) return corrupt('archive sha-256 mismatch')

  const rawFiles = p.clusterIdentityFiles ?? {}
  if (!rawFiles || typeof rawFiles !== 'object' || Array.isArray(rawFiles)) return corrupt('clusterIdentityFiles is not an object')
  const clusterIdentityFiles: Record<string, string> = {}
  for (const [name, content] of Object.entries(rawFiles as Record<string, unknown>)) {
    if (!isAllowedClusterIdentityEntry(name)) return corrupt(`unexpected identity file: ${name}`)
    if (typeof content !== 'string') return corrupt(`identity file ${name} is not text`)
    clusterIdentityFiles[name] = content
  }
  if (!manifest.includesClusterIdentity && Object.keys(clusterIdentityFiles).length > 0) return corrupt('identity files present but not declared')

  return { ok: true, bundle: { header, manifest, archive, clusterIdentityFiles } }
}

/** `accounts/<botId>/<file>` ⇒ botId; anything else ⇒ null. */
function accountBotIdOf(name: string): string | null {
  const parts = name.split('/')
  if (parts.length !== 3 || parts[0] !== ACCOUNTS_DIRNAME) return null
  const botId = parts[1]!
  return isPortableAccountBotId(botId) && (PORTABLE_ACCOUNT_FILES as readonly string[]).includes(parts[2]!) ? botId : null
}

type CurrentEpoch = { ok: true; epoch: number } | { ok: false; detail: string }

function readCurrentEpoch(stateDir: string): CurrentEpoch {
  const p = join(stateDir, CONTINUITY_EPOCH_FILENAME)
  if (!existsSync(p)) return { ok: true, epoch: 0 }
  let raw: unknown
  try { raw = readJsonFile(p) } catch (err) {
    return { ok: false, detail: err instanceof Error ? err.message : String(err) }
  }
  const epoch = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>).epoch : undefined
  if (!isValidEpoch(epoch)) return { ok: false, detail: `${CONTINUITY_EPOCH_FILENAME} has no valid epoch` }
  return { ok: true, epoch }
}

export async function inspectSealedBundle(opts: InspectSealedBundleOpts): Promise<InspectSealedBundleResult> {
  const opened = openSealedBundle(opts.bundlePath, opts.masterKey)
  if (!opened.ok) return opened
  const { header, manifest, clusterIdentityFiles } = opened.bundle
  const base = { ok: true as const, header, manifest, clusterIdentityFiles: Object.keys(clusterIdentityFiles) }
  if (opts.stateDir === undefined) return base
  const current = readCurrentEpoch(opts.stateDir)
  if (!current.ok) return { ...base, epochAllowed: false }
  return { ...base, currentEpoch: current.epoch, epochAllowed: canRestoreEpoch({ currentEpoch: current.epoch, incomingEpoch: manifest.epoch }).ok }
}

export async function restoreSealedBundle(opts: RestoreSealedBundleOpts): Promise<RestoreSealedBundleResult> {
  if (opts.daemonRunning?.()) return { ok: false, error: 'daemon_running' }

  const opened = openSealedBundle(opts.bundlePath, opts.masterKey)
  if (!opened.ok) return opened
  const { manifest, archive, clusterIdentityFiles } = opened.bundle

  const current = readCurrentEpoch(opts.stateDir)
  if (!current.ok && opts.force !== true) return { ok: false, error: 'epoch_state_unreadable', detail: current.detail }
  const currentEpoch = current.ok ? current.epoch : 0
  const decision = canRestoreEpoch({ currentEpoch, incomingEpoch: manifest.epoch, force: opts.force })
  if (!decision.ok) {
    // incoming is a validated manifest epoch and current a validated record, so only regression is reachable here.
    return { ok: false, error: 'epoch_regression', currentEpoch: decision.currentEpoch, incomingEpoch: decision.incomingEpoch }
  }

  const work = mkdtempSync(join(tmpdir(), 'wcc-continuity-restore-'))
  try {
    const file = join(work, 'archive.tar.gz')
    writeFileSync(file, archive, { mode: 0o600 })
    const r = await restoreBackup({
      stateDir: opts.stateDir, file, now: opts.now, daemonRunning: opts.daemonRunning,
      preserveMachineLocalConfig: opts.preserveMachineLocalConfig !== false,
    })
    if (!r.ok) {
      if (r.error === 'daemon_running') return { ok: false, error: 'daemon_running' }
      return { ok: false, error: 'corrupt_bundle', detail: r.detail ?? r.error }
    }

    const restored = [...r.restored]
    if (manifest.includesClusterIdentity) {
      const restoredBots = new Set<string>()
      // Every name here already passed isAllowedClusterIdentityEntry in openSealedBundle; re-checked as a last guard
      // because it becomes a write path.
      for (const name of Object.keys(clusterIdentityFiles).sort()) {
        const content = clusterIdentityFiles[name]
        if (content === undefined || !isAllowedClusterIdentityEntry(name)) continue
        const target = join(opts.stateDir, ...name.split('/'))
        mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
        if (existsSync(target)) {
          const undo = join(r.undoDir, ...name.split('/'))
          mkdirSync(dirname(undo), { recursive: true })
          copyFileSync(target, undo)
        }
        writeFileAtomic(target, content, { mode: 0o600 })
        restored.push(name)
        const botId = accountBotIdOf(name)
        if (botId !== null) restoredBots.add(botId)
      }
      // The account now lives on two computers: mark it shared so a -14 session takeover reads as a graceful
      // standby instead of an expired session (see daemon/polling-lifecycle.ts).
      for (const botId of restoredBots) {
        writeFileAtomic(join(opts.stateDir, ACCOUNTS_DIRNAME, botId, MULTIDEVICE_MARKER), '', { mode: 0o600 })
      }
    }

    const epochPath = join(opts.stateDir, CONTINUITY_EPOCH_FILENAME)
    if (existsSync(epochPath)) copyFileSync(epochPath, join(r.undoDir, CONTINUITY_EPOCH_FILENAME))
    writeJsonAtomic(epochPath, { clusterId: manifest.clusterId, epoch: manifest.epoch, restoredAt: (opts.now ?? new Date()).toISOString() }, { mode: 0o600 })

    return { ok: true, undoDir: r.undoDir, restored, manifest }
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

export function createSealedBundleAdapter(): ContinuityBundlePort {
  return { exportSealedBundle: opts => exportSealedBundle(opts), inspectSealedBundle, restoreSealedBundle }
}
