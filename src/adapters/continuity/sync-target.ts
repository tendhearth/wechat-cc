/**
 * sync-target — where sealed continuity bundles live off-machine.
 *
 *  - createDirSyncTarget: a directory (NAS mount, Syncthing / iCloud / Dropbox folder, USB disk).
 *  - createS3SyncTarget: any S3-compatible bucket (Cloudflare R2, MinIO, AWS S3, Backblaze B2),
 *    path-style addressing, AWS Signature Version 4 over plain `fetch` — no AWS SDK.
 *
 * Layout (both): `<clusterId>/epoch-<epoch>.wcc-bundle`, then `<clusterId>/latest.json` (the
 * pointer). Bundle first, pointer second. The target is untrusted: the bundle is sealed
 * (AES-256-GCM, see sealed-bundle.ts), and on the way back the pointer is validated (the key
 * must be exactly the one its epoch implies — no path games) and the bytes are SHA-256 checked.
 * `latest` never moves backwards in epoch: a fenced / stale primary can't overwrite a newer
 * snapshot (best-effort check; the daemon also stops publishing when not primary).
 */
import { createHash, createHmac } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { writeFileAtomic, writeJsonAtomic } from '../../lib/json-file'
import { readJsonFile } from '../../lib/read-json-file'
import type { ContinuityRemotePointer, ContinuitySyncTargetPort } from '../../ports/continuity-sync'

export const LATEST_POINTER_NAME = 'latest.json'

const CLUSTER_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const SHA256_HEX = /^[0-9a-f]{64}$/

/** A cluster id becomes a path segment / object key segment: keep it boring. */
export function isSafeClusterId(clusterId: unknown): clusterId is string {
  return typeof clusterId === 'string' && CLUSTER_ID.test(clusterId) && !clusterId.includes('..')
}

export function assertSafeClusterId(clusterId: unknown): asserts clusterId is string {
  if (!isSafeClusterId(clusterId)) {
    throw new TypeError(`continuity-sync: unsafe clusterId ${JSON.stringify(clusterId)} (use letters, digits, '.', '_', '-')`)
  }
}

function assertEpoch(epoch: unknown): asserts epoch is number {
  if (typeof epoch !== 'number' || !Number.isSafeInteger(epoch) || epoch < 1) throw new RangeError('continuity-sync: epoch must be a safe integer ≥ 1')
}

export function bundleObjectName(epoch: number): string {
  return `epoch-${epoch}.wcc-bundle`
}

function sha256Hex(bytes: Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex')
}

/** Validate an untrusted latest.json. `expectedKey(epoch)` is the only key the pointer may name. */
function parsePointer(raw: unknown, clusterId: string, expectedKey: (epoch: number) => string): ContinuityRemotePointer {
  const bad = (why: string): never => { throw new Error(`continuity-sync: invalid ${LATEST_POINTER_NAME} for ${clusterId}: ${why}`) }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return bad('not an object')
  const p = raw as Record<string, unknown>
  if (p.clusterId !== clusterId) return bad('clusterId mismatch')
  if (typeof p.epoch !== 'number' || !Number.isSafeInteger(p.epoch) || p.epoch < 1) return bad('epoch')
  if (p.key !== expectedKey(p.epoch)) return bad('key does not match epoch')
  if (typeof p.sha256 !== 'string' || !SHA256_HEX.test(p.sha256)) return bad('sha256')
  if (typeof p.bytes !== 'number' || !Number.isSafeInteger(p.bytes) || p.bytes < 0) return bad('bytes')
  if (typeof p.updatedAt !== 'string' || Number.isNaN(Date.parse(p.updatedAt))) return bad('updatedAt')
  return { clusterId, epoch: p.epoch, key: p.key, sha256: p.sha256, bytes: p.bytes, updatedAt: p.updatedAt }
}

function verifyBundle(pointer: ContinuityRemotePointer, bytes: Uint8Array): void {
  if (bytes.length !== pointer.bytes) throw new Error(`continuity-sync: ${pointer.key} is ${bytes.length} bytes, pointer says ${pointer.bytes}`)
  if (sha256Hex(bytes) !== pointer.sha256) throw new Error(`continuity-sync: ${pointer.key} sha-256 mismatch (corrupt or tampered)`)
}

function assertForward(existing: ContinuityRemotePointer | null, epoch: number): void {
  if (existing && existing.epoch > epoch) {
    throw new Error(`continuity-sync: refusing to move latest backwards (remote epoch ${existing.epoch} > ${epoch})`)
  }
}

// ── directory target ────────────────────────────────────────────────────────

