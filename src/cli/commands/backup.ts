// 从 cli.ts 逐字搬出(2026-09-27 cli 拆分,spec 2026-09-27-cli-split-design);行为、参数、文案不变。
import { defineCommand } from 'citty'
import { join } from 'node:path'
import { STATE_DIR } from '../../lib/config'
import { readJsonFile } from '../../lib/read-json-file'
const backupCreateCmd = defineCommand({
  meta: { name: 'create', description: '立即做一次备份快照（仅不可再生数据，约 2MB）' },
  args: { keep: { type: 'string', description: '备份后仅保留最新 N 份（默认不清理）' } },
  async run({ args }) {
    const { createBackup, pruneBackups } = await import('../../lib/backup')
    const r = await createBackup({ stateDir: STATE_DIR })
    console.log(`✓ 已备份 → ${r.path} (${Math.round(r.bytes / 1024)}KB, ${r.entries.length} 项)`)
    const keep = Number(args.keep)
    if (Number.isFinite(keep) && keep > 0) {
      const removed = pruneBackups(STATE_DIR, keep)
      if (removed > 0) console.log(`已清理 ${removed} 份旧备份，保留最新 ${keep} 份`)
    }
  },
})

const backupListCmd = defineCommand({
  meta: { name: 'list', description: '列出已有备份（新→旧）' },
  async run() {
    const { listBackups } = await import('../../lib/backup')
    const all = listBackups(STATE_DIR)
    if (all.length === 0) { console.log('还没有备份 — 跑 `wechat-cc backup create` 做第一份。'); return }
    for (const b of all) console.log(`${b.path}  ${Math.round(b.bytes / 1024)}KB`)
  },
})

const backupRestoreCmd = defineCommand({
  meta: { name: 'restore', description: '从备份恢复（需先停掉 daemon；被替换的文件会存进 restore-undo-*）' },
  args: { file: { type: 'positional', required: true, description: '备份文件路径（backup list 里的一行）' } },
  async run({ args }) {
    const { restoreBackup } = await import('../../lib/backup')
    const daemonRunning = () => {
      try {
        const info = JSON.parse(require('node:fs').readFileSync(join(STATE_DIR, 'internal-api-info.json'), 'utf8'))
        // Liveness = the recorded pid still exists. A sync signal-0 probe —
        // no fetch, no async, works even when the http face is wedged.
        if (typeof info.pid === 'number') { process.kill(info.pid, 0); return true }
        return false
      } catch { return false }
    }
    const r = await restoreBackup({ stateDir: STATE_DIR, file: String(args.file), daemonRunning })
    if (!r.ok) {
      if (r.error === 'daemon_running') {
        console.error('✗ daemon 正在运行 — 先 `wechat-cc daemon stop`（或停掉 LaunchAgent）再恢复。')
      } else {
        console.error(`✗ 备份文件读不了：${r.detail ?? r.error}`)
      }
      process.exit(1)
    }
    console.log(`✓ 已恢复 ${r.restored.length} 项。被替换的旧文件在 ${r.undoDir} — 确认无误后可删。`)
  },
})

// ── 主权延续包(2026-12-06):加密封好的 .wcc-bundle,主密钥只在主人手里 ─────────────────────────────

export interface BackupCliIo { log(line: string): void; error(line: string): void }
const consoleIo: BackupCliIo = { log: l => console.log(l), error: l => console.error(l) }

const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err))

/** Same liveness probe as `backup restore`: the pid recorded in internal-api-info.json still exists. */
export function daemonRunningIn(stateDir: string): boolean {
  try {
    const info = readJsonFile<{ pid?: unknown }>(join(stateDir, 'internal-api-info.json'))
    if (typeof info.pid === 'number') { process.kill(info.pid, 0); return true }
    return false
  } catch { return false }
}

