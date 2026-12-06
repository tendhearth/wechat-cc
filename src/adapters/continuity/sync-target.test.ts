import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { createHash, createHmac, randomBytes } from 'node:crypto'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { amzDateOf, createDirSyncTarget, createS3SyncTarget, signV4 } from './sync-target'

const temps: string[] = []
function tmp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix))
  temps.push(d)
  return d
}
afterEach(() => { for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true }) })

const sha = (b: Uint8Array | string) => createHash('sha256').update(b).digest('hex')

describe('createDirSyncTarget', () => {
  it('round-trips a bundle: epoch file + latest.json (0600), sha-256 verified on the way back', async () => {
    const root = tmp('sync-dir-')
    const t = createDirSyncTarget(root)
    const bytes = new Uint8Array(randomBytes(4096))
    const now = new Date('2026-12-06T10:00:00.000Z')
    const ptr = await t.putBundle({ clusterId: 'home-cluster', epoch: 3, bundleBytes: bytes, now })
    expect(ptr).toEqual({ clusterId: 'home-cluster', epoch: 3, key: 'home-cluster/epoch-3.wcc-bundle', sha256: sha(bytes), bytes: 4096, updatedAt: now.toISOString() })
    const bundlePath = join(root, 'home-cluster', 'epoch-3.wcc-bundle')
    expect(Buffer.compare(readFileSync(bundlePath), Buffer.from(bytes))).toBe(0)
    if (process.platform !== 'win32') {
      expect(statSync(bundlePath).mode & 0o777).toBe(0o600)
      expect(statSync(join(root, 'home-cluster', 'latest.json')).mode & 0o777).toBe(0o600)
    }
    const got = await t.getLatestBundle('home-cluster')
    expect(got?.pointer).toEqual(ptr)
    expect(Buffer.compare(Buffer.from(got!.bundleBytes), Buffer.from(bytes))).toBe(0)

    // a newer epoch moves latest forward
    const b2 = new Uint8Array(randomBytes(100))
    await t.putBundle({ clusterId: 'home-cluster', epoch: 4, bundleBytes: b2 })
    expect((await t.getLatestBundle('home-cluster'))?.pointer.epoch).toBe(4)
  })

  it('missing cluster ⇒ null', async () => {
    const t = createDirSyncTarget(tmp('sync-dir-'))
    expect(await t.getLatestBundle('nobody')).toBeNull()
  })

  it('detects a corrupted bundle (sha-256 mismatch) and a tampered pointer key', async () => {
    const root = tmp('sync-dir-')
    const t = createDirSyncTarget(root)
    const bytes = new Uint8Array(randomBytes(256))
    await t.putBundle({ clusterId: 'c1', epoch: 1, bundleBytes: bytes })
    const p = join(root, 'c1', 'epoch-1.wcc-bundle')
    const flipped = Buffer.from(bytes); flipped[10] = flipped[10]! ^ 0xff
    writeFileSync(p, flipped)
    await expect(t.getLatestBundle('c1')).rejects.toThrow(/sha-256 mismatch/)

    const latest = join(root, 'c1', 'latest.json')
    const ptr = JSON.parse(readFileSync(latest, 'utf8'))
    writeFileSync(latest, JSON.stringify({ ...ptr, key: '../../etc/passwd' }))
    await expect(t.getLatestBundle('c1')).rejects.toThrow(/key does not match/)
  })

  it('rejects unsafe clusterIds', async () => {
    const t = createDirSyncTarget(tmp('sync-dir-'))
    const b = new Uint8Array([1])
    for (const bad of ['..', '../x', 'a/b', 'a\\b', '', '.hidden', 'a..b']) {
      await expect(t.putBundle({ clusterId: bad, epoch: 1, bundleBytes: b })).rejects.toThrow(/unsafe clusterId/)
      await expect(t.getLatestBundle(bad)).rejects.toThrow(/unsafe clusterId/)
    }
  })

  it('refuses to move latest backwards in epoch', async () => {
    const t = createDirSyncTarget(tmp('sync-dir-'))
    await t.putBundle({ clusterId: 'c', epoch: 5, bundleBytes: new Uint8Array([1]) })
    await expect(t.putBundle({ clusterId: 'c', epoch: 4, bundleBytes: new Uint8Array([2]) })).rejects.toThrow(/backwards/)
    // same epoch re-publish is fine (periodic snapshots within one Hub epoch)
    await t.putBundle({ clusterId: 'c', epoch: 5, bundleBytes: new Uint8Array([3]) })
    expect(Array.from((await t.getLatestBundle('c'))!.bundleBytes)).toEqual([3])
  })
})

