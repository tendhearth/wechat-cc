import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { openSqlite, type SqlDatabase } from '../../lib/runtime/sqlite'
import { spawnSync } from '../../lib/runtime/process'
import {
  CONTINUITY_EPOCH_FILENAME,
  createSealedBundleAdapter,
  exportSealedBundle,
  inspectSealedBundle,
  openSealedBundle,
  restoreSealedBundle,
} from './sealed-bundle'

const SECRET_ENV = 'ANTHROPIC_API_KEY=sk-never-leave-this-machine'
const SECRET_TOKEN = 'loopback-token-never-exported'
const LOCK_MARK = 'pid-lock-never-exported'
const RELAY_ID = '{"seed":"relay-seed-base64","v":2}'
const DEVICES = '{"devices":[{"id":"phone-1","token":"t1"}]}'

const temps: string[] = []
function tmp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix))
  temps.push(d)
  return d
}

function seedStateDir(): string {
  const dir = tmp('continuity-src-')
  const db = openSqlite(join(dir, 'wechat-cc.db'))
  db.exec("PRAGMA journal_mode = WAL; CREATE TABLE t (v TEXT); INSERT INTO t VALUES ('主库数据')")
  db.close()
  mkdirSync(join(dir, 'memory', 'chat1', 'notes'), { recursive: true })
  writeFileSync(join(dir, 'memory', 'chat1', 'profile.md'), '# 记忆')
  writeFileSync(join(dir, 'memory', 'chat1', 'notes', 'a.md'), '笔记')
  writeFileSync(join(dir, 'agent-config.json'), '{"provider":"claude"}')
  writeFileSync(join(dir, 'relay-identity.json'), RELAY_ID)
  writeFileSync(join(dir, 'settings-devices.json'), DEVICES)
  // never-export, deliberately present
  writeFileSync(join(dir, 'daemon.env'), SECRET_ENV)
  writeFileSync(join(dir, 'internal-api-info.json'), JSON.stringify({ token: SECRET_TOKEN }))
  writeFileSync(join(dir, 'daemon.lock'), LOCK_MARK)
  return dir
}

/** Path → sha256 of every file under dir (dirs as markers), for "untouched" assertions. */
function snapshotTree(dir: string): Record<string, string> {
  const out: Record<string, string> = {}
  const walk = (d: string): void => {
    for (const name of readdirSync(d)) {
      const p = join(d, name)
      const rel = relative(dir, p)
      if (statSync(p).isDirectory()) { out[rel + '/'] = 'dir'; walk(p) }
      else out[rel] = createHash('sha256').update(readFileSync(p)).digest('hex')
    }
  }
  walk(dir)
  return out
}

function readEnvelope(path: string): Record<string, any> {
  return JSON.parse(readFileSync(path, 'utf8'))
}
function writeEnvelope(path: string, env: unknown): void {
  writeFileSync(path, JSON.stringify(env))
}

