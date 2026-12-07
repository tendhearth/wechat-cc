import { afterEach, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { backupCmd, daemonRunningIn, runBackupInspect, runBackupKeygen, runBackupSeal, runBackupUnseal, type BackupCliIo } from './backup'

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

function io(): BackupCliIo & { out: string[]; err: string[] } {
  const out: string[] = [], err: string[] = []
  return { out, err, log: l => out.push(l), error: l => err.push(l) }
}

function seed(note: string, extra: Record<string, unknown> = {}): string {
  const dir = tmp('backup-cli-')
  mkdirSync(join(dir, 'memory', 'c1'), { recursive: true })
  writeFileSync(join(dir, 'memory', 'c1', 'profile.md'), note)
  writeFileSync(join(dir, 'agent-config.json'), JSON.stringify({ provider: 'claude', ...extra }))
  writeFileSync(join(dir, 'relay-identity.json'), '{"seed":"s"}')
  return dir
}

describe('backup CLI: subcommand table', () => {
  it('keeps create / list / restore and adds keygen / seal / inspect / unseal', async () => {
    const sub = typeof backupCmd.subCommands === 'function' ? await backupCmd.subCommands() : await backupCmd.subCommands
    expect(Object.keys(sub ?? {})).toEqual(['create', 'list', 'restore', 'keygen', 'seal', 'inspect', 'unseal'])
  })
})

describe('backup keygen', () => {
  it('writes a 32-byte base64url key (0600) to STATE_DIR/continuity.key; refuses to overwrite without --force', async () => {
    const dir = tmp('backup-keygen-')
    const a = io()
    expect(await runBackupKeygen({ stateDir: dir }, a)).toBe(0)
    const p = join(dir, 'continuity.key')
    const text = readFileSync(p, 'utf8').trim()
    expect(text).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(Buffer.from(text, 'base64url')).toHaveLength(32)
    if (process.platform !== 'win32') expect(statSync(p).mode & 0o777).toBe(0o600)
    expect(a.out.join('\n')).not.toContain(text) // the key itself is never printed

    const b = io()
    expect(await runBackupKeygen({ stateDir: dir }, b)).toBe(1)
    expect(b.err.join('\n')).toMatch(/already exists/)
    expect(readFileSync(p, 'utf8').trim()).toBe(text)

    const c = io()
    expect(await runBackupKeygen({ stateDir: dir, force: true, json: true }, c)).toBe(0)
    expect(JSON.parse(c.out[0]!)).toEqual({ ok: true, path: p })
    expect(readFileSync(p, 'utf8').trim()).not.toBe(text)
  })

  it('--out writes elsewhere', async () => {
    const dir = tmp('backup-keygen-')
    const out = join(tmp('backup-keyout-'), 'k', 'owner.key')
    expect(await runBackupKeygen({ stateDir: dir, out }, io())).toBe(0)
    expect(existsSync(out)).toBe(true)
    expect(existsSync(join(dir, 'continuity.key'))).toBe(false)
  })
})

describe('backup seal → inspect → unseal', () => {
  it('round-trips between two state dirs sharing a key file', async () => {
    const src = seed('原机记忆')
    const keyFile = join(tmp('backup-key-'), 'owner.key')
    expect(await runBackupKeygen({ stateDir: src, out: keyFile }, io())).toBe(0)

    const s = io()
    const bundle = join(tmp('backup-out-'), 'home.wcc-bundle')
    expect(await runBackupSeal({ stateDir: src, keyFile, cluster: 'home', epoch: '3', includeIdentity: true, out: bundle, json: true }, s)).toBe(0)
    const sealed = JSON.parse(s.out[0]!)
    expect(sealed).toMatchObject({ ok: true, path: bundle, header: { clusterId: 'home', epoch: 3, includesClusterIdentity: true }, clusterIdentityFiles: ['relay-identity.json'] })
    expect(readFileSync(bundle, 'utf8')).not.toContain('原机记忆')

    const dst = seed('新机')
    const i = io()
    expect(await runBackupInspect({ stateDir: dst, file: bundle, keyFile }, i)).toBe(0)
    const text = i.out.join('\n')
    expect(text).toContain('home')
    expect(text).toMatch(/epoch\s+3/)
    expect(text).toContain('可恢复    ✓')

    const ij = io()
    expect(await runBackupInspect({ stateDir: dst, file: bundle, keyFile, json: true }, ij)).toBe(0)
    expect(JSON.parse(ij.out[0]!)).toMatchObject({ ok: true, epochAllowed: true, currentEpoch: 0, header: { epoch: 3 } })

    const u = io()
    expect(await runBackupUnseal({ stateDir: dst, file: bundle, keyFile, daemonRunning: () => false }, u)).toBe(0)
    expect(u.out.join('\n')).toMatch(/已恢复/)
    expect(readFileSync(join(dst, 'memory', 'c1', 'profile.md'), 'utf8')).toBe('原机记忆')
    expect(JSON.parse(readFileSync(join(dst, 'continuity-epoch.json'), 'utf8')).epoch).toBe(3)

    // now an older bundle is a regression: inspect says so, unseal refuses without --force
    const old = join(tmp('backup-out-'), 'old.wcc-bundle')
    expect(await runBackupSeal({ stateDir: src, keyFile, cluster: 'home', epoch: '2', out: old }, io())).toBe(0)
    const i2 = io()
    expect(await runBackupInspect({ stateDir: dst, file: old, keyFile }, i2)).toBe(0)
    expect(i2.out.join('\n')).toMatch(/本机已是 epoch 3/)
    const u2 = io()
    expect(await runBackupUnseal({ stateDir: dst, file: old, keyFile, daemonRunning: () => false }, u2)).toBe(1)
    expect(u2.err.join('\n')).toMatch(/--force/)
    // a distinct `now`: restore-undo-<stamp> has one-second resolution
    expect(await runBackupUnseal({ stateDir: dst, file: old, keyFile, force: true, daemonRunning: () => false, now: new Date(Date.now() + 5_000) }, io())).toBe(0)
    expect(JSON.parse(readFileSync(join(dst, 'continuity-epoch.json'), 'utf8')).epoch).toBe(2)
  })

  it('seal falls back to continuity_sync config + STATE_DIR/continuity.key + local epoch, default out under backups/', async () => {
    const src = seed('x', { continuity_sync: { clusterId: 'cfg-cluster', target: { kind: 'dir', dirPath: 'remote' } } })
    expect(await runBackupKeygen({ stateDir: src }, io())).toBe(0)
    const s = io()
    expect(await runBackupSeal({ stateDir: src, json: true, now: new Date('2026-12-06T10:00:00Z') }, s)).toBe(0)
    const r = JSON.parse(s.out[0]!)
    expect(r.header).toMatchObject({ clusterId: 'cfg-cluster', epoch: 1, includesClusterIdentity: false })
    expect(r.path).toBe(join(src, 'backups', 'continuity-cfg-cluster-epoch-1-2026-12-06-100000.wcc-bundle'))
    expect(readdirSync(join(src, 'backups'))).toContain('continuity-cfg-cluster-epoch-1-2026-12-06-100000.wcc-bundle')
  })

  it('seal: missing cluster / unsafe cluster / bad epoch / no key ⇒ exit 1 with a reason', async () => {
    const src = seed('x')
    let e = io()
    expect(await runBackupSeal({ stateDir: src }, e)).toBe(1)
    expect(e.err.join('\n')).toMatch(/--cluster/)
    e = io()
    expect(await runBackupSeal({ stateDir: src, cluster: '../evil' }, e)).toBe(1)
    expect(e.err.join('\n')).toMatch(/不安全/)
    e = io()
    expect(await runBackupSeal({ stateDir: src, cluster: 'ok', epoch: '0' }, e)).toBe(1)
    expect(e.err.join('\n')).toMatch(/--epoch/)
    e = io()
    expect(await runBackupSeal({ stateDir: src, cluster: 'ok', epoch: '1' }, e)).toBe(1)
    expect(e.err.join('\n')).toMatch(/没有主密钥/)
  })

  it('inspect / unseal with the wrong key ⇒ auth failure; unseal checks the daemon before anything else', async () => {
    const src = seed('x')
    const keyFile = join(tmp('backup-key-'), 'a.key')
    const wrong = join(tmp('backup-key-'), 'b.key')
    await runBackupKeygen({ stateDir: src, out: keyFile }, io())
    await runBackupKeygen({ stateDir: src, out: wrong }, io())
    const bundle = join(tmp('backup-out-'), 'b.wcc-bundle')
    expect(await runBackupSeal({ stateDir: src, keyFile, cluster: 'c', epoch: '1', out: bundle }, io())).toBe(0)

    const i = io()
    expect(await runBackupInspect({ stateDir: src, file: bundle, keyFile: wrong }, i)).toBe(1)
    expect(i.err.join('\n')).toMatch(/解不开/)

    const dst = seed('untouched')
    const u = io()
    expect(await runBackupUnseal({ stateDir: dst, file: bundle, keyFile: wrong, daemonRunning: () => false }, u)).toBe(1)
    expect(u.err.join('\n')).toMatch(/解不开/)

    const d = io()
    expect(await runBackupUnseal({ stateDir: dst, file: bundle, daemonRunning: () => true, json: true }, d)).toBe(1)
    expect(JSON.parse(d.out[0]!)).toEqual({ ok: false, error: 'daemon_running' })
    expect(readFileSync(join(dst, 'memory', 'c1', 'profile.md'), 'utf8')).toBe('untouched')
  })

  it('daemonRunningIn: live pid in internal-api-info.json ⇒ true; missing file ⇒ false', () => {
    const dir = tmp('backup-daemon-')
    expect(daemonRunningIn(dir)).toBe(false)
    writeFileSync(join(dir, 'internal-api-info.json'), JSON.stringify({ pid: process.pid }))
    expect(daemonRunningIn(dir)).toBe(true)
  })
})