describe('signV4', () => {
  it('matches the AWS S3 SigV4 documentation vector (GET object with Range)', () => {
    const amzDate = '20130524T000000Z'
    const empty = sha('')
    const auth = signV4({
      method: 'GET', canonicalPath: '/test.txt', payloadSha256: empty, region: 'us-east-1', service: 's3',
      headers: { host: 'examplebucket.s3.amazonaws.com', range: 'bytes=0-9', 'x-amz-content-sha256': empty, 'x-amz-date': amzDate },
      accessKeyId: 'AKIAIOSFODNN7EXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY', amzDate,
    })
    expect(auth).toBe('AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, '
      + 'SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, '
      + 'Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41')
  })
  it('formats x-amz-date', () => {
    expect(amzDateOf(new Date('2026-12-06T10:15:30.123Z'))).toBe('20261206T101530Z')
  })
})

/** Independent SigV4 verifier (does not reuse the adapter's signer). */
function verifySigV4(req: IncomingMessage, body: Buffer, secret: string): string | null {
  const auth = String(req.headers.authorization ?? '')
  const m = /^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]+)\/s3\/aws4_request, SignedHeaders=([a-z0-9;-]+), Signature=([0-9a-f]{64})$/.exec(auth)
  if (!m) return 'malformed authorization'
  const [, , day, region, signedHeaders, signature] = m
  const amzDate = String(req.headers['x-amz-date'] ?? '')
  if (!/^\d{8}T\d{6}Z$/.test(amzDate) || amzDate.slice(0, 8) !== day) return 'bad x-amz-date'
  const payloadHash = String(req.headers['x-amz-content-sha256'] ?? '')
  if (payloadHash !== sha(body)) return 'x-amz-content-sha256 does not match body'
  const names = signedHeaders!.split(';')
  for (const required of ['host', 'x-amz-content-sha256', 'x-amz-date']) if (!names.includes(required)) return `${required} not signed`
  const canonicalHeaders = names.map(n => `${n}:${String(req.headers[n] ?? '').trim()}\n`).join('')
  const url = new URL(req.url ?? '/', 'http://x')
  const creq = [req.method, url.pathname, '', canonicalHeaders, signedHeaders, payloadHash].join('\n')
  const scope = `${day}/${region}/s3/aws4_request`
  const sts = ['AWS4-HMAC-SHA256', amzDate, scope, sha(creq)].join('\n')
  let k: Buffer = createHmac('sha256', `AWS4${secret}`).update(day!).digest()
  for (const part of [region!, 's3', 'aws4_request']) k = createHmac('sha256', k).update(part).digest()
  const expected = createHmac('sha256', k).update(sts).digest('hex')
  return expected === signature ? null : 'signature mismatch'
}

