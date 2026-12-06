/**
 * wechat-cc cluster —— 多机 hub 主备(hub_ha)+ 主权延续同步的「一条命令配好 / 看一眼」入口(Wave 3,2026-12-06)。
 *
 *   cluster status [--json]                       hub_ha 配置 + 落盘的纪元状态 + 下次开机会以什么身份起 + 延续同步 + 乙
 *   cluster setup-primary --cluster <id> ...      这台当主机:确保主密钥、写 hub_ha / yi_hub_relay / 中继 / 同步目录、落盘 primary
 *   cluster setup-standby --cluster <id> ...      这台当备机:导入主机的主密钥、写 hub_ha / 中继 / 同步目录、落盘 standby
 *   cluster reset-fenced [--role standby|primary] 被挡下(或 hub-ha-state.json 写坏了)之后,主人明说这台接下来是什么
 *
 * 不链接 src/daemon(cli-must-not-depend-on-daemon):hub-ha-state 的读写与开机判定在 src/lib/hub-ha-state.ts,
 * daemon 和这里共用。daemon 只在开机时读 hub_ha / hub-ha-state.json ⇒ 改完要重启 daemon 才生效。
 *
 * 密钥、S3 secret 永远不打印:status 里 secretAccessKey 一律显示成 `***`,主密钥只报在不在。
 */
import { defineCommand } from 'citty'
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { STATE_DIR } from '../../lib/config'
import {
  ContinuitySyncSettings, loadAgentConfig, saveAgentConfig,
  type AgentConfig, type HubHaSettings,
} from '../../lib/agent-config'
import { readJsonObject } from '../../lib/json-file'
import { readJsonFile } from '../../lib/read-json-file'
import {
  HUB_HA_STATE_FILE, readHubHaState, resolveBootHubHaState, writeHubHaState,
  type HubHaBootState, type HubHaPersistedState, type HubHaStateRead,
} from '../../lib/hub-ha-state'
import { daemonRunningIn } from './backup'

export interface ClusterCliIo { log(line: string): void; error(line: string): void }
const consoleIo: ClusterCliIo = { log: l => console.log(l), error: l => console.error(l) }

const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err))
const CONTINUITY_EPOCH_FILE = 'continuity-epoch.json'
const CONTINUITY_KEY_FILE = 'continuity.key'

interface CommonOpts {
  stateDir: string
  json?: boolean
  /** 测试注入;缺省看 internal-api-info.json 里的 pid 还在不在(同 backup)。 */
  daemonRunning?: () => boolean
  now?: () => Date
}

// ── 参数 ───────────────────────────────────────────────────────────────────────────────────

type Parsed<T> = { ok: true; value: T } | { ok: false; message: string }

/** 没给 ⇒ undefined;给了 ⇒ 非负安全整数。 */
export function parseEpochArg(raw: string | undefined): Parsed<number | undefined> {
  if (raw === undefined || raw === '') return { ok: true, value: undefined }
  const n = Number(raw)
  if (!/^\d+$/.test(raw.trim()) || !Number.isSafeInteger(n) || n < 0) return { ok: false, message: `--epoch 要是 ≥ 0 的整数(收到 ${JSON.stringify(raw)})` }
  return { ok: true, value: n }
}

const LOOPBACK = new Set(['127.0.0.1', '[::1]', 'localhost'])

/** 中继 v2 的源:wss://host[:port](不带路径);ws:// 只许本机回环(测试 / 本地中继)。去掉末尾的斜杠。 */
export function parseRelayArg(raw: string | undefined): Parsed<string | undefined> {
  if (raw === undefined || raw.trim() === '') return { ok: true, value: undefined }
  const s = raw.trim().replace(/\/+$/, '')
  let url: URL
  try { url = new URL(s) } catch { return { ok: false, message: `--relay 不是合法的地址:${JSON.stringify(raw)}` } }
  const okProto = url.protocol === 'wss:' || (url.protocol === 'ws:' && LOOPBACK.has(url.hostname))
  if (!okProto) return { ok: false, message: `--relay 要是 wss:// 地址(ws:// 只许 localhost):${JSON.stringify(raw)}` }
  if (url.username || url.password || url.search || url.hash || (url.pathname !== '/' && url.pathname !== '')) {
    return { ok: false, message: `--relay 只写源(wss://host[:port]),不带路径 / 参数:${JSON.stringify(raw)}` }
  }
  return { ok: true, value: s }
}