/** --key-file, else continuity_sync.keyFile, else <stateDir>/continuity.key, else $WECHAT_CONTINUITY_KEY. */
async function resolveMasterKey(stateDir: string, keyFile: string | undefined, io: BackupCliIo): Promise<Uint8Array | null> {
  const { loadContinuityMasterKey, readContinuitySyncConfig } = await import('../../features/continuity')
  try {
    const key = loadContinuityMasterKey(stateDir, keyFile || readContinuitySyncConfig(stateDir)?.keyFile)
    if (!key) io.error('✗ 没有主密钥 — 先 `wechat-cc backup keygen`,或用 --key-file 指定,或设 WECHAT_CONTINUITY_KEY。')
    return key
  } catch (err) {
    io.error(`✗ 主密钥读不了：${errText(err)}`)
    return null
  }
}

export async function runBackupKeygen(o: { stateDir: string; out?: string; force?: boolean; json?: boolean }, io: BackupCliIo = consoleIo): Promise<number> {
  const { CONTINUITY_KEY_FILENAME, generateMasterKey, writeMasterKeyFile } = await import('../../adapters/continuity/master-key')
  const { resolve } = await import('node:path')
  const out = o.out ? resolve(o.out) : join(o.stateDir, CONTINUITY_KEY_FILENAME)
  try {
    writeMasterKeyFile(out, generateMasterKey(), { force: o.force === true })
  } catch (err) {
    io.error(`✗ ${errText(err)}${o.force ? '' : ' — 确定要换掉就加 --force(旧密钥封的包从此打不开)'}`)
    return 1
  }
  if (o.json) io.log(JSON.stringify({ ok: true, path: out }))
  else io.log(`✓ 已生成主密钥 → ${out}(0600)。另存一份到离线的地方:丢了它,所有延续包都打不开。`)
  return 0
}

export async function runBackupSeal(o: {
  stateDir: string; keyFile?: string; cluster?: string; epoch?: string; includeIdentity?: boolean; out?: string; json?: boolean; now?: Date
}, io: BackupCliIo = consoleIo): Promise<number> {
  const { readContinuitySyncConfig, localContinuityEpoch } = await import('../../features/continuity')
  const { isSafeClusterId } = await import('../../adapters/continuity/sync-target')
  const { exportSealedBundle } = await import('../../adapters/continuity/sealed-bundle')
  const { BACKUP_DIRNAME } = await import('../../lib/backup')
  const { hostname } = await import('node:os')
  const { resolve } = await import('node:path')
  const cfg = readContinuitySyncConfig(o.stateDir)
  const clusterId = o.cluster || cfg?.clusterId
  if (!clusterId) { io.error('✗ 需要 --cluster(或在 agent-config.json 的 continuity_sync.clusterId 里配)'); return 1 }
  if (!isSafeClusterId(clusterId)) { io.error(`✗ 集群 id 不安全：${JSON.stringify(clusterId)}(只用字母、数字、. _ -)`); return 1 }
  let epoch: number
  if (o.epoch !== undefined && o.epoch !== '') {
    epoch = Number(o.epoch)
    if (!Number.isSafeInteger(epoch) || epoch < 1) { io.error('✗ --epoch 要是 ≥ 1 的整数'); return 1 }
  } else {
    try { epoch = localContinuityEpoch(o.stateDir) } catch (err) { io.error(`✗ ${errText(err)} — 用 --epoch 指定`); return 1 }
  }
  const masterKey = await resolveMasterKey(o.stateDir, o.keyFile, io)
  if (!masterKey) return 1
  const now = o.now ?? new Date()
  const stamp = now.toISOString().replace(/[:]/g, '').replace(/\..+$/, '').replace('T', '-')
  const out = o.out ? resolve(o.out) : join(o.stateDir, BACKUP_DIRNAME, `continuity-${clusterId}-epoch-${epoch}-${stamp}.wcc-bundle`)
  try {
    const r = await exportSealedBundle({
      stateDir: o.stateDir, outPath: out, masterKey, clusterId, sourceComputerId: hostname(), epoch,
      includeClusterIdentity: o.includeIdentity ?? cfg?.includeClusterIdentity === true, now,
    })
    if (o.json) io.log(JSON.stringify({ ok: true, path: r.path, bytes: r.bytes, header: r.header, entries: r.manifest.entries, clusterIdentityFiles: r.clusterIdentityFiles }))
    else {
      io.log(`✓ 已封包 → ${r.path} (${Math.round(r.bytes / 1024)}KB, ${r.manifest.entries.length} 项, cluster ${clusterId}, epoch ${epoch})`)
      if (r.clusterIdentityFiles.length > 0) io.log(`  含集群身份:${r.clusterIdentityFiles.join(', ')} — 拿到它的电脑就是「同一个集群」`)
    }
    return 0
  } catch (err) {
    io.error(`✗ 封包失败：${errText(err)}`)
    return 1
  }
}