export function createDirSyncTarget(rootDir: string): ContinuitySyncTargetPort {
  if (typeof rootDir !== 'string' || rootDir.trim() === '') throw new TypeError('continuity-sync: rootDir is required')
  const keyFor = (clusterId: string) => (epoch: number) => `${clusterId}/${bundleObjectName(epoch)}`

  function readPointer(clusterId: string): ContinuityRemotePointer | null {
    const p = join(rootDir, clusterId, LATEST_POINTER_NAME)
    if (!existsSync(p)) return null
    return parsePointer(readJsonFile(p), clusterId, keyFor(clusterId))
  }

  return {
    async putBundle({ clusterId, epoch, bundleBytes, now }) {
      assertSafeClusterId(clusterId)
      assertEpoch(epoch)
      assertForward(readPointer(clusterId), epoch)
      const name = bundleObjectName(epoch)
      writeFileAtomic(join(rootDir, clusterId, name), bundleBytes, { mode: 0o600 })
      const pointer: ContinuityRemotePointer = {
        clusterId, epoch, key: keyFor(clusterId)(epoch), sha256: sha256Hex(bundleBytes), bytes: bundleBytes.length,
        updatedAt: (now ?? new Date()).toISOString(),
      }
      writeJsonAtomic(join(rootDir, clusterId, LATEST_POINTER_NAME), pointer, { mode: 0o600 })
      return pointer
    },
    async getLatestBundle(clusterId) {
      assertSafeClusterId(clusterId)
      const pointer = readPointer(clusterId)
      if (!pointer) return null
      const bytes = new Uint8Array(readFileSync(join(rootDir, clusterId, bundleObjectName(pointer.epoch))))
      verifyBundle(pointer, bytes)
      return { pointer, bundleBytes: bytes }
    },
  }
}

// ── S3-compatible target (SigV4) ────────────────────────────────────────────

export interface S3SyncTargetConfig {
  /** e.g. https://<account>.r2.cloudflarestorage.com, http://127.0.0.1:9000 (MinIO), https://s3.us-east-1.amazonaws.com */
  endpoint: string
  bucket: string
  /** SigV4 region. R2 uses 'auto' (the fallback). */
  region?: string
  accessKeyId: string
  secretAccessKey: string
  /** Optional key prefix inside the bucket, e.g. 'tendhearth/continuity'. */
  prefix?: string
  fetchImpl?: typeof fetch
  now?: () => Date
}

/** RFC 3986 encoding of one path segment, as SigV4 wants it (unreserved chars stay, the rest %XX). */
function encodeSegment(s: string): string {
  return encodeURIComponent(s).replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
}

function hmac(key: Uint8Array | string, data: string): Buffer {
  return createHmac('sha256', key).update(data, 'utf8').digest()
}

/** `20261206T101500Z` */
export function amzDateOf(d: Date): string {
  return d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '')
}

export interface SigV4Request {
  method: string
  /** Already-encoded canonical path, e.g. `/bucket/a%20b/c`. */
  canonicalPath: string
  /** Already-encoded canonical query string (sorted), usually ''. */
  canonicalQuery?: string
  /** Headers to sign (names case-insensitive). Must include host, x-amz-date and x-amz-content-sha256. */
  headers: Record<string, string>
  payloadSha256: string
  region: string
  service: string
  accessKeyId: string
  secretAccessKey: string
  amzDate: string
}

/** AWS Signature Version 4 `Authorization` header value. */
export function signV4(r: SigV4Request): string {
  const entries = Object.entries(r.headers)
    .map(([k, v]) => [k.toLowerCase(), v.trim().replace(/\s+/g, ' ')] as const)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  const signedHeaders = entries.map(([k]) => k).join(';')
  const canonicalRequest = [
    r.method.toUpperCase(),
    r.canonicalPath,
    r.canonicalQuery ?? '',
    entries.map(([k, v]) => `${k}:${v}\n`).join(''),
    signedHeaders,
    r.payloadSha256,
  ].join('\n')
  const day = r.amzDate.slice(0, 8)
  const scope = `${day}/${r.region}/${r.service}/aws4_request`
  const stringToSign = ['AWS4-HMAC-SHA256', r.amzDate, scope, sha256Hex(canonicalRequest)].join('\n')
  const kDate = hmac(`AWS4${r.secretAccessKey}`, day)
  const kRegion = hmac(kDate, r.region)
  const kService = hmac(kRegion, r.service)
  const kSigning = hmac(kService, 'aws4_request')
  const signature = createHmac('sha256', kSigning).update(stringToSign, 'utf8').digest('hex')
  return `AWS4-HMAC-SHA256 Credential=${r.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`
}

function normalizePrefix(prefix: string | undefined): string[] {
  if (prefix === undefined) return []
  const segs = prefix.split('/').filter(s => s !== '')
  for (const s of segs) {
    if (s === '.' || s === '..' || s.includes('\\')) throw new TypeError(`continuity-sync: unsafe prefix ${JSON.stringify(prefix)}`)
  }
  return segs
}