function parseIntervalArg(raw: string | undefined): Parsed<number | undefined> {
  if (raw === undefined || raw === '') return { ok: true, value: undefined }
  const n = Number(raw)
  if (!Number.isFinite(n) || n <= 0) return { ok: false, message: `--interval-min 要是正数(收到 ${JSON.stringify(raw)})` }
  return { ok: true, value: n }
}

async function parseClusterArg(raw: string | undefined): Promise<Parsed<string>> {
  const { isSafeClusterId } = await import('../../adapters/continuity/sync-target')
  if (!raw) return { ok: false, message: '需要 --cluster <id>(字母、数字、. _ -,与另一台机器一致)' }
  if (!isSafeClusterId(raw) || !ContinuitySyncSettings.shape.clusterId.safeParse(raw).success) {
    return { ok: false, message: `集群 id 不安全:${JSON.stringify(raw)}(只用字母、数字、. _ -,字母或数字开头)` }
  }
  return { ok: true, value: raw }
}

// ── 状态 ───────────────────────────────────────────────────────────────────────────────────

type ContinuityTargetView =
  | { kind: 'dir'; dirPath: string }
  | { kind: 's3'; endpoint: string; bucket: string; region?: string; accessKeyId: string; secretAccessKey: '***'; prefix?: string }

/** 给人看 / 打 JSON 用的同步目标:S3 secret 一律 `***`。 */
export function redactContinuityTarget(target: ContinuitySyncSettings['target']): ContinuityTargetView {
  if (target.kind === 'dir') return { kind: 'dir', dirPath: target.dirPath }
  return { ...target, secretAccessKey: '***' }
}

type ContinuityEpochView = { ok: true; record: { clusterId?: string; epoch?: number } | null } | { ok: false; error: 'unreadable' }

function readContinuityEpoch(stateDir: string): ContinuityEpochView {
  const p = join(stateDir, CONTINUITY_EPOCH_FILE)
  if (!existsSync(p)) return { ok: true, record: null }
  try {
    const raw = readJsonFile(p)
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, error: 'unreadable' }
    const r = raw as Record<string, unknown>
    return {
      ok: true,
      record: {
        ...(typeof r.clusterId === 'string' ? { clusterId: r.clusterId } : {}),
        ...(typeof r.epoch === 'number' && Number.isSafeInteger(r.epoch) && r.epoch >= 0 ? { epoch: r.epoch } : {}),
      },
    }
  } catch { return { ok: false, error: 'unreadable' } }
}

export interface ClusterStatusReport {
  stateDir: string
  daemonRunning: boolean
  hubHa: {
    config: HubHaSettings | null
    persisted: HubHaStateRead
    /** 现在重启 daemon 会以什么身份起(没配 hub_ha ⇒ null)。 */
    nextBoot: (HubHaBootState & { role: 'primary' | 'standby' | 'fenced' }) | null
  }
  relay: { url: string | null; remoteTunnel: boolean }
  continuity: {
    configured: boolean
    clusterId?: string
    intervalMinutes?: number
    includeClusterIdentity?: boolean
    keyFile?: string
    target?: ContinuityTargetView
    keyPresent: boolean
    epoch: ContinuityEpochView
  }
  yi: { hubRelay: boolean; hands: number; brain: boolean }
}

