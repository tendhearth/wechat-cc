import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openSqlite } from './runtime/sqlite'
import { createBackup, listBackups, pruneBackups, restoreBackup, BACKUP_DIRNAME } from './backup'
import { spawnSync } from './runtime/process'

function seedStateDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'backup-state-'))
  // live-ish sqlite dbs (WAL like production)
  const db = openSqlite(join(dir, 'wechat-cc.db'))
  db.exec("PRAGMA journal_mode = WAL; CREATE TABLE t (v TEXT); INSERT INTO t VALUES ('主库数据')")
  db.close()
  mkdirSync(join(dir, 'knowledge'), { recursive: true })
  const facts = openSqlite(join(dir, 'knowledge', 'facts.db'))
  facts.exec("PRAGMA journal_mode = WAL; CREATE TABLE facts (v TEXT); INSERT INTO facts VALUES ('事实')")
  facts.close()
  const graph = openSqlite(join(dir, 'knowledge', 'graph.db'))
  graph.exec("CREATE TABLE contacts (v TEXT); INSERT INTO contacts VALUES ('联系人')")
  graph.close()
  // irreplaceable files
  mkdirSync(join(dir, 'memory', 'chat1', 'notes'), { recursive: true })
  writeFileSync(join(dir, 'memory', 'chat1', 'profile.md'), '# 记忆')
  writeFileSync(join(dir, 'memory', 'chat1', 'notes', 'a.md'), '笔记')
  mkdirSync(join(dir, 'memory-archive', 'chat1'), { recursive: true })
  writeFileSync(join(dir, 'memory-archive', 'chat1', 'profile.md.2026-08-01.md'), '旧档')
  writeFileSync(join(dir, 'agent-config.json'), '{"provider":"claude"}')
  writeFileSync(join(dir, 'access.json'), '{"dmPolicy":"allowlist"}')
  // must be EXCLUDED: secrets + derivable bulk
  writeFileSync(join(dir, 'internal-api-info.json'), '{"token":"secret"}')
  const sem = openSqlite(join(dir, 'knowledge', 'semantic.db'))
  sem.exec("CREATE TABLE chunks (v BLOB)")
  sem.close()
  mkdirSync(join(dir, 'plugin-data', 'wxvault'), { recursive: true })
  writeFileSync(join(dir, 'plugin-data', 'wxvault', 'huge.bin'), 'x'.repeat(1000))
  // 屏幕截图(设计稿 2026-12-07 §1.2 / §4):只在本机留 24 小时,不进备份 / 延续包 / 迁移
  mkdirSync(join(dir, 'screens'), { recursive: true })
  writeFileSync(join(dir, 'screens', '20261208T060305Z-command-abc123-d1.png'), 'png')
  return dir
}

