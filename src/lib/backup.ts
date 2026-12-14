/**
 * Backup — snapshot the IRREPLACEABLE slice of the state dir (2026-08-24
 * decision: the product's body is its memory, and until now one disk
 * failure erased the bot's whole life).
 *
 * What goes in (≈2MB): wechat-cc.db (observations/milestones/threads/
 * events/messages), knowledge/facts.db (LLM-extracted facts — expensive to
 * recompute), knowledge/graph.db (small, saves a rebuild), memory/ +
 * memory-archive/ (the bot's own .md memory), skills/ (the owner's
 * vendor-neutral SKILL.md vault), and the root *.json configs.
 *
 * What stays out, deliberately:
 *  - internal-api-info.json — carries the loopback token; a backup that
 *    leaves the machine must never carry credentials.
 *  - knowledge/semantic.db (~240MB) + source.db (~20MB) — derivable: the
 *    indexer re-embeds and the source adapter re-ingests from wxvault.
 *  - plugin-data/ (~1GB) — wxvault re-decrypts from the local WeChat store.
 *  - logs / inbox media / docs — operational residue, not memory.
 *
 * Live-db safety: sqlite files are snapshotted with VACUUM INTO, which is
 * transactionally consistent against a running daemon (WAL) — never a raw
 * file copy of a hot db.
 */
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { mergeRestoredAgentConfig } from './agent-config'
import { readJsonObject, writeJsonAtomic } from './json-file'
import { openSqlite } from './runtime/sqlite'
import { spawnSync } from './runtime/process'

export const BACKUP_DIRNAME = 'backups'
const BACKUP_PREFIX = 'wechat-cc-backup-'

/** Root-level json files copied into the backup. Allowlist, not "everything
 *  except secrets": a future secret-bearing json must not leak in by default. */
const CONFIG_JSON_ALLOWLIST = [
  'agent-config.json', 'access.json', 'care_ledger.json', 'chat_prefs.json',
  'garden_state.json', 'guard.json', 'health-incidents.json',
  join('companion', 'config.json'), 'context_tokens.json', 'federated-grant.json',
  'a2a-info.json', 'mailbox-key.json', 'stt-config.json', 'voice-config.json',
  'user_account_ids.json', join('plugins', 'plugins.json'),
]

// 联系人事实从架构终态 G7 起在主库(wechat-cc.db)里;knowledge/ 下那份旧的事实库只是导入前的原样留档,不再进每日备份。
const SQLITE_SNAPSHOTS = ['wechat-cc.db', join('knowledge', 'graph.db')]
const SQLITE_SIDECAR_SUFFIXES = ['-wal', '-shm']
const CONFIG_FILENAME = 'agent-config.json'
// skills/ = the owner's sovereign SKILL.md vault (2026-12-06, adapters/skills-vault): rides in every backup and,
// through createBackup, in every sealed continuity bundle — so skills follow the owner across Hubs.
const DIR_COPIES = ['memory', 'memory-archive', 'skills']

const isPlainObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

/** `continuity_sync.target` when it is an S3 / R2 target, else null. */
function s3TargetOf(cfg: Record<string, unknown>): Record<string, unknown> | null {
  const cs = cfg.continuity_sync
  if (!isPlainObject(cs) || !isPlainObject(cs.target) || cs.target.kind !== 's3') return null
  return cs.target
}

/**
 * agent-config.json as it goes into a backup (and so into every sealed continuity bundle): without the S3 / R2
 * `secretAccessKey`. That secret only unlocks the sync target — a machine restoring a bundle already reached the
 * target with its own credentials, and a plain backup is an unencrypted tar.gz that tends to leave the machine.
 * Everything else (endpoint, bucket, accessKeyId) stays, so the owner can see what was configured.
 */
export function redactAgentConfigForBackup(cfg: Record<string, unknown>): Record<string, unknown> {
  const target = s3TargetOf(cfg)
  if (!target || !('secretAccessKey' in target)) return cfg
  const { secretAccessKey: _secret, ...rest } = target
  return { ...cfg, continuity_sync: { ...(cfg.continuity_sync as Record<string, unknown>), target: rest } }
}

/**
 * Plain restore: the archive's continuity_sync lost its S3 secret on the way in (redactAgentConfigForBackup). When
 * this machine had the very same target (endpoint + bucket + accessKeyId) before the restore, put its own secret
 * back so restoring your own backup doesn't silently switch continuity sync off. Otherwise unchanged.
 */