describe('sealed continuity bundle', () => {
  let src: string
  let out: string
  let masterKey: Uint8Array
  let live: SqlDatabase | null = null

  beforeEach(() => {
    src = seedStateDir()
    out = join(tmp('continuity-out-'), 'cluster.sealed.json')
    masterKey = new Uint8Array(randomBytes(32))
  })
  afterEach(() => {
    live?.close()
    live = null
    for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true })
  })

  async function exportAt(epoch: number, extra: Partial<Parameters<typeof exportSealedBundle>[0]> = {}) {
    return exportSealedBundle({
      stateDir: src, outPath: out, masterKey, clusterId: 'cluster-a', sourceComputerId: 'mac-mini',
      epoch, includeClusterIdentity: true, now: new Date('2026-12-05T03:00:00Z'), ...extra,
    })
  }

  it('round-trips a live WAL db + memory/ + cluster identity through export, inspect, restore', async () => {
    // Keep a writer open with checkpointing off so the newest row lives only in the -wal file.
    live = openSqlite(join(src, 'wechat-cc.db'))
    live.exec('PRAGMA wal_autocheckpoint = 0')
    live.exec("INSERT INTO t VALUES ('只在 WAL 里')")
    expect(statSync(join(src, 'wechat-cc.db-wal')).size).toBeGreaterThan(0)

    const exp = await exportAt(2)
    expect(exp.header).toEqual({ v: 1, clusterId: 'cluster-a', epoch: 2, createdAt: '2026-12-05T03:00:00.000Z', includesClusterIdentity: true })
    expect(exp.manifest.archiveSha256).toMatch(/^[0-9a-f]{64}$/)
    expect(exp.manifest.entries).toEqual(expect.arrayContaining(['wechat-cc.db', 'memory', 'agent-config.json']))
    expect(exp.clusterIdentityFiles.sort()).toEqual(['relay-identity.json', 'settings-devices.json'])
    if (process.platform !== 'win32') expect(statSync(out).mode & 0o777).toBe(0o600)
    // Nothing secret in the clear.
    const onDisk = readFileSync(out, 'utf8')
    for (const s of ['relay-seed-base64', 'phone-1', '记忆', 'mac-mini']) expect(onDisk).not.toContain(s)

    const target = tmp('continuity-dst-')
    const before = snapshotTree(target)
    const insp = await inspectSealedBundle({ bundlePath: out, masterKey, stateDir: target })
    expect(insp).toMatchObject({ ok: true, currentEpoch: 0, epochAllowed: true, manifest: exp.manifest })
    if (insp.ok) expect(insp.clusterIdentityFiles.sort()).toEqual(['relay-identity.json', 'settings-devices.json'])
    expect(snapshotTree(target)).toEqual(before)   // inspect never mutates

    const r = await restoreSealedBundle({ stateDir: target, bundlePath: out, masterKey, now: new Date('2026-12-05T04:00:00Z') })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.restored).toEqual(expect.arrayContaining(['wechat-cc.db', 'memory', 'agent-config.json', 'relay-identity.json', 'settings-devices.json']))

    const db = openSqlite(join(target, 'wechat-cc.db'), { readonly: true })
    const rows = db.prepare('SELECT v FROM t ORDER BY rowid').all() as { v: string }[]
    db.close()
    expect(rows.map(x => x.v)).toEqual(['主库数据', '只在 WAL 里'])
    expect(readFileSync(join(target, 'memory', 'chat1', 'profile.md'), 'utf8')).toBe('# 记忆')
    expect(readFileSync(join(target, 'memory', 'chat1', 'notes', 'a.md'), 'utf8')).toBe('笔记')
    expect(readFileSync(join(target, 'relay-identity.json'), 'utf8')).toBe(RELAY_ID)
    expect(readFileSync(join(target, 'settings-devices.json'), 'utf8')).toBe(DEVICES)
    if (process.platform !== 'win32') expect(statSync(join(target, 'relay-identity.json')).mode & 0o777).toBe(0o600)
    expect(JSON.parse(readFileSync(join(target, CONTINUITY_EPOCH_FILENAME), 'utf8')))
      .toEqual({ clusterId: 'cluster-a', epoch: 2, restoredAt: '2026-12-05T04:00:00.000Z' })
    for (const f of ['daemon.env', 'internal-api-info.json', 'daemon.lock']) expect(existsSync(join(target, f))).toBe(false)
  })

  it('saves pre-existing identity + epoch files into undoDir before replacing them', async () => {
    await exportAt(3)
    const target = tmp('continuity-dst-')
    writeFileSync(join(target, 'relay-identity.json'), '{"old":true}')
    writeFileSync(join(target, CONTINUITY_EPOCH_FILENAME), JSON.stringify({ clusterId: 'cluster-a', epoch: 2 }))
    const r = await restoreSealedBundle({ stateDir: target, bundlePath: out, masterKey })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(readFileSync(join(r.undoDir, 'relay-identity.json'), 'utf8')).toBe('{"old":true}')
    expect(JSON.parse(readFileSync(join(r.undoDir, CONTINUITY_EPOCH_FILENAME), 'utf8')).epoch).toBe(2)
    expect(readFileSync(join(target, 'relay-identity.json'), 'utf8')).toBe(RELAY_ID)
  })

  it('without includeClusterIdentity, identity files stay home', async () => {
    const exp = await exportAt(1, { includeClusterIdentity: false })
    expect(exp.header.includesClusterIdentity).toBe(false)
    expect(exp.clusterIdentityFiles).toEqual([])
    const opened = openSealedBundle(out, masterKey)
    expect(opened.ok && opened.bundle.clusterIdentityFiles).toEqual({})
    const target = tmp('continuity-dst-')
    expect((await restoreSealedBundle({ stateDir: target, bundlePath: out, masterKey })).ok).toBe(true)
    expect(existsSync(join(target, 'relay-identity.json'))).toBe(false)
  })

  it('never exports daemon.env / internal-api-info.json / daemon.lock, even when present', async () => {
    await exportAt(1)
    const opened = openSealedBundle(out, masterKey)
    expect(opened.ok).toBe(true)
    if (!opened.ok) return
    const { manifest, archive, clusterIdentityFiles } = opened.bundle
    const banned = ['daemon.env', 'internal-api-info.json', 'daemon.lock']
    for (const b of banned) {
      expect(manifest.entries).not.toContain(b)
      expect(Object.keys(clusterIdentityFiles)).not.toContain(b)
    }
    const archivePath = join(tmp('continuity-archive-'), 'a.tar.gz')
    writeFileSync(archivePath, archive)
    const listing = spawnSync(['tar', '-tzf', archivePath]).stdout.toString()
    for (const b of banned) expect(listing).not.toContain(b)
    // Belt and braces: the secret bytes appear nowhere in the decrypted payload.
    const everything = gunzipSync(archive).toString('latin1') + JSON.stringify(clusterIdentityFiles) + JSON.stringify(manifest)
    for (const s of [SECRET_ENV, SECRET_TOKEN, LOCK_MARK]) expect(everything).not.toContain(s)
  })

  describe('authentication', () => {
    it('flipped ciphertext byte ⇒ auth_failed, target untouched', async () => {
      await exportAt(1)
      const env = readEnvelope(out)
      const ct = Buffer.from(env.ct, 'base64url')
      ct[Math.floor(ct.length / 2)]! ^= 0x01
      env.ct = ct.toString('base64url')
      writeEnvelope(out, env)
      const target = tmp('continuity-dst-')
      writeFileSync(join(target, 'agent-config.json'), '{"keep":true}')
      const before = snapshotTree(target)
      expect(await inspectSealedBundle({ bundlePath: out, masterKey })).toEqual({ ok: false, error: 'auth_failed' })
      expect(await restoreSealedBundle({ stateDir: target, bundlePath: out, masterKey })).toEqual({ ok: false, error: 'auth_failed' })
      expect(snapshotTree(target)).toEqual(before)
    })

    it('flipped auth tag ⇒ auth_failed', async () => {
      await exportAt(1)
      const env = readEnvelope(out)
      const ct = Buffer.from(env.ct, 'base64url')
      ct[ct.length - 1]! ^= 0x80
      env.ct = ct.toString('base64url')
      writeEnvelope(out, env)
      expect(await inspectSealedBundle({ bundlePath: out, masterKey })).toEqual({ ok: false, error: 'auth_failed' })
    })

    it.each([
      ['epoch bumped', (h: any) => { h.epoch = 99 }],
      ['epoch lowered', (h: any) => { h.epoch = 1 }],
      ['clusterId swapped', (h: any) => { h.clusterId = 'cluster-evil' }],
      ['identity flag flipped', (h: any) => { h.includesClusterIdentity = false }],
      ['createdAt edited', (h: any) => { h.createdAt = '2030-01-01T00:00:00.000Z' }],
    ])('header (AAD) tampering — %s ⇒ auth_failed', async (_label, mutate) => {
      await exportAt(5)
      const env = readEnvelope(out)
      mutate(env.header)
      writeEnvelope(out, env)
      const target = tmp('continuity-dst-')
      const before = snapshotTree(target)
      expect(await inspectSealedBundle({ bundlePath: out, masterKey })).toEqual({ ok: false, error: 'auth_failed' })
      expect(await restoreSealedBundle({ stateDir: target, bundlePath: out, masterKey })).toEqual({ ok: false, error: 'auth_failed' })
      expect(snapshotTree(target)).toEqual(before)
    })

    it('tampered salt or nonce ⇒ auth_failed', async () => {
      await exportAt(1)
      const original = readEnvelope(out)
      for (const field of ['salt', 'nonce'] as const) {
        const env = { ...original }
        const b = Buffer.from(env[field], 'base64url')
        b[0]! ^= 0xff
        env[field] = b.toString('base64url')
        writeEnvelope(out, env)
        expect(await inspectSealedBundle({ bundlePath: out, masterKey })).toEqual({ ok: false, error: 'auth_failed' })
      }
    })

    it('wrong masterKey ⇒ auth_failed', async () => {
      await exportAt(1)
      const wrong = new Uint8Array(randomBytes(32))
      const target = tmp('continuity-dst-')
      expect(await inspectSealedBundle({ bundlePath: out, masterKey: wrong })).toEqual({ ok: false, error: 'auth_failed' })
      expect(await restoreSealedBundle({ stateDir: target, bundlePath: out, masterKey: wrong })).toEqual({ ok: false, error: 'auth_failed' })
      expect(readdirSync(target)).toEqual([])
    })

    it('malformed envelopes ⇒ corrupt_bundle', async () => {
      await exportAt(1)
      const good = readEnvelope(out)
      const cases: unknown[] = [
        'not json at all',
        { ...good, header: { ...good.header, v: 2 } },
        { ...good, header: { ...good.header, epoch: 'seven' } },
        { ...good, salt: 'c2hvcnQ' },
        { ...good, nonce: '!!!' },
        { ...good, ct: '' },
      ]
      for (const c of cases) {
        if (typeof c === 'string') writeFileSync(out, c)
        else writeEnvelope(out, c)
        const r = await inspectSealedBundle({ bundlePath: out, masterKey })
        expect(r.ok).toBe(false)
        if (!r.ok) expect(r.error).toBe('corrupt_bundle')
      }
      const missing = await inspectSealedBundle({ bundlePath: join(tmpdir(), 'no-such-bundle-' + Date.now()), masterKey })
      expect(missing.ok === false && missing.error).toBe('corrupt_bundle')
    })
  })

  describe('epoch', () => {
    it('refuses to restore an older epoch over a newer one; force overrides', async () => {
      const target = tmp('continuity-dst-')
      const newer = join(tmp('continuity-out-'), 'e5.json')
      const older = join(tmp('continuity-out-'), 'e3.json')
      await exportAt(5, { outPath: newer })
      writeFileSync(join(src, 'memory', 'chat1', 'profile.md'), '# 旧记忆')
      await exportAt(3, { outPath: older })

      expect((await restoreSealedBundle({ stateDir: target, bundlePath: newer, masterKey, now: new Date('2026-12-05T05:00:00Z') })).ok).toBe(true)
      const afterNewer = snapshotTree(target)

      expect(await inspectSealedBundle({ bundlePath: older, masterKey, stateDir: target }))
        .toMatchObject({ ok: true, currentEpoch: 5, epochAllowed: false })
      expect(await restoreSealedBundle({ stateDir: target, bundlePath: older, masterKey }))
        .toEqual({ ok: false, error: 'epoch_regression', currentEpoch: 5, incomingEpoch: 3 })
      expect(snapshotTree(target)).toEqual(afterNewer)

      // Same epoch again is fine (idempotent re-apply).
      expect((await restoreSealedBundle({ stateDir: target, bundlePath: newer, masterKey, now: new Date('2026-12-05T05:00:01Z') })).ok).toBe(true)

      const forced = await restoreSealedBundle({ stateDir: target, bundlePath: older, masterKey, force: true, now: new Date('2026-12-05T05:00:02Z') })
      expect(forced.ok).toBe(true)
      expect(readFileSync(join(target, 'memory', 'chat1', 'profile.md'), 'utf8')).toBe('# 旧记忆')
      expect(JSON.parse(readFileSync(join(target, CONTINUITY_EPOCH_FILENAME), 'utf8')).epoch).toBe(3)
    })

    it('unreadable epoch record refuses without force', async () => {
      await exportAt(2)
      const target = tmp('continuity-dst-')
      writeFileSync(join(target, CONTINUITY_EPOCH_FILENAME), '{ half a fi')
      const r = await restoreSealedBundle({ stateDir: target, bundlePath: out, masterKey })
      expect(r.ok === false && r.error).toBe('epoch_state_unreadable')
      expect((await restoreSealedBundle({ stateDir: target, bundlePath: out, masterKey, force: true })).ok).toBe(true)
    })
  })

  it('daemon_running refusal leaves stateDir untouched (checked before reading the bundle)', async () => {
    await exportAt(1)
    const target = seedStateDir()
    const before = snapshotTree(target)
    let probes = 0
    const r = await restoreSealedBundle({ stateDir: target, bundlePath: out, masterKey, daemonRunning: () => { probes++; return true } })
    expect(r).toEqual({ ok: false, error: 'daemon_running' })
    expect(probes).toBe(1)
    expect(snapshotTree(target)).toEqual(before)
    // Even a bogus bundle path gets daemon_running first.
    expect(await restoreSealedBundle({ stateDir: target, bundlePath: '/nope', masterKey, daemonRunning: () => true }))
      .toEqual({ ok: false, error: 'daemon_running' })
  })

  describe('export input validation', () => {
    it.each([
      ['short key', { masterKey: new Uint8Array(16) }],
      ['epoch 0', { epoch: 0 }],
      ['fractional epoch', { epoch: 1.5 }],
      ['unsafe epoch', { epoch: Number.MAX_SAFE_INTEGER + 1 }],
      ['empty clusterId', { clusterId: '' }],
      ['empty sourceComputerId', { sourceComputerId: '  ' }],
    ])('rejects %s and writes nothing', async (_label, bad) => {
      await expect(exportAt(1, bad as never)).rejects.toThrow()
      expect(existsSync(out)).toBe(false)
    })
  })

  it('refuses to seal if a backup archive ever contains a never-export file (defence in depth)', async () => {
    // Simulate a future allowlist regression: the backup step hands back an archive holding daemon.env.
    const evilStaging = tmp('continuity-evil-')
    writeFileSync(join(evilStaging, 'daemon.env'), SECRET_ENV)
    const fakeBackup = async ({ outDir }: { stateDir: string; outDir?: string }) => {
      const path = join(outDir!, 'evil.tar.gz')
      spawnSync(['tar', '-czf', path, '-C', evilStaging, 'daemon.env'])
      return { path, bytes: statSync(path).size, entries: [] }
    }
    await expect(exportSealedBundle(
      { stateDir: src, outPath: out, masterKey, clusterId: 'c', sourceComputerId: 'pc', epoch: 1 },
      { createBackup: fakeBackup },
    )).rejects.toThrow(/never-export/)
    expect(existsSync(out)).toBe(false)
  })

  it('createSealedBundleAdapter exposes the port', async () => {
    const port = createSealedBundleAdapter()
    await port.exportSealedBundle({ stateDir: src, outPath: out, masterKey, clusterId: 'c', sourceComputerId: 'pc', epoch: 1 })
    const r = await port.inspectSealedBundle({ bundlePath: out, masterKey })
    expect(r.ok && r.manifest.clusterId).toBe('c')
  })
})