export function collectClusterStatus(stateDir: string, daemonRunning: boolean): ClusterStatusReport {
  const cfg = loadAgentConfig(stateDir)
  const persisted = readHubHaState(stateDir)
  const hub = cfg.hub_ha ?? null
  const boot = hub ? resolveBootHubHaState(hub, persisted) : null
  const cs = cfg.continuity_sync
  const keyPath = cs?.keyFile ? resolve(stateDir, cs.keyFile) : join(stateDir, CONTINUITY_KEY_FILE)
  const relayUrl = typeof cfg.relay_v2_url === 'string' && cfg.relay_v2_url.trim() !== '' ? cfg.relay_v2_url.trim() : null
  return {
    stateDir,
    daemonRunning,
    hubHa: {
      config: hub,
      persisted,
      nextBoot: boot ? { ...boot, role: boot.startFenced ? 'fenced' : boot.initialRole } : null,
    },
    relay: { url: relayUrl, remoteTunnel: cfg.remote_tunnel === true },
    continuity: {
      configured: cs !== undefined,
      ...(cs ? {
        clusterId: cs.clusterId,
        ...(cs.intervalMinutes !== undefined ? { intervalMinutes: cs.intervalMinutes } : {}),
        ...(cs.includeClusterIdentity !== undefined ? { includeClusterIdentity: cs.includeClusterIdentity } : {}),
        ...(cs.keyFile !== undefined ? { keyFile: cs.keyFile } : {}),
        target: redactContinuityTarget(cs.target),
      } : {}),
      keyPresent: existsSync(keyPath),
      epoch: readContinuityEpoch(stateDir),
    },
    yi: { hubRelay: cfg.yi_hub_relay === true, hands: cfg.yi_hands?.length ?? 0, brain: cfg.yi_brain !== undefined },
  }
}

const describeState = (s: HubHaPersistedState) => `${s.role} @ epoch ${s.ownedEpoch}${s.wechatPromoted ? '(已接管微信面)' : ''},${s.updatedAt}`

export async function runClusterStatus(o: CommonOpts, io: ClusterCliIo = consoleIo): Promise<number> {
  const running = (o.daemonRunning ?? (() => daemonRunningIn(o.stateDir)))()
  const r = collectClusterStatus(o.stateDir, running)
  if (o.json) { io.log(JSON.stringify(r)); return 0 }
  const h = r.hubHa
  io.log(`Hub 主备    ${h.config ? `${h.config.role} @ epoch ${h.config.initialEpoch}(agent-config.json)` : '未配置(单机)'}`)
  io.log(`已落盘      ${h.persisted.ok ? (h.persisted.state ? describeState(h.persisted.state) : '(没有 — 按配置起)') : `✗ ${HUB_HA_STATE_FILE} 读不出来 — 会按 fenced 起`}`)
  if (h.nextBoot) {
    const fencedHint = h.nextBoot.startFenced ? ' — 确认谁是主机后用 `wechat-cc cluster reset-fenced` 解除' : ''
    io.log(`下次启动    ${h.nextBoot.role} @ epoch ${h.nextBoot.initialEpoch}${fencedHint}`)
  }
  io.log(`中继        ${r.relay.url ? `${r.relay.url}(远程隧道${r.relay.remoteTunnel ? '开' : '关 — hub 主备连不上中继'})` : '未配置 — hub 主备要靠中继看对方在不在'}`)
  const c = r.continuity
  if (c.configured && c.target) {
    const where = c.target.kind === 'dir' ? `目录 ${c.target.dirPath}` : `S3 ${c.target.endpoint}/${c.target.bucket}${c.target.prefix ? `/${c.target.prefix}` : ''}`
    io.log(`延续同步    cluster ${c.clusterId} → ${where},每 ${c.intervalMinutes ?? 60} 分钟`)
  } else io.log('延续同步    未配置')
  io.log(`主密钥      ${c.keyPresent ? '✓ 在' : '✗ 不在(延续包封不了也解不开)'}`)
  io.log(`本机纪元    ${c.epoch.ok ? (c.epoch.record?.epoch !== undefined ? `${c.epoch.record.epoch}${c.epoch.record.clusterId ? `(cluster ${c.epoch.record.clusterId})` : ''}` : '(还没有)') : `✗ ${CONTINUITY_EPOCH_FILE} 读不出来`}`)
  io.log(`乙          hub 走中继 ${r.yi.hubRelay ? '开' : '关'} · ${r.yi.hands} 只手 · brain ${r.yi.brain ? '已配' : '未配'}`)
  if (r.daemonRunning) io.log('daemon      运行中')
  return 0
}