const OPEN_ERROR_TEXT: Record<string, string> = {
  auth_failed: '解不开 — 主密钥不对,或者包被改过',
  corrupt_bundle: '包坏了',
}

export async function runBackupInspect(o: { stateDir: string; file: string; keyFile?: string; json?: boolean }, io: BackupCliIo = consoleIo): Promise<number> {
  const { inspectSealedBundle } = await import('../../adapters/continuity/sealed-bundle')
  const masterKey = await resolveMasterKey(o.stateDir, o.keyFile, io)
  if (!masterKey) return 1
  const r = await inspectSealedBundle({ bundlePath: o.file, masterKey, stateDir: o.stateDir })
  if (o.json) { io.log(JSON.stringify(r)); return r.ok ? 0 : 1 }
  if (!r.ok) { io.error(`✗ ${OPEN_ERROR_TEXT[r.error] ?? r.error}${r.detail ? `：${r.detail}` : ''}`); return 1 }
  const m = r.manifest
  io.log(`cluster   ${m.clusterId}`)
  io.log(`epoch     ${m.epoch}`)
  io.log(`来自      ${m.sourceComputerId} @ ${m.createdAt}`)
  io.log(`内容      ${m.entries.length} 项:${m.entries.join(', ')}`)
  io.log(`归档      ${Math.round(m.archiveBytes / 1024)}KB sha256 ${m.archiveSha256}`)
  io.log(`集群身份  ${r.clusterIdentityFiles.length > 0 ? r.clusterIdentityFiles.join(', ') : '(不含)'}`)
  if (r.epochAllowed === true) io.log(`可恢复    ✓(本机 epoch ${r.currentEpoch ?? 0})`)
  else if (r.currentEpoch === undefined) io.log('可恢复    ✗ 本机 continuity-epoch.json 读不了 — unseal 要加 --force')
  else io.log(`可恢复    ✗ 本机已是 epoch ${r.currentEpoch},比包新 — unseal 要加 --force(回退)`)
  return 0
}

export async function runBackupUnseal(o: {
  stateDir: string; file: string; keyFile?: string; force?: boolean; json?: boolean; daemonRunning?: () => boolean; now?: Date
}, io: BackupCliIo = consoleIo): Promise<number> {
  const { restoreSealedBundle } = await import('../../adapters/continuity/sealed-bundle')
  const daemonRunning = o.daemonRunning ?? (() => daemonRunningIn(o.stateDir))
  // 先查 daemon:它在跑就不用去解密(也不必先要密钥)。
  if (daemonRunning()) {
    if (o.json) io.log(JSON.stringify({ ok: false, error: 'daemon_running' }))
    else io.error('✗ daemon 正在运行 — 先 `wechat-cc daemon stop`（或停掉 LaunchAgent）再恢复。')
    return 1
  }
  const masterKey = await resolveMasterKey(o.stateDir, o.keyFile, io)
  if (!masterKey) return 1
  const r = await restoreSealedBundle({ stateDir: o.stateDir, bundlePath: o.file, masterKey, force: o.force === true, daemonRunning, now: o.now })
  if (o.json) { io.log(JSON.stringify(r)); return r.ok ? 0 : 1 }
  if (r.ok) {
    io.log(`✓ 已恢复 ${r.restored.length} 项(cluster ${r.manifest.clusterId}, epoch ${r.manifest.epoch})。被替换的旧文件在 ${r.undoDir} — 确认无误后可删。`)
    return 0
  }
  if (r.error === 'daemon_running') io.error('✗ daemon 正在运行 — 先 `wechat-cc daemon stop`（或停掉 LaunchAgent）再恢复。')
  else if (r.error === 'epoch_regression') io.error(`✗ 包是 epoch ${r.incomingEpoch},本机已是 ${r.currentEpoch} — 这是回退;确定就加 --force。`)
  else if (r.error === 'epoch_state_unreadable') io.error(`✗ 本机 continuity-epoch.json 读不了(${r.detail ?? ''}) — 确定就加 --force。`)
  else io.error(`✗ ${OPEN_ERROR_TEXT[r.error] ?? r.error}${r.detail ? `：${r.detail}` : ''}`)
  return 1
}