describe('createS3SyncTarget (against a local S3-ish server)', () => {
  const SECRET = 'test-secret-key/with+symbols'
  const objects = new Map<string, Buffer>()
  const seen: Array<{ method: string; path: string; region: string; amzDate: string }> = []
  let server: Server
  let endpoint = ''

  beforeAll(async () => {
    server = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', c => chunks.push(c))
      req.on('end', () => {
        const body = Buffer.concat(chunks)
        const problem = verifySigV4(req, body, SECRET)
        if (problem) { res.writeHead(403, { 'content-type': 'text/plain' }); res.end(problem); return }
        const path = decodeURIComponent(new URL(req.url ?? '/', 'http://x').pathname)
        const region = /Credential=[^/]+\/\d{8}\/([^/]+)\//.exec(String(req.headers.authorization))![1]!
        seen.push({ method: req.method!, path, region, amzDate: String(req.headers['x-amz-date']) })
        if (req.method === 'PUT') { objects.set(path, body); res.writeHead(200); res.end(); return }
        if (req.method === 'GET') {
          const o = objects.get(path)
          if (!o) { res.writeHead(404, { 'content-type': 'application/xml' }); res.end('<Error><Code>NoSuchKey</Code></Error>'); return }
          res.writeHead(200, { 'content-type': 'application/octet-stream' }); res.end(o); return
        }
        res.writeHead(405); res.end()
      })
    })
    await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()))
    const addr = server.address()
    if (!addr || typeof addr === 'string') throw new Error('no address')
    endpoint = `http://127.0.0.1:${addr.port}`
  })
  afterAll(() => new Promise<void>(r => server.close(() => r())))

  it('signs every request (SigV4) and round-trips PUT → GET, bundle before latest.json', async () => {
    objects.clear(); seen.length = 0
    const fixed = new Date('2026-12-06T10:15:30.000Z')
    const t = createS3SyncTarget({ endpoint, bucket: 'wcc-bucket', accessKeyId: 'AKIDTEST', secretAccessKey: SECRET, prefix: '/tendhearth/continuity/', now: () => fixed })
    const bytes = new Uint8Array(randomBytes(8192))
    const ptr = await t.putBundle({ clusterId: 'home', epoch: 7, bundleBytes: bytes })
    expect(ptr).toMatchObject({ clusterId: 'home', epoch: 7, key: 'tendhearth/continuity/home/epoch-7.wcc-bundle', sha256: sha(bytes), bytes: 8192, updatedAt: fixed.toISOString() })
    const puts = seen.filter(s => s.method === 'PUT').map(s => s.path)
    expect(puts).toEqual(['/wcc-bucket/tendhearth/continuity/home/epoch-7.wcc-bundle', '/wcc-bucket/tendhearth/continuity/home/latest.json'])
    expect(seen.every(s => s.region === 'auto' && s.amzDate === '20261206T101530Z')).toBe(true)
    expect(JSON.parse(objects.get('/wcc-bucket/tendhearth/continuity/home/latest.json')!.toString('utf8'))).toEqual(ptr)

    const got = await t.getLatestBundle('home')
    expect(got?.pointer).toEqual(ptr)
    expect(Buffer.compare(Buffer.from(got!.bundleBytes), Buffer.from(bytes))).toBe(0)
  })

  it('missing latest.json (404) ⇒ null', async () => {
    const t = createS3SyncTarget({ endpoint, bucket: 'wcc-bucket', region: 'us-east-1', accessKeyId: 'AKIDTEST', secretAccessKey: SECRET })
    expect(await t.getLatestBundle('never-published')).toBeNull()
    expect(seen.at(-1)?.region).toBe('us-east-1')
  })

  it('a corrupted remote bundle fails sha-256 verification', async () => {
    objects.clear()
    const t = createS3SyncTarget({ endpoint, bucket: 'b', accessKeyId: 'AKIDTEST', secretAccessKey: SECRET })
    await t.putBundle({ clusterId: 'c', epoch: 1, bundleBytes: new Uint8Array(randomBytes(64)) })
    const obj = objects.get('/b/c/epoch-1.wcc-bundle')!
    obj[0] = obj[0]! ^ 0xff
    await expect(t.getLatestBundle('c')).rejects.toThrow(/sha-256 mismatch/)
  })

  it('wrong secret ⇒ the server refuses (403) and the error surfaces', async () => {
    const t = createS3SyncTarget({ endpoint, bucket: 'b', accessKeyId: 'AKIDTEST', secretAccessKey: 'wrong' })
    await expect(t.putBundle({ clusterId: 'c', epoch: 9, bundleBytes: new Uint8Array([1]) })).rejects.toThrow(/HTTP 403/)
  })

  it('validates config and clusterId', () => {
    expect(() => createS3SyncTarget({ endpoint: 'not a url', bucket: 'b', accessKeyId: 'a', secretAccessKey: 's' })).toThrow(/endpoint/)
    expect(() => createS3SyncTarget({ endpoint, bucket: 'a/b', accessKeyId: 'a', secretAccessKey: 's' })).toThrow(/bucket/)
    expect(() => createS3SyncTarget({ endpoint, bucket: 'b', accessKeyId: 'a', secretAccessKey: 's', prefix: 'x/../y' })).toThrow(/prefix/)
    const t = createS3SyncTarget({ endpoint, bucket: 'b', accessKeyId: 'a', secretAccessKey: 's' })
    return expect(t.getLatestBundle('../escape')).rejects.toThrow(/unsafe clusterId/)
  })
})