export function createS3SyncTarget(cfg: S3SyncTargetConfig): ContinuitySyncTargetPort {
  let base: URL
  try { base = new URL(cfg.endpoint) } catch { throw new TypeError(`continuity-sync: invalid S3 endpoint ${JSON.stringify(cfg.endpoint)}`) }
  if (base.protocol !== 'https:' && base.protocol !== 'http:') throw new TypeError('continuity-sync: S3 endpoint must be http(s)')
  if (base.search || base.hash) throw new TypeError('continuity-sync: S3 endpoint must not carry a query or fragment')
  if (typeof cfg.bucket !== 'string' || cfg.bucket === '' || /[/\\]/.test(cfg.bucket)) throw new TypeError('continuity-sync: invalid bucket')
  if (!cfg.accessKeyId || !cfg.secretAccessKey) throw new TypeError('continuity-sync: S3 credentials are required')
  const region = cfg.region && cfg.region.trim() !== '' ? cfg.region : 'auto'
  const prefixSegs = normalizePrefix(cfg.prefix)
  const doFetch = cfg.fetchImpl ?? fetch
  const clock = cfg.now ?? (() => new Date())
  const basePath = base.pathname.replace(/\/+$/, '')

  /** Object key relative to the bucket. */
  const keyFor = (clusterId: string) => (epoch: number) => [...prefixSegs, clusterId, bundleObjectName(epoch)].join('/')
  const pointerKey = (clusterId: string) => [...prefixSegs, clusterId, LATEST_POINTER_NAME].join('/')

  async function request(method: 'GET' | 'PUT', key: string, body?: Uint8Array, contentType?: string): Promise<Response> {
    const canonicalPath = `${basePath}/${encodeSegment(cfg.bucket)}/${key.split('/').map(encodeSegment).join('/')}`
    const url = `${base.protocol}//${base.host}${canonicalPath}`
    const payloadSha256 = sha256Hex(body ?? new Uint8Array(0))
    const amzDate = amzDateOf(clock())
    const signed = { host: base.host, 'x-amz-content-sha256': payloadSha256, 'x-amz-date': amzDate }
    const authorization = signV4({
      method, canonicalPath, headers: signed, payloadSha256, region, service: 's3',
      accessKeyId: cfg.accessKeyId, secretAccessKey: cfg.secretAccessKey, amzDate,
    })
    // `host` is set by fetch from the URL (same value we signed); it can't be overridden there.
    const headers: Record<string, string> = { 'x-amz-content-sha256': payloadSha256, 'x-amz-date': amzDate, authorization }
    if (contentType) headers['content-type'] = contentType
    // Copy into a plain ArrayBuffer-backed view (BodyInit doesn't take a SharedArrayBuffer-backed one).
    return doFetch(url, { method, headers, ...(body ? { body: new Uint8Array(body) } : {}) })
  }

  async function failed(res: Response, what: string): Promise<never> {
    let detail = ''
    try { detail = (await res.text()).slice(0, 300) } catch { /* body unreadable */ }
    throw new Error(`continuity-sync: S3 ${what} failed: HTTP ${res.status}${detail ? ` ${detail}` : ''}`)
  }

  async function readPointer(clusterId: string): Promise<ContinuityRemotePointer | null> {
    const res = await request('GET', pointerKey(clusterId))
    if (res.status === 404) { await res.body?.cancel(); return null }
    if (!res.ok) return failed(res, `GET ${LATEST_POINTER_NAME}`)
    let raw: unknown
    try { raw = JSON.parse(await res.text()) } catch { throw new Error(`continuity-sync: ${LATEST_POINTER_NAME} for ${clusterId} is not JSON`) }
    return parsePointer(raw, clusterId, keyFor(clusterId))
  }

  return {
    async putBundle({ clusterId, epoch, bundleBytes, now }) {
      assertSafeClusterId(clusterId)
      assertEpoch(epoch)
      assertForward(await readPointer(clusterId), epoch)
      const key = keyFor(clusterId)(epoch)
      const put = await request('PUT', key, bundleBytes, 'application/octet-stream')
      if (!put.ok) return failed(put, `PUT ${key}`)
      await put.body?.cancel()
      const pointer: ContinuityRemotePointer = {
        clusterId, epoch, key, sha256: sha256Hex(bundleBytes), bytes: bundleBytes.length,
        updatedAt: (now ?? clock()).toISOString(),
      }
      const latest = await request('PUT', pointerKey(clusterId), new TextEncoder().encode(JSON.stringify(pointer, null, 2) + '\n'), 'application/json')
      if (!latest.ok) return failed(latest, `PUT ${LATEST_POINTER_NAME}`)
      await latest.body?.cancel()
      return pointer
    },
    async getLatestBundle(clusterId) {
      assertSafeClusterId(clusterId)
      const pointer = await readPointer(clusterId)
      if (!pointer) return null
      const res = await request('GET', pointer.key)
      if (!res.ok) return failed(res, `GET ${pointer.key}`)
      const bytes = new Uint8Array(await res.arrayBuffer())
      verifyBundle(pointer, bytes)
      return { pointer, bundleBytes: bytes }
    },
  }
}