// ── setup ──────────────────────────────────────────────────────────────────────────────────

/** 先看 agent-config.json 读不读得出来:读不出来就什么都不动(包括不生成密钥)。 */
function configReadable(stateDir: string, io: ClusterCliIo): boolean {
  const p = join(stateDir, 'agent-config.json')
  if (!existsSync(p)) return true
  try { readJsonObject(p); return true } catch (err) { io.error(`✗ ${errText(err)}`); return false }
}

function nextContinuitySync(
  existing: ContinuitySyncSettings | undefined, clusterId: string, syncDir: string | undefined, intervalMinutes: number | undefined,
): Parsed<ContinuitySyncSettings | undefined> {
  let next: unknown
  if (syncDir) next = { ...existing, clusterId, target: { kind: 'dir', dirPath: resolve(syncDir) }, ...(intervalMinutes !== undefined ? { intervalMinutes } : {}) }
  else if (existing) next = { ...existing, clusterId, ...(intervalMinutes !== undefined ? { intervalMinutes } : {}) }
  else if (intervalMinutes !== undefined) return { ok: false, message: '--interval-min 需要 --sync-dir(或已有的 continuity_sync)' }
  else return { ok: true, value: undefined }
  const r = ContinuitySyncSettings.safeParse(next)
  return r.success ? { ok: true, value: r.data } : { ok: false, message: `continuity_sync 不合格:${r.error.issues.map(i => i.message).join('; ')}` }
}

/** hub_ha:保留已有的时长设置,只换角色和纪元。 */
const nextHubHa = (existing: HubHaSettings | undefined, role: 'primary' | 'standby', initialEpoch: number): HubHaSettings =>
  ({ ...existing, role, initialEpoch })

/** 中继:给了 --relay 就换;最后有中继地址 ⇒ 打开远程隧道(hub 主备靠它连中继)。 */
function withRelay(cfg: AgentConfig, relay: string | undefined): { cfg: AgentConfig; url: string | null } {
  const url = relay ?? (typeof cfg.relay_v2_url === 'string' && cfg.relay_v2_url.trim() !== '' ? cfg.relay_v2_url.trim() : undefined)
  if (!url) return { cfg, url: null }
  return { cfg: { ...cfg, relay_v2_url: url, remote_tunnel: true }, url }
}

interface SetupResult {
  ok: true
  role: 'primary' | 'standby'
  clusterId: string
  epoch: number
  relay: string | null
  key: { path: string; status: 'created' | 'imported' | 'present' | 'missing' }
  continuitySync: { clusterId: string; target: ContinuityTargetView; intervalMinutes?: number } | null
  stateFile: string
  daemonRunning: boolean
}

function report(o: CommonOpts, io: ClusterCliIo, r: SetupResult, warnings: string[]): number {
  if (o.json) { io.log(JSON.stringify({ ...r, warnings })); return 0 }
  io.log(`✓ 这台是 cluster ${r.clusterId} 的${r.role === 'primary' ? '主机' : '备机'},纪元 ${r.epoch}`)
  const keyText = { created: '已生成', imported: '已导入', present: '已在', missing: '✗ 没有' }[r.key.status]
  io.log(`  主密钥    ${keyText} ${r.key.path}${r.key.status === 'created' ? ' — 另存一份到离线的地方,备机用 `cluster setup-standby --key-file` 导入同一把' : ''}`)
  io.log(`  中继      ${r.relay ?? '(未配置)'}`)
  if (r.continuitySync) {
    const t = r.continuitySync.target
    io.log(`  延续同步  → ${t.kind === 'dir' ? t.dirPath : `S3 ${t.endpoint}/${t.bucket}`}`)
  }
  io.log(`  已落盘    ${r.stateFile}`)
  for (const w of warnings) io.log(`  ⚠ ${w}`)
  if (r.daemonRunning) io.log('  daemon 正在运行 — 重启后生效(`wechat-cc daemon stop` 再启动)。')
  return 0
}