const exitWith = (code: number): void => { if (code !== 0) process.exit(code) }

const backupKeygenCmd = defineCommand({
  meta: { name: 'keygen', description: '生成延续包主密钥（32 字节，base64url，0600；默认写到 STATE_DIR/continuity.key）' },
  args: {
    out: { type: 'string', description: '写到哪（默认 STATE_DIR/continuity.key）' },
    force: { type: 'boolean', description: '已有密钥也覆盖（旧密钥封的包从此打不开）' },
    json: { type: 'boolean', description: '输出 JSON' },
  },
  async run({ args }) {
    exitWith(await runBackupKeygen({ stateDir: STATE_DIR, out: args.out, force: Boolean(args.force), json: Boolean(args.json) }))
  },
})

const backupSealCmd = defineCommand({
  meta: { name: 'seal', description: '封一个加密延续包 .wcc-bundle（数据库、记忆、配置；可选集群身份）' },
  args: {
    'key-file': { type: 'string', description: '主密钥文件（默认 continuity_sync.keyFile / STATE_DIR/continuity.key / $WECHAT_CONTINUITY_KEY）' },
    cluster: { type: 'string', description: '集群 id（默认 continuity_sync.clusterId）' },
    epoch: { type: 'string', description: '纪元，≥ 1 的整数（默认本机 continuity-epoch.json，没有就 1）' },
    'include-identity': { type: 'boolean', description: '连同集群身份（relay-identity / 已配对的手机）一起封' },
    out: { type: 'string', description: '输出路径（默认 STATE_DIR/backups/continuity-<cluster>-epoch-<N>-<时间>.wcc-bundle）' },
    json: { type: 'boolean', description: '输出 JSON' },
  },
  async run({ args }) {
    exitWith(await runBackupSeal({
      stateDir: STATE_DIR, keyFile: args['key-file'], cluster: args.cluster, epoch: args.epoch,
      includeIdentity: args['include-identity'] === true ? true : undefined, out: args.out, json: Boolean(args.json),
    }))
  },
})

const backupInspectCmd = defineCommand({
  meta: { name: 'inspect', description: '解开看延续包的清单，以及本机能不能按纪元恢复它（只读）' },
  args: {
    file: { type: 'positional', required: true, description: '.wcc-bundle 文件路径' },
    'key-file': { type: 'string', description: '主密钥文件（默认同 seal）' },
    json: { type: 'boolean', description: '输出 JSON' },
  },
  async run({ args }) {
    exitWith(await runBackupInspect({ stateDir: STATE_DIR, file: String(args.file), keyFile: args['key-file'], json: Boolean(args.json) }))
  },
})

const backupUnsealCmd = defineCommand({
  meta: { name: 'unseal', description: '从延续包恢复（需先停掉 daemon；纪元不许回退，除非 --force；被替换的文件存进 restore-undo-*）' },
  args: {
    file: { type: 'positional', required: true, description: '.wcc-bundle 文件路径' },
    'key-file': { type: 'string', description: '主密钥文件（默认同 seal）' },
    force: { type: 'boolean', description: '允许回退到更旧的纪元' },
    json: { type: 'boolean', description: '输出 JSON' },
  },
  async run({ args }) {
    exitWith(await runBackupUnseal({ stateDir: STATE_DIR, file: String(args.file), keyFile: args['key-file'], force: Boolean(args.force), json: Boolean(args.json) }))
  },
})

export const backupCmd = defineCommand({
  meta: { name: 'backup', description: '备份/恢复不可再生数据（记忆、事实库、配置）' },
  subCommands: {
    create: backupCreateCmd, list: backupListCmd, restore: backupRestoreCmd,
    keygen: backupKeygenCmd, seal: backupSealCmd, inspect: backupInspectCmd, unseal: backupUnsealCmd,
  },
})