describe('backup', () => {
  let stateDir: string
  beforeEach(() => { stateDir = seedStateDir() })
  afterEach(() => { rmSync(stateDir, { recursive: true, force: true }) })

  it('createBackup produces a tar.gz holding the irreplaceable set and nothing else', async () => {
    const r = await createBackup({ stateDir, now: new Date('2026-08-24T03:00:00Z') })
    expect(existsSync(r.path)).toBe(true)
    expect(r.path).toContain(BACKUP_DIRNAME)
    expect(r.bytes).toBeGreaterThan(0)
    const listing = spawnSync(['tar', '-tzf', r.path]).stdout.toString()
    expect(listing).toContain('wechat-cc.db')
    expect(listing).not.toContain('knowledge/facts.db')   // G7:事实在主库里,旧库不再进备份
    expect(listing).toContain('knowledge/graph.db')
    expect(listing).toContain('memory/chat1/profile.md')
    expect(listing).toContain('memory/chat1/notes/a.md')
    expect(listing).toContain('memory-archive/chat1/profile.md.2026-08-01.md')
    expect(listing).toContain('agent-config.json')
    expect(listing).toContain('access.json')
    expect(listing).not.toContain('internal-api-info.json')   // token — never in a backup
    expect(listing).not.toContain('semantic.db')              // derivable, 240MB
    expect(listing).not.toContain('screens')                  // 屏幕截图:只留本机 24 小时,从不导出
    expect(listing).not.toContain('plugin-data')              // derivable, ~1GB
  })

  it('snapshot is consistent even while the source db stays open (VACUUM INTO)', async () => {
    const live = openSqlite(join(stateDir, 'wechat-cc.db'))
    live.exec("INSERT INTO t VALUES ('写入中')")
    const r = await createBackup({ stateDir })
    live.close()
    expect(existsSync(r.path)).toBe(true)
  })

  it('listBackups newest first; pruneBackups keeps N', async () => {
    await createBackup({ stateDir, now: new Date('2026-08-21T03:00:00Z') })
    await createBackup({ stateDir, now: new Date('2026-08-22T03:00:00Z') })
    await createBackup({ stateDir, now: new Date('2026-08-23T03:00:00Z') })
    const all = listBackups(stateDir)
    expect(all).toHaveLength(3)
    expect(all[0]!.path > all[1]!.path || all[0]!.mtimeMs >= all[1]!.mtimeMs).toBe(true)
    const removed = pruneBackups(stateDir, 2)
    expect(removed).toBe(1)
    expect(listBackups(stateDir)).toHaveLength(2)
  })

  it('restoreBackup puts files back and stashes what it replaced', async () => {
    const r = await createBackup({ stateDir })
    // mutate + delete after the backup
    writeFileSync(join(stateDir, 'memory', 'chat1', 'profile.md'), '被改坏了')
    rmSync(join(stateDir, 'memory', 'chat1', 'notes', 'a.md'))
    const res = await restoreBackup({ stateDir, file: r.path })
    expect(res.ok).toBe(true)
    if (!res.ok) throw new Error('unreachable')
    expect(readFileSync(join(stateDir, 'memory', 'chat1', 'profile.md'), 'utf8')).toBe('# 记忆')
    expect(readFileSync(join(stateDir, 'memory', 'chat1', 'notes', 'a.md'), 'utf8')).toBe('笔记')
    // pre-restore state stashed for undo
    expect(existsSync(res.undoDir)).toBe(true)
  })

  it('sovereign skills vault (<stateDir>/skills/<slug>/) round-trips through createBackup → restoreBackup', async () => {
    const skillMd = '---\nname: pdf-tools\ndescription: Work with PDFs\n---\n# PDF\n\nBody.\n'
    mkdirSync(join(stateDir, 'skills', 'pdf-tools', 'scripts'), { recursive: true })
    writeFileSync(join(stateDir, 'skills', 'pdf-tools', 'SKILL.md'), skillMd)
    writeFileSync(join(stateDir, 'skills', 'pdf-tools', 'scripts', 'run.sh'), 'echo hi\n')
    const r = await createBackup({ stateDir })
    expect(r.entries).toContain('skills')
    const listing = spawnSync(['tar', '-tzf', r.path]).stdout.toString()
    expect(listing).toContain('skills/pdf-tools/SKILL.md')
    // lose the vault entirely, then restore it
    rmSync(join(stateDir, 'skills'), { recursive: true, force: true })
    const res = await restoreBackup({ stateDir, file: r.path })
    expect(res.ok).toBe(true)
    expect(readFileSync(join(stateDir, 'skills', 'pdf-tools', 'SKILL.md'), 'utf8')).toBe(skillMd)
    expect(readFileSync(join(stateDir, 'skills', 'pdf-tools', 'scripts', 'run.sh'), 'utf8')).toBe('echo hi\n')
  })

  it('restoreBackup refuses when the daemon holds the state dir (probe hook)', async () => {
    const r = await createBackup({ stateDir })
    const res = await restoreBackup({ stateDir, file: r.path, daemonRunning: () => true })
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.error).toBe('daemon_running')
  })

  it('restoreBackup evicts stale -wal / -shm sidecars so they never replay over the restored snapshot', async () => {
    const r = await createBackup({ stateDir })
    // A daemon kept writing after the backup and then crashed: its WAL (with un-checkpointed frames) is left behind.
    const dbPath = join(stateDir, 'wechat-cc.db')
    const stash = mkdtempSync(join(tmpdir(), 'backup-wal-'))
    try {
      const live = openSqlite(dbPath)
      live.exec("PRAGMA wal_autocheckpoint = 0; INSERT INTO t VALUES ('备份之后才写的')")
      copyFileSync(`${dbPath}-wal`, join(stash, 'wal'))
      copyFileSync(`${dbPath}-shm`, join(stash, 'shm'))
      live.close()
      copyFileSync(join(stash, 'wal'), `${dbPath}-wal`)
      copyFileSync(join(stash, 'shm'), `${dbPath}-shm`)
      const staleWal = readFileSync(`${dbPath}-wal`)
      expect(staleWal.length).toBeGreaterThan(0)
      // graph.db sidecars live inside knowledge/, which is set aside wholesale.
      writeFileSync(join(stateDir, 'knowledge', 'graph.db-wal'), 'stale graph wal')
      writeFileSync(join(stateDir, 'knowledge', 'graph.db-shm'), 'stale graph shm')

      const res = await restoreBackup({ stateDir, file: r.path })
      expect(res.ok).toBe(true)
      if (!res.ok) throw new Error('unreachable')

      expect(readFileSync(join(res.undoDir, 'wechat-cc.db-wal')).equals(staleWal)).toBe(true)
      expect(existsSync(join(res.undoDir, 'wechat-cc.db-shm'))).toBe(true)
      expect(readFileSync(join(res.undoDir, 'knowledge', 'graph.db-wal'), 'utf8')).toBe('stale graph wal')
      expect(readFileSync(join(res.undoDir, 'knowledge', 'graph.db-shm'), 'utf8')).toBe('stale graph shm')
      expect(existsSync(join(stateDir, 'knowledge', 'graph.db-wal'))).toBe(false)
      expect(existsSync(join(stateDir, 'knowledge', 'graph.db-shm'))).toBe(false)

      const db = openSqlite(dbPath)
      try {
        const rows = db.prepare('SELECT v FROM t ORDER BY rowid').all() as Array<{ v: string }>
        expect(rows.map(x => x.v)).toEqual(['主库数据'])
        expect((db.prepare('PRAGMA integrity_check').get() as Record<string, unknown>)).toEqual({ integrity_check: 'ok' })
      } finally { db.close() }
    } finally { rmSync(stash, { recursive: true, force: true }) }
  })

  it('restoreBackup leaves sidecars of dbs the archive does not carry alone', async () => {
    rmSync(join(stateDir, 'knowledge', 'graph.db'))
    const r = await createBackup({ stateDir })
    expect(r.entries).not.toContain(join('knowledge', 'graph.db'))
    rmSync(join(stateDir, 'knowledge'), { recursive: true, force: true })
    mkdirSync(join(stateDir, 'knowledge'))
    writeFileSync(join(stateDir, 'knowledge', 'graph.db-wal'), 'keep')
    const res = await restoreBackup({ stateDir, file: r.path })
    expect(res.ok).toBe(true)
    expect(readFileSync(join(stateDir, 'knowledge', 'graph.db-wal'), 'utf8')).toBe('keep')
  })

  describe('preserveMachineLocalConfig', () => {
    const primaryCfg = {
      provider: 'codex',
      hub_ha: { role: 'primary', initialEpoch: 4 },
      continuity_sync: { clusterId: 'c1', target: { kind: 'dir', dirPath: '/primary/sync' } },
      yi_hub_listen: { host: '0.0.0.0', port: 9000 },
      self_agent_id: 'primary-bot',
      yi_hands: [{ handId: 'h1', authToken: 'x'.repeat(16) }],
      relay_v2_url: 'wss://relay.example',
    }
    const standbyCfg = {
      provider: 'claude',
      hub_ha: { role: 'standby', initialEpoch: 4 },
      continuity_sync: { clusterId: 'c1', target: { kind: 'dir', dirPath: '/standby/sync' } },
      self_agent_id: 'standby-bot',
    }

    it('keeps the local machine-local keys and adopts the cluster-shared rest', async () => {
      writeFileSync(join(stateDir, 'agent-config.json'), JSON.stringify(primaryCfg))
      const r = await createBackup({ stateDir })
      writeFileSync(join(stateDir, 'agent-config.json'), JSON.stringify(standbyCfg))
      const res = await restoreBackup({ stateDir, file: r.path, preserveMachineLocalConfig: true })
      expect(res.ok).toBe(true)
      if (!res.ok) throw new Error('unreachable')
      const cfg = JSON.parse(readFileSync(join(stateDir, 'agent-config.json'), 'utf8')) as Record<string, unknown>
      expect(cfg.hub_ha).toEqual(standbyCfg.hub_ha)
      expect(cfg.continuity_sync).toEqual(standbyCfg.continuity_sync)
      expect(cfg.self_agent_id).toBe('standby-bot')
      expect('yi_hub_listen' in cfg).toBe(false)
      expect(cfg.provider).toBe('codex')
      expect(cfg.yi_hands).toEqual(primaryCfg.yi_hands)
      expect(cfg.relay_v2_url).toBe('wss://relay.example')
      // the standby's pre-restore config is still in the undo dir
      expect(JSON.parse(readFileSync(join(res.undoDir, 'agent-config.json'), 'utf8'))).toEqual(standbyCfg)
    })

    it('without the flag the archive config wins wholesale (plain backup restore)', async () => {
      writeFileSync(join(stateDir, 'agent-config.json'), JSON.stringify(primaryCfg))
      const r = await createBackup({ stateDir })
      writeFileSync(join(stateDir, 'agent-config.json'), JSON.stringify(standbyCfg))
      const res = await restoreBackup({ stateDir, file: r.path })
      expect(res.ok).toBe(true)
      expect(JSON.parse(readFileSync(join(stateDir, 'agent-config.json'), 'utf8'))).toEqual(primaryCfg)
    })

    describe('S3 / R2 sync secret never rides in a backup (adversarial review 2026-12-06)', () => {
      const SECRET = 'r2-SECRET-do-not-leak-0123456789abcdef'
      const s3Cfg = (secret: string | undefined, bucket = 'wcc') => ({
        provider: 'claude',
        continuity_sync: {
          clusterId: 'c1',
          target: { kind: 's3', endpoint: 'https://acct.r2.cloudflarestorage.com', bucket, accessKeyId: 'AKID1', ...(secret !== undefined ? { secretAccessKey: secret } : {}) },
        },
      })
      const extract = (archive: string): string => {
        const out = mkdtempSync(join(tmpdir(), 'backup-x-'))
        expect(spawnSync(['tar', '-xzf', archive, '-C', out]).exitCode).toBe(0)
        return out
      }

      it('createBackup strips continuity_sync.target.secretAccessKey (and nothing else) from agent-config.json', async () => {
        writeFileSync(join(stateDir, 'agent-config.json'), JSON.stringify(s3Cfg(SECRET)))
        const r = await createBackup({ stateDir })
        expect(readFileSync(r.path).includes(Buffer.from(SECRET))).toBe(false)   // not even in the gzip stream
        const out = extract(r.path)
        try {
          const raw = readFileSync(join(out, 'agent-config.json'), 'utf8')
          expect(raw).not.toContain(SECRET)
          expect(JSON.parse(raw)).toEqual(s3Cfg(undefined))
        } finally { rmSync(out, { recursive: true, force: true }) }
        // the live config is untouched
        expect(JSON.parse(readFileSync(join(stateDir, 'agent-config.json'), 'utf8'))).toEqual(s3Cfg(SECRET))
      })

      it('plain restore over the same S3 target puts this machine\'s own secret back', async () => {
        writeFileSync(join(stateDir, 'agent-config.json'), JSON.stringify(s3Cfg(SECRET)))
        const r = await createBackup({ stateDir })
        writeFileSync(join(stateDir, 'agent-config.json'), JSON.stringify({ ...s3Cfg(SECRET), provider: 'codex' }))
        const res = await restoreBackup({ stateDir, file: r.path })
        expect(res.ok).toBe(true)
        expect(JSON.parse(readFileSync(join(stateDir, 'agent-config.json'), 'utf8'))).toEqual(s3Cfg(SECRET))
      })

      it('plain restore over a different S3 target does not graft the local secret onto it', async () => {
        writeFileSync(join(stateDir, 'agent-config.json'), JSON.stringify(s3Cfg(SECRET, 'archive-bucket')))
        const r = await createBackup({ stateDir })
        writeFileSync(join(stateDir, 'agent-config.json'), JSON.stringify(s3Cfg('other-secret-xxxxxxxx', 'local-bucket')))
        const res = await restoreBackup({ stateDir, file: r.path })
        expect(res.ok).toBe(true)
        expect(JSON.parse(readFileSync(join(stateDir, 'agent-config.json'), 'utf8'))).toEqual(s3Cfg(undefined, 'archive-bucket'))
      })

      it('continuity restore (preserveMachineLocalConfig) keeps the local continuity_sync with its secret', async () => {
        writeFileSync(join(stateDir, 'agent-config.json'), JSON.stringify(s3Cfg(SECRET)))
        const r = await createBackup({ stateDir })
        writeFileSync(join(stateDir, 'agent-config.json'), JSON.stringify(s3Cfg('standby-secret-xxxxxxxx')))
        const res = await restoreBackup({ stateDir, file: r.path, preserveMachineLocalConfig: true })
        expect(res.ok).toBe(true)
        expect(JSON.parse(readFileSync(join(stateDir, 'agent-config.json'), 'utf8'))).toEqual(s3Cfg('standby-secret-xxxxxxxx'))
      })
    })

    it('no local config before restore ⇒ the archive config is taken as-is', async () => {
      writeFileSync(join(stateDir, 'agent-config.json'), JSON.stringify(primaryCfg))
      const r = await createBackup({ stateDir })
      rmSync(join(stateDir, 'agent-config.json'))
      const res = await restoreBackup({ stateDir, file: r.path, preserveMachineLocalConfig: true })
      expect(res.ok).toBe(true)
      expect(JSON.parse(readFileSync(join(stateDir, 'agent-config.json'), 'utf8'))).toEqual(primaryCfg)
    })
  })
})