const fail = (o: CommonOpts, io: ClusterCliIo, error: string, message: string): number => {
  if (o.json) io.log(JSON.stringify({ ok: false, error, message }))
  else io.error(`✗ ${message}`)
  return 1
}

export interface ClusterSetupPrimaryOpts extends CommonOpts {
  cluster?: string; epoch?: string; relay?: string; syncDir?: string; intervalMin?: string
}

export async function runClusterSetupPrimary(o: ClusterSetupPrimaryOpts, io: ClusterCliIo = consoleIo): Promise<number> {
  const cluster = await parseClusterArg(o.cluster)
  if (!cluster.ok) return fail(o, io, 'bad_cluster', cluster.message)
  const epochArg = parseEpochArg(o.epoch)
  if (!epochArg.ok) return fail(o, io, 'bad_epoch', epochArg.message)
  const relay = parseRelayArg(o.relay)
  if (!relay.ok) return fail(o, io, 'bad_relay', relay.message)
  const interval = parseIntervalArg(o.intervalMin)
  if (!interval.ok) return fail(o, io, 'bad_interval', interval.message)

  // 被挡下 / 不知道历史的机器不能靠重跑 setup 悄悄回到主机:那要主人明说(reset-fenced --role primary)。
  const persisted = readHubHaState(o.stateDir)
  if (!persisted.ok) return fail(o, io, 'state_corrupt', `${HUB_HA_STATE_FILE} 读不出来 — 确认谁是主机后用 \`wechat-cc cluster reset-fenced --role primary\``)
  if (persisted.state?.role === 'fenced') {
    return fail(o, io, 'fenced', `这台在 epoch ${persisted.state.ownedEpoch} 被挡下了 — 确认另一台已经停了再用 \`wechat-cc cluster reset-fenced --role primary\``)
  }
  const owned = persisted.state?.ownedEpoch
  if (epochArg.value !== undefined && owned !== undefined && epochArg.value < owned) {
    return fail(o, io, 'epoch_regression', `--epoch ${epochArg.value} 比这台已经拥有的纪元 ${owned} 旧`)
  }
  if (!configReadable(o.stateDir, io)) return 1
  const cfg = loadAgentConfig(o.stateDir)
  const epoch = epochArg.value ?? Math.max(1, cfg.hub_ha?.initialEpoch ?? 0, owned ?? 0)
  const sync = nextContinuitySync(cfg.continuity_sync, cluster.value, o.syncDir, interval.value)
  if (!sync.ok) return fail(o, io, 'bad_sync', sync.message)

  const { CONTINUITY_KEY_FILENAME, generateMasterKey, readMasterKeyFile, writeMasterKeyFile } = await import('../../adapters/continuity/master-key')
  const keyPath = join(o.stateDir, CONTINUITY_KEY_FILENAME)
  let keyStatus: 'created' | 'present'
  try {
    if (existsSync(keyPath)) { readMasterKeyFile(keyPath); keyStatus = 'present' }
    else { writeMasterKeyFile(keyPath, generateMasterKey()); keyStatus = 'created' }
  } catch (err) { return fail(o, io, 'key_error', `主密钥:${errText(err)}`) }

  const { cfg: withR, url } = withRelay({ ...cfg, hub_ha: nextHubHa(cfg.hub_ha, 'primary', epoch), yi_hub_relay: true }, relay.value)
  const next: AgentConfig = sync.value ? { ...withR, continuity_sync: sync.value } : withR
  try { saveAgentConfig(o.stateDir, next) } catch (err) { return fail(o, io, 'config_error', errText(err)) }
  const now = (o.now ?? (() => new Date()))()
  try {
    writeHubHaState(o.stateDir, { v: 1, ownedEpoch: epoch, role: 'primary', wechatPromoted: false, updatedAt: now.toISOString() })
  } catch (err) { return fail(o, io, 'state_error', `${HUB_HA_STATE_FILE}:${errText(err)}`) }

  const warnings: string[] = []
  if (!url) warnings.push('没有中继地址(--relay wss://…):备机看不到这台在不在,也接管不了')
  if (!sync.value) warnings.push('没配延续同步(--sync-dir):备机接管时没有快照可恢复')
  return report(o, io, {
    ok: true, role: 'primary', clusterId: cluster.value, epoch, relay: url,
    key: { path: keyPath, status: keyStatus },
    continuitySync: sync.value ? { clusterId: sync.value.clusterId, target: redactContinuityTarget(sync.value.target), ...(sync.value.intervalMinutes !== undefined ? { intervalMinutes: sync.value.intervalMinutes } : {}) } : null,
    stateFile: join(o.stateDir, HUB_HA_STATE_FILE),
    daemonRunning: (o.daemonRunning ?? (() => daemonRunningIn(o.stateDir)))(),
  }, warnings)
}