function reinstateLocalS3Secret(restored: Record<string, unknown>, localBefore: Record<string, unknown> | null): Record<string, unknown> {
  const incoming = s3TargetOf(restored)
  const local = localBefore ? s3TargetOf(localBefore) : null
  if (!incoming || !local || 'secretAccessKey' in incoming || typeof local.secretAccessKey !== 'string') return restored
  if (incoming.endpoint !== local.endpoint || incoming.bucket !== local.bucket || incoming.accessKeyId !== local.accessKeyId) return restored
  return { ...restored, continuity_sync: { ...(restored.continuity_sync as Record<string, unknown>), target: { ...incoming, secretAccessKey: local.secretAccessKey } } }
}

function stamp(now: Date): string {
  return now.toISOString().replace(/[:]/g, '').replace(/\..+$/, '').replace('T', '-')
}

/** VACUUM INTO — consistent snapshot of a possibly-live WAL database. */
function snapshotSqlite(src: string, dest: string): void {
  const db = openSqlite(src, { readonly: true })
  try {
    db.exec(`VACUUM INTO '${dest.replace(/'/g, "''")}'`)
  } finally {
    db.close()
  }
}

export interface CreateBackupResult {
  path: string
  bytes: number
  entries: string[]
}

export async function createBackup(opts: { stateDir: string; outDir?: string; now?: Date }): Promise<CreateBackupResult> {
  const now = opts.now ?? new Date()
  const outDir = opts.outDir ?? join(opts.stateDir, BACKUP_DIRNAME)
  mkdirSync(outDir, { recursive: true })

  const staging = mkdtempSync(join(tmpdir(), 'wcc-backup-'))
  const entries: string[] = []
  try {
    for (const rel of SQLITE_SNAPSHOTS) {
      const src = join(opts.stateDir, rel)
      if (!existsSync(src)) continue
      const dest = join(staging, rel)
      mkdirSync(join(dest, '..'), { recursive: true })
      snapshotSqlite(src, dest)
      entries.push(rel)
    }
    for (const rel of DIR_COPIES) {
      const src = join(opts.stateDir, rel)
      if (!existsSync(src)) continue
      cpSync(src, join(staging, rel), { recursive: true })
      entries.push(rel)
    }
    for (const rel of CONFIG_JSON_ALLOWLIST) {
      const src = join(opts.stateDir, rel)
      if (!existsSync(src)) continue
      if (rel === CONFIG_FILENAME) {
        // The S3 sync secret never rides along (redactAgentConfigForBackup). An unparseable config is copied as-is.
        let cfg: Record<string, unknown> | null = null
        try { cfg = readJsonObject(src) } catch { cfg = null }
        if (cfg) writeJsonAtomic(join(staging, rel), redactAgentConfigForBackup(cfg), { mode: 0o600 })
        else cpSync(src, join(staging, rel))
      } else {
        cpSync(src, join(staging, rel))
      }
      entries.push(rel)
    }

    const outPath = join(outDir, `${BACKUP_PREFIX}${stamp(now)}.tar.gz`)
    const tar = spawnSync(['tar', '-czf', outPath, '-C', staging, ...readdirSync(staging)])
    if (tar.exitCode !== 0) {
      throw new Error(`tar failed: ${tar.stderr.toString().slice(0, 500)}`)
    }
    return { path: outPath, bytes: statSync(outPath).size, entries }
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
}

export interface BackupEntry {
  path: string
  bytes: number
  mtimeMs: number
}

export function listBackups(stateDir: string, outDir?: string): BackupEntry[] {
  const dir = outDir ?? join(stateDir, BACKUP_DIRNAME)
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch {
    return []
  }
  return names
    .filter(n => n.startsWith(BACKUP_PREFIX) && n.endsWith('.tar.gz'))
    .map(n => {
      const p = join(dir, n)
      const st = statSync(p)
      return { path: p, bytes: st.size, mtimeMs: st.mtimeMs }
    })
    .sort((a, b) => basename(b.path).localeCompare(basename(a.path)))   // stamp in name → newest first
}

/** Delete all but the newest `keep`. Returns how many were removed. */
export function pruneBackups(stateDir: string, keep: number, outDir?: string): number {
  const all = listBackups(stateDir, outDir)
  const excess = all.slice(Math.max(0, keep))
  for (const e of excess) rmSync(e.path, { force: true })
  return excess.length
}

export type RestoreResult =
  | { ok: true; undoDir: string; restored: string[] }
  | { ok: false; error: 'daemon_running' | 'bad_archive'; detail?: string }

/**
 * Restore a backup over the state dir. Refuses while the daemon runs (the
 * live process holds WAL handles and in-memory state that would immediately
 * re-diverge). Everything about to be replaced is first moved into
 * `<stateDir>/backups/restore-undo-<ts>/` so a bad restore is reversible.
 */
export async function restoreBackup(opts: {
  stateDir: string
  file: string
  now?: Date
  /** Injectable probe — production passes a real internal-api liveness check. */
  daemonRunning?: () => boolean
  /**
   * Keep this machine's {@link MACHINE_LOCAL_AGENT_CONFIG_KEYS} (hub_ha, continuity_sync, …) in agent-config.json
   * instead of adopting the archive's. Continuity restores set it: a standby restoring the primary's snapshot must
   * not come up believing it is the primary.
   */
  preserveMachineLocalConfig?: boolean
}): Promise<RestoreResult> {
  if (opts.daemonRunning?.()) return { ok: false, error: 'daemon_running' }
  if (!existsSync(opts.file)) return { ok: false, error: 'bad_archive', detail: 'file not found' }

  const staging = mkdtempSync(join(tmpdir(), 'wcc-restore-'))
  try {
    const untar = spawnSync(['tar', '-xzf', opts.file, '-C', staging])
    if (untar.exitCode !== 0) {
      return { ok: false, error: 'bad_archive', detail: untar.stderr.toString().slice(0, 500) }
    }
    const undoDir = join(opts.stateDir, BACKUP_DIRNAME, `restore-undo-${stamp(opts.now ?? new Date())}`)
    mkdirSync(undoDir, { recursive: true })

    const cfgPath = join(opts.stateDir, CONFIG_FILENAME)
    let localCfgBefore: Record<string, unknown> | null = null
    if (existsSync(cfgPath)) {
      try { localCfgBefore = readJsonObject(cfgPath) } catch { localCfgBefore = null }
    }

    const names = readdirSync(staging)
    // 1. Set aside everything about to be replaced.
    for (const name of names) {
      const target = join(opts.stateDir, name)
      if (existsSync(target)) renameSync(target, join(undoDir, name))
    }
    // 2. Evict stale WAL / SHM sidecars of every db being restored. A VACUUM INTO snapshot is a self-contained db;
    //    SQLite would otherwise replay the old -wal frames over it on first open (wrong data, or "malformed").
    //    Sidecars inside a directory set aside in step 1 already moved with it; this catches the rest.
    for (const rel of SQLITE_SNAPSHOTS) {
      if (!existsSync(join(staging, rel))) continue
      for (const suffix of SQLITE_SIDECAR_SUFFIXES) {
        const side = join(opts.stateDir, `${rel}${suffix}`)
        if (!existsSync(side)) continue
        const dest = join(undoDir, `${rel}${suffix}`)
        mkdirSync(dirname(dest), { recursive: true })
        renameSync(side, dest)
      }
    }
    // 3. Bring the archive in.
    const restored: string[] = []
    for (const name of names) {
      cpSync(join(staging, name), join(opts.stateDir, name), { recursive: true })
      restored.push(name)
    }

    if (opts.preserveMachineLocalConfig && localCfgBefore && existsSync(cfgPath)) {
      let merged: Record<string, unknown>
      try {
        merged = mergeRestoredAgentConfig(localCfgBefore, readJsonObject(cfgPath))
      } catch {
        // The archive's config is unreadable: keep this machine's own config rather than boot on garbage
        // (the restored copy is gone, but the archive itself still holds it).
        merged = localCfgBefore
      }
      writeJsonAtomic(cfgPath, merged, { mode: 0o600 })
    } else if (localCfgBefore && names.includes(CONFIG_FILENAME) && existsSync(cfgPath)) {
      let incoming: Record<string, unknown> | null = null
      try { incoming = readJsonObject(cfgPath) } catch { incoming = null }
      if (incoming) {
        const withSecret = reinstateLocalS3Secret(incoming, localCfgBefore)
        if (withSecret !== incoming) writeJsonAtomic(cfgPath, withSecret, { mode: 0o600 })
      }
    }
    return { ok: true, undoDir, restored }
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
}