export interface ClusterSetupStandbyOpts extends CommonOpts {
  cluster?: string; keyFile?: string; epoch?: string; relay?: string; syncDir?: string
}

export async function runClusterSetupStandby(o: ClusterSetupStandbyOpts, io: ClusterCliIo = consoleIo): Promise<number> {
  const cluster = await parseClusterArg(o.cluster)
  if (!cluster.ok) return fail(o, io, 'bad_cluster', cluster.message)
  const epochArg = parseEpochArg(o.epoch)
  if (!epochArg.ok) return fail(o, io, 'bad_epoch', epochArg.message)
  const relay = parseRelayArg(o.relay)
  if (!relay.ok) return fail(o, io, 'bad_relay', relay.message)
  if (!configReadable(o.stateDir, io)) return 1
  const cfg = loadAgentConfig(o.stateDir)
  // 降成备机是安全的方向:落盘的状态(哪怕读不出来)直接换掉;纪元缺省不往回退。
  const persisted = readHubHaState(o.stateDir)
  const owned = persisted.ok ? persisted.state?.ownedEpoch : undefined
  const epoch = epochArg.value ?? Math.max(1, cfg.hub_ha?.initialEpoch ?? 0, owned ?? 0)
  const sync = nextContinuitySync(cfg.continuity_sync, cluster.value, o.syncDir, undefined)
  if (!sync.ok) return fail(o, io, 'bad_sync', sync.message)

  const { CONTINUITY_KEY_FILENAME, readMasterKeyFile, writeMasterKeyFile } = await import('../../adapters/continuity/master-key')
  const keyPath = join(o.stateDir, CONTINUITY_KEY_FILENAME)
  let keyStatus: 'imported' | 'present' | 'missing'
  try {
    if (o.keyFile) {
      const src = resolve(o.keyFile)
      const key = readMasterKeyFile(src)
      if (src === resolve(keyPath)) keyStatus = 'present'
      else if (existsSync(keyPath)) {
        const cur = readMasterKeyFile(keyPath)
        if (Buffer.compare(Buffer.from(cur), Buffer.from(key)) !== 0) {
          return fail(o, io, 'key_conflict', `${keyPath} 已经有一把不同的主密钥 — 不覆盖(先确认哪把是主机在用的,旧的挪走再来)`)
        }
        keyStatus = 'present'
      } else { writeMasterKeyFile(keyPath, key); keyStatus = 'imported' }
    } else if (existsSync(keyPath)) { readMasterKeyFile(keyPath); keyStatus = 'present' }
    else keyStatus = 'missing'
  } catch (err) { return fail(o, io, 'key_error', `主密钥:${errText(err)}`) }

  const { cfg: withR, url } = withRelay({ ...cfg, hub_ha: nextHubHa(cfg.hub_ha, 'standby', epoch) }, relay.value)
  const next: AgentConfig = sync.value ? { ...withR, continuity_sync: sync.value } : withR
  try { saveAgentConfig(o.stateDir, next) } catch (err) { return fail(o, io, 'config_error', errText(err)) }
  const now = (o.now ?? (() => new Date()))()
  try {
    writeHubHaState(o.stateDir, { v: 1, ownedEpoch: epoch, role: 'standby', wechatPromoted: false, updatedAt: now.toISOString() })
  } catch (err) { return fail(o, io, 'state_error', `${HUB_HA_STATE_FILE}:${errText(err)}`) }

  const warnings: string[] = []
  if (keyStatus === 'missing') warnings.push('没有主密钥:接管时解不开主机的延续包 — 用 --key-file 导入主机那把')
  if (!url) warnings.push('没有中继地址(--relay wss://…):看不到主机在不在,永远不会接管')
  if (!sync.value) warnings.push('没配延续同步(--sync-dir):接管时没有快照可恢复')
  return report(o, io, {
    ok: true, role: 'standby', clusterId: cluster.value, epoch, relay: url,
    key: { path: keyPath, status: keyStatus },
    continuitySync: sync.value ? { clusterId: sync.value.clusterId, target: redactContinuityTarget(sync.value.target) } : null,
    stateFile: join(o.stateDir, HUB_HA_STATE_FILE),
    daemonRunning: (o.daemonRunning ?? (() => daemonRunningIn(o.stateDir)))(),
  }, warnings)
}

// ── reset-fenced ───────────────────────────────────────────────────────────────────────────

export interface ClusterResetFencedOpts extends CommonOpts { role?: string; epoch?: string }

export async function runClusterResetFenced(o: ClusterResetFencedOpts, io: ClusterCliIo = consoleIo): Promise<number> {
  const role = o.role === undefined || o.role === '' ? 'standby' : o.role
  if (role !== 'standby' && role !== 'primary') return fail(o, io, 'bad_role', `--role 只能是 standby 或 primary(收到 ${JSON.stringify(o.role)})`)
  const epochArg = parseEpochArg(o.epoch)
  if (!epochArg.ok) return fail(o, io, 'bad_epoch', epochArg.message)
  const previous = readHubHaState(o.stateDir)
  const owned = previous.ok ? previous.state?.ownedEpoch : undefined
  const hub = loadAgentConfig(o.stateDir).hub_ha
  // 回到主机不许纪元往回退(中继也会挡,但那样一起来就又被 fenced)。回到备机随便。
  if (role === 'primary' && epochArg.value !== undefined && owned !== undefined && epochArg.value < owned) {
    return fail(o, io, 'epoch_regression', `--epoch ${epochArg.value} 比这台已经知道的纪元 ${owned} 旧`)
  }
  const epoch = epochArg.value ?? Math.max(owned ?? 0, hub?.initialEpoch ?? 0)
  const state: HubHaPersistedState = { v: 1, ownedEpoch: epoch, role, wechatPromoted: false, updatedAt: (o.now ?? (() => new Date()))().toISOString() }
  try { writeHubHaState(o.stateDir, state) } catch (err) { return fail(o, io, 'state_error', `${HUB_HA_STATE_FILE}:${errText(err)}`) }
  const daemonRunning = (o.daemonRunning ?? (() => daemonRunningIn(o.stateDir)))()
  const warnings: string[] = []
  if (!hub) warnings.push('agent-config.json 里没有 hub_ha — 这份状态现在不起作用')
  if (role === 'primary') warnings.push('以主机身份起之前,先确认另一台已经停了或被挡下:同一纪元登中继会把在线的主机顶掉')
  if (o.json) { io.log(JSON.stringify({ ok: true, previous, state, daemonRunning, warnings })); return 0 }
  const prevText = previous.ok ? (previous.state ? describeState(previous.state) : '(没有)') : '✗ 读不出来'
  io.log(`✓ ${HUB_HA_STATE_FILE}:${prevText} → ${role} @ epoch ${epoch}`)
  for (const w of warnings) io.log(`  ⚠ ${w}`)
  if (daemonRunning) io.log('  daemon 正在运行 — 重启后生效(`wechat-cc daemon stop` 再启动)。')
  return 0
}

// ── citty ──────────────────────────────────────────────────────────────────────────────────

const exitWith = (code: number): void => { if (code !== 0) process.exit(code) }
const jsonArg = { type: 'boolean', description: '输出 JSON' } as const

const clusterStatusCmd = defineCommand({
  meta: { name: 'status', description: '看这台在集群里的样子:hub 主备配置、落盘的纪元、下次启动的身份、延续同步、乙(密钥不打印)' },
  args: { json: jsonArg },
  async run({ args }) { exitWith(await runClusterStatus({ stateDir: STATE_DIR, json: Boolean(args.json) })) },
})

const clusterSetupPrimaryCmd = defineCommand({
  meta: { name: 'setup-primary', description: '把这台配成集群主机(确保主密钥、写 hub_ha / 中继 / 同步目录、落盘 primary;重启 daemon 生效)' },
  args: {
    cluster: { type: 'string', description: '集群 id(两台一致)', required: true },
    epoch: { type: 'string', description: '起始纪元,≥ 0 的整数(默认 max(1, 已有的))' },
    relay: { type: 'string', description: '中继 v2 地址 wss://host(写入 relay_v2_url 并打开远程隧道)' },
    'sync-dir': { type: 'string', description: '延续包同步目录(两台都能访问的共享目录)' },
    'interval-min': { type: 'string', description: '延续包同步间隔(分钟,默认 60)' },
    json: jsonArg,
  },
  async run({ args }) {
    exitWith(await runClusterSetupPrimary({
      stateDir: STATE_DIR, cluster: args.cluster, epoch: args.epoch, relay: args.relay,
      syncDir: args['sync-dir'], intervalMin: args['interval-min'], json: Boolean(args.json),
    }))
  },
})

const clusterSetupStandbyCmd = defineCommand({
  meta: { name: 'setup-standby', description: '把这台配成集群备机(导入主机的主密钥、写 hub_ha / 中继 / 同步目录、落盘 standby;重启 daemon 生效)' },
  args: {
    cluster: { type: 'string', description: '集群 id(与主机一致)', required: true },
    'key-file': { type: 'string', description: '主机的主密钥文件(导入成 STATE_DIR/continuity.key)' },
    epoch: { type: 'string', description: '起始纪元,≥ 0 的整数(默认 max(1, 已有的))' },
    relay: { type: 'string', description: '中继 v2 地址 wss://host(与主机一致)' },
    'sync-dir': { type: 'string', description: '延续包同步目录(与主机一致)' },
    json: jsonArg,
  },
  async run({ args }) {
    exitWith(await runClusterSetupStandby({
      stateDir: STATE_DIR, cluster: args.cluster, keyFile: args['key-file'], epoch: args.epoch, relay: args.relay,
      syncDir: args['sync-dir'], json: Boolean(args.json),
    }))
  },
})

const clusterResetFencedCmd = defineCommand({
  meta: { name: 'reset-fenced', description: '解除 fenced(或修好写坏的 hub-ha-state.json):明说这台接下来是备机(默认)还是主机' },
  args: {
    role: { type: 'string', description: 'standby(默认)或 primary' },
    epoch: { type: 'string', description: '纪元(默认这台已知的最大纪元)' },
    json: jsonArg,
  },
  async run({ args }) {
    exitWith(await runClusterResetFenced({ stateDir: STATE_DIR, role: args.role, epoch: args.epoch, json: Boolean(args.json) }))
  },
})

export const clusterCmd = defineCommand({
  meta: { name: 'cluster', description: '多机集群:hub 主备 + 主权延续(status / setup-primary / setup-standby / reset-fenced)' },
  subCommands: {
    status: clusterStatusCmd,
    'setup-primary': clusterSetupPrimaryCmd,
    'setup-standby': clusterSetupStandbyCmd,
    'reset-fenced': clusterResetFencedCmd,
  },
})
