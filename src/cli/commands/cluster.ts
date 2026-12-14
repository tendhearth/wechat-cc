/**
 * wechat-cc cluster —— 多机 hub 主备(hub_ha)+ 主权延续同步的「一条命令配好 / 看一眼」入口(Wave 3,2026-12-06)。
 *
 *   cluster status [--json]                       hub_ha 配置 + 落盘的纪元状态 + 下次开机会以什么身份起 + 延续同步 + 乙
 *   cluster setup-primary --cluster <id> ...      这台当主机:确保主密钥、写 hub_ha / yi_hub_relay / 中继 / 同步目录、落盘 primary
 *   cluster setup-standby --cluster <id> ...      这台当备机:导入主机的主密钥、写 hub_ha / 中继 / 同步目录、落盘 standby
 *   cluster reset-fenced [--role standby|primary] 被挡下(或 hub-ha-state.json 写坏了)之后,主人明说这台接下来是什么
 *   cluster sync-now [--epoch <n>]                现在就封一份延续包推到同步目标(只有主机 / 单机能推)
 *   cluster pull-latest [--force]                 把同步目标上最新的延续包拉回来恢复(daemon 要先停;本机的 hub_ha 等不动)
 *   cluster doctor [--probe]                      PAI 体检:配置 / 纪元状态 / 主密钥 / 中继 / 技能库 / macOS 静音;--probe 再只读地摸一下同步目标
 *
 * 同步目标:--sync-dir <共享目录>,或 S3 兼容桶(Cloudflare R2 / MinIO / S3 / B2):--s3-endpoint / --s3-bucket
 * [--s3-region auto] [--s3-prefix] [--s3-creds-file <json>]。S3 的 secret 绝不走命令行参数(ps 看得见 argv):
 * 只从 --s3-creds-file({ accessKeyId, secretAccessKey })或环境变量 CONTINUITY_S3_* / AWS_* 读。
 *
 * 不链接 src/daemon(cli-must-not-depend-on-daemon):hub-ha-state 的读写与开机判定在 src/lib/hub-ha-state.ts,
 * daemon 和这里共用。daemon 只在开机时读 hub_ha / hub-ha-state.json ⇒ 改完要重启 daemon 才生效。
 *
 * 密钥、S3 secret 永远不打印:status 里 secretAccessKey 一律显示成 `***`,主密钥只报在不在。
 */
import { defineCommand } from 'citty'
import { existsSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { STATE_DIR } from '../../lib/config'
import {
  ContinuitySyncSettings, HubHaSettings, loadAgentConfig, saveAgentConfig,
  type AgentConfig,
} from '../../lib/agent-config'
import { readJsonObject } from '../../lib/json-file'
import { readJsonFile } from '../../lib/read-json-file'
import {
  HUB_HA_STATE_FILE, readHubHaState, resolveBootHubHaState, writeHubHaState,
  type HubHaBootState, type HubHaPersistedState, type HubHaStateRead,
} from '../../lib/hub-ha-state'
import { inspectMacosQuietState, type MacosQuietDeps } from '../../lib/macos-quiet'
import type { ContinuitySyncTargetPort } from '../../ports/continuity-sync'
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

// ── 同步目标(--sync-dir 或 S3 / R2)──────────────────────────────────────────────────────

type SyncTargetSettings = ContinuitySyncSettings['target']
type S3TargetSettings = Extract<SyncTargetSettings, { kind: 's3' }>

/** S3 / R2 目标的命令行参数。故意没有 secret 的参数:argv 在 `ps aux` 里人人看得见。 */
export interface S3TargetArgs {
  s3Endpoint?: string
  s3Bucket?: string
  s3Region?: string
  s3Prefix?: string
  /** JSON 文件 `{ accessKeyId, secretAccessKey }`;不给 ⇒ 读环境变量。 */
  s3CredsFile?: string
}

export const S3_ACCESS_KEY_ENV = ['CONTINUITY_S3_ACCESS_KEY_ID', 'AWS_ACCESS_KEY_ID'] as const
export const S3_SECRET_KEY_ENV = ['CONTINUITY_S3_SECRET_ACCESS_KEY', 'AWS_SECRET_ACCESS_KEY'] as const

const given = (v: string | undefined): v is string => v !== undefined && v.trim() !== ''
const S3_BUCKET = /^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/
const S3_REGION = /^[A-Za-z0-9-]{1,64}$/

/** 第一个非空的环境变量。 */
function firstEnv(env: NodeJS.ProcessEnv, names: readonly string[]): string | undefined {
  for (const n of names) {
    const v = env[n]
    if (v !== undefined && v.trim() !== '') return v.trim()
  }
  return undefined
}

/** S3 endpoint:https://host[:port][/path];http:// 只许本机回环(本地 MinIO / 测试)。不带账号、参数、片段。 */
export function parseS3EndpointArg(raw: string): Parsed<string> {
  const s = raw.trim().replace(/\/+$/, '')
  let url: URL
  try { url = new URL(s) } catch { return { ok: false, message: `--s3-endpoint 不是合法的地址:${JSON.stringify(raw)}` } }
  const okProto = url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK.has(url.hostname))
  if (!okProto) return { ok: false, message: `--s3-endpoint 要是 https:// 地址(http:// 只许 localhost):${JSON.stringify(raw)}` }
  if (url.username || url.password || url.search || url.hash) {
    return { ok: false, message: `--s3-endpoint 不带账号 / 参数 / 片段:${JSON.stringify(raw)}` }
  }
  return { ok: true, value: s }
}

/** 前缀:去掉首尾斜杠;不许 `.` / `..` / 反斜杠段。空 ⇒ undefined。 */
function parseS3PrefixArg(raw: string | undefined): Parsed<string | undefined> {
  if (!given(raw)) return { ok: true, value: undefined }
  const segs = raw.trim().split('/').filter(x => x !== '')
  if (segs.some(x => x === '.' || x === '..' || x.includes('\\') || /\s/.test(x))) {
    return { ok: false, message: `--s3-prefix 不安全:${JSON.stringify(raw)}(用 a/b/c 这种,不带 . / .. / 反斜杠 / 空白)` }
  }
  return { ok: true, value: segs.length > 0 ? segs.join('/') : undefined }
}

interface S3Creds { accessKeyId: string; secretAccessKey: string }

/**
 * 读 --s3-creds-file。出错时**不**带上解析器的原话:JSON.parse 的报错可能夹着文件内容(也就是 secret)。
 * 文件对组 / 其他人可读(POSIX)⇒ 照用,但提醒 chmod 600。
 */
function readS3CredsFile(path: string, platform: NodeJS.Platform, warnings: string[]): Parsed<S3Creds> {
  const p = resolve(path)
  if (!existsSync(p)) return { ok: false, message: `--s3-creds-file 找不到:${p}` }
  let raw: unknown
  try { raw = readJsonFile(p) } catch { return { ok: false, message: `--s3-creds-file 不是合法的 JSON:${p}(要的是 { "accessKeyId": "…", "secretAccessKey": "…" })` } }
  const r = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {}
  const id = typeof r.accessKeyId === 'string' ? r.accessKeyId.trim() : ''
  const secret = typeof r.secretAccessKey === 'string' ? r.secretAccessKey.trim() : ''
  if (id === '' || secret === '') return { ok: false, message: `--s3-creds-file 里要有非空的 accessKeyId 和 secretAccessKey:${p}` }
  // 权限位是这台机器真实文件系统的属性:看真正在跑的系统(process.platform),不看模拟用的 platform 参数。
  // Windows 上 stat 的 mode 是拼出来的(恒为 0o666),没有意义。
  if (platform !== 'win32' && process.platform !== 'win32') {
    try { if ((statSync(p).mode & 0o077) !== 0) warnings.push(`${p} 别人也读得到 — chmod 600 它`) } catch { /* 读得出来就够了 */ }
  }
  return { ok: true, value: { accessKeyId: id, secretAccessKey: secret } }
}

/**
 * --sync-dir 与 --s3-* 二选一,组出 continuity_sync.target。都没给 ⇒ undefined(保留已有的目标)。
 * S3 凭据:--s3-creds-file,否则环境变量 CONTINUITY_S3_ACCESS_KEY_ID / AWS_ACCESS_KEY_ID 与
 * CONTINUITY_S3_SECRET_ACCESS_KEY / AWS_SECRET_ACCESS_KEY;都没有 ⇒ 失败(不会悄悄写一个连不上的目标)。
 */
export function parseSyncTargetArgs(
  o: S3TargetArgs & { syncDir?: string },
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  warnings: string[] = [],
): Parsed<SyncTargetSettings | undefined> {
  const s3Given = [o.s3Endpoint, o.s3Bucket, o.s3Region, o.s3Prefix, o.s3CredsFile].some(given)
  if (given(o.syncDir) && s3Given) {
    return { ok: false, message: '--sync-dir 和 --s3-* 只能选一个:同步目标要么是共享目录,要么是 S3 / R2 桶' }
  }
  if (given(o.syncDir)) return { ok: true, value: { kind: 'dir', dirPath: resolve(o.syncDir) } }
  if (!s3Given) return { ok: true, value: undefined }

  if (!given(o.s3Endpoint) || !given(o.s3Bucket)) {
    return { ok: false, message: 'S3 / R2 同步目标要同时给 --s3-endpoint <https://…> 和 --s3-bucket <name>' }
  }
  const endpoint = parseS3EndpointArg(o.s3Endpoint)
  if (!endpoint.ok) return endpoint
  const bucket = o.s3Bucket.trim()
  if (!S3_BUCKET.test(bucket)) return { ok: false, message: `--s3-bucket 不合格:${JSON.stringify(o.s3Bucket)}(字母、数字、. _ -,不带斜杠)` }
  const region = given(o.s3Region) ? o.s3Region.trim() : 'auto'
  if (!S3_REGION.test(region)) return { ok: false, message: `--s3-region 不合格:${JSON.stringify(o.s3Region)}(R2 用 auto)` }
  const prefix = parseS3PrefixArg(o.s3Prefix)
  if (!prefix.ok) return prefix

  let creds: S3Creds
  if (given(o.s3CredsFile)) {
    const c = readS3CredsFile(o.s3CredsFile, platform, warnings)
    if (!c.ok) return c
    creds = c.value
  } else {
    const accessKeyId = firstEnv(env, S3_ACCESS_KEY_ENV)
    const secretAccessKey = firstEnv(env, S3_SECRET_KEY_ENV)
    if (!accessKeyId || !secretAccessKey) {
      return {
        ok: false,
        message: `缺 S3 凭据:用 --s3-creds-file <json>({ accessKeyId, secretAccessKey }),或设环境变量 ${S3_ACCESS_KEY_ENV.join(' / ')} 和 ${S3_SECRET_KEY_ENV.join(' / ')}(secret 不收命令行参数)`,
      }
    }
    creds = { accessKeyId, secretAccessKey }
  }
  const target: S3TargetSettings = {
    kind: 's3', endpoint: endpoint.value, bucket, region,
    accessKeyId: creds.accessKeyId, secretAccessKey: creds.secretAccessKey,
    ...(prefix.value !== undefined ? { prefix: prefix.value } : {}),
  }
  return { ok: true, value: target }
}

/** 报错文字里万一夹着 S3 secret(上游的错误原文)⇒ 换成 `***`。 */
function scrubSecret(text: string, target: SyncTargetSettings | undefined): string {
  if (!target || target.kind !== 's3' || target.secretAccessKey === '') return text
  return text.split(target.secretAccessKey).join('***')
}

const describeTarget = (t: ContinuityTargetView): string =>
  t.kind === 'dir' ? `目录 ${t.dirPath}` : `S3 ${t.endpoint}/${t.bucket}${t.prefix ? `/${t.prefix}` : ''}${t.region ? `(${t.region})` : ''}`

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
    io.log(`延续同步    cluster ${c.clusterId} → ${describeTarget(c.target)},每 ${c.intervalMinutes ?? 60} 分钟`)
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

/** 新的 continuity_sync:给了目标就换目标(其余设置保留),没给就沿用已有的、只换 clusterId。过 schema 才算数。 */
function nextContinuitySync(
  existing: ContinuitySyncSettings | undefined, clusterId: string, target: SyncTargetSettings | undefined, intervalMinutes: number | undefined,
): Parsed<ContinuitySyncSettings | undefined> {
  let next: unknown
  if (target) next = { ...existing, clusterId, target, ...(intervalMinutes !== undefined ? { intervalMinutes } : {}) }
  else if (existing) next = { ...existing, clusterId, ...(intervalMinutes !== undefined ? { intervalMinutes } : {}) }
  else if (intervalMinutes !== undefined) return { ok: false, message: '--interval-min 需要同步目标(--sync-dir 或 --s3-*,或已有的 continuity_sync)' }
  else return { ok: true, value: undefined }
  const r = ContinuitySyncSettings.safeParse(next)
  // 只报字段路径,不报 zod 的原话 / 收到的值(可能是 secret)。
  return r.success ? { ok: true, value: r.data } : { ok: false, message: `continuity_sync 不合格:${r.error.issues.map(i => `${i.path.join('.') || '(根)'} ${i.code}`).join('; ')}` }
}

const syncView = (cs: ContinuitySyncSettings, withInterval: boolean): NonNullable<SetupResult['continuitySync']> => ({
  clusterId: cs.clusterId,
  target: redactContinuityTarget(cs.target),
  ...(withInterval && cs.intervalMinutes !== undefined ? { intervalMinutes: cs.intervalMinutes } : {}),
})

const NO_SYNC_HINT = '--sync-dir,或 --s3-endpoint + --s3-bucket'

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
  if (r.continuitySync) io.log(`  延续同步  → ${describeTarget(r.continuitySync.target)}`)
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

interface SetupTargetOpts extends S3TargetArgs {
  syncDir?: string
  /** S3 凭据从这里读(测试注入);缺省 process.env。 */
  env?: NodeJS.ProcessEnv
  /** 缺省 process.platform(只影响凭据文件的权限提醒)。 */
  platform?: NodeJS.Platform
}

export interface ClusterSetupPrimaryOpts extends CommonOpts, SetupTargetOpts {
  cluster?: string; epoch?: string; relay?: string; intervalMin?: string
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
  const warnings: string[] = []
  const target = parseSyncTargetArgs(o, o.env ?? process.env, o.platform ?? process.platform, warnings)
  if (!target.ok) return fail(o, io, 'bad_sync_target', target.message)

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
  const sync = nextContinuitySync(cfg.continuity_sync, cluster.value, target.value, interval.value)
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

  if (!url) warnings.push('没有中继地址(--relay wss://…):备机看不到这台在不在,也接管不了')
  if (!sync.value) warnings.push(`没配延续同步(${NO_SYNC_HINT}):备机接管时没有快照可恢复`)
  return report(o, io, {
    ok: true, role: 'primary', clusterId: cluster.value, epoch, relay: url,
    key: { path: keyPath, status: keyStatus },
    continuitySync: sync.value ? syncView(sync.value, true) : null,
    stateFile: join(o.stateDir, HUB_HA_STATE_FILE),
    daemonRunning: (o.daemonRunning ?? (() => daemonRunningIn(o.stateDir)))(),
  }, warnings)
}

export interface ClusterSetupStandbyOpts extends CommonOpts, SetupTargetOpts {
  cluster?: string; keyFile?: string; epoch?: string; relay?: string
}

export async function runClusterSetupStandby(o: ClusterSetupStandbyOpts, io: ClusterCliIo = consoleIo): Promise<number> {
  const cluster = await parseClusterArg(o.cluster)
  if (!cluster.ok) return fail(o, io, 'bad_cluster', cluster.message)
  const epochArg = parseEpochArg(o.epoch)
  if (!epochArg.ok) return fail(o, io, 'bad_epoch', epochArg.message)
  const relay = parseRelayArg(o.relay)
  if (!relay.ok) return fail(o, io, 'bad_relay', relay.message)
  const warnings: string[] = []
  const target = parseSyncTargetArgs(o, o.env ?? process.env, o.platform ?? process.platform, warnings)
  if (!target.ok) return fail(o, io, 'bad_sync_target', target.message)
  if (!configReadable(o.stateDir, io)) return 1
  const cfg = loadAgentConfig(o.stateDir)
  // 降成备机是安全的方向:落盘的状态(哪怕读不出来)直接换掉;纪元缺省不往回退。
  const persisted = readHubHaState(o.stateDir)
  const owned = persisted.ok ? persisted.state?.ownedEpoch : undefined
  const epoch = epochArg.value ?? Math.max(1, cfg.hub_ha?.initialEpoch ?? 0, owned ?? 0)
  const sync = nextContinuitySync(cfg.continuity_sync, cluster.value, target.value, undefined)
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

  if (keyStatus === 'missing') warnings.push('没有主密钥:接管时解不开主机的延续包 — 用 --key-file 导入主机那把')
  if (!url) warnings.push('没有中继地址(--relay wss://…):看不到主机在不在,永远不会接管')
  if (!sync.value) warnings.push(`没配延续同步(${NO_SYNC_HINT}):接管时没有快照可恢复`)
  return report(o, io, {
    ok: true, role: 'standby', clusterId: cluster.value, epoch, relay: url,
    key: { path: keyPath, status: keyStatus },
    continuitySync: sync.value ? syncView(sync.value, false) : null,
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

// ── sync-now / pull-latest ─────────────────────────────────────────────────────────────────

/** 由 continuity_sync.target 造同步目标(测试注入;缺省 features/continuity 的 syncTargetFromConfig)。 */
export type MakeSyncTarget = (stateDir: string, target: SyncTargetSettings) => ContinuitySyncTargetPort

interface SyncOpts extends CommonOpts {
  makeSyncTarget?: MakeSyncTarget
}

type SyncContext = {
  cs: ContinuitySyncSettings
  service: import('../../features/continuity').ContinuityService
}

/** 读 continuity_sync + 主密钥 + 同步目标,造出延续服务。任何一步不行 ⇒ 打印原因,返回退出码。 */
async function openContinuity(o: SyncOpts, io: ClusterCliIo): Promise<SyncContext | number> {
  if (!configReadable(o.stateDir, io)) return 1
  const cs = loadAgentConfig(o.stateDir).continuity_sync
  if (!cs) return fail(o, io, 'not_configured', `没配延续同步 — 先 \`wechat-cc cluster setup-primary/setup-standby\`(${NO_SYNC_HINT})`)
  const { createContinuityService, loadContinuityMasterKey, syncTargetFromConfig } = await import('../../features/continuity')
  const { createSealedBundleAdapter } = await import('../../adapters/continuity/sealed-bundle')
  let masterKey: Uint8Array | null
  try { masterKey = loadContinuityMasterKey(o.stateDir, cs.keyFile) } catch (err) { return fail(o, io, 'key_error', `主密钥:${errText(err)}`) }
  if (!masterKey) return fail(o, io, 'no_key', '没有主密钥 — 主机 `cluster setup-primary` 会生成;备机用 `cluster setup-standby --key-file` 导入主机那把')
  let syncTarget: ContinuitySyncTargetPort
  try { syncTarget = (o.makeSyncTarget ?? syncTargetFromConfig)(o.stateDir, cs.target) } catch (err) {
    return fail(o, io, 'bad_target', `同步目标不合格:${scrubSecret(errText(err), cs.target)}`)
  }
  const service = createContinuityService({
    stateDir: o.stateDir, clusterId: cs.clusterId, masterKey, syncTarget,
    bundle: createSealedBundleAdapter(), includeClusterIdentity: cs.includeClusterIdentity === true,
    ...(o.now ? { now: o.now } : {}),
  })
  return { cs, service }
}

/** 下次开机的身份;没配 hub_ha ⇒ null(单机)。 */
function bootRole(stateDir: string): 'primary' | 'standby' | 'fenced' | null {
  const hub = loadAgentConfig(stateDir).hub_ha
  if (!hub) return null
  const boot = resolveBootHubHaState(hub, readHubHaState(stateDir))
  return boot.startFenced ? 'fenced' : boot.initialRole
}

export interface ClusterSyncNowOpts extends SyncOpts { epoch?: string }

/**
 * 现在就封一份延续包推上去。只有主机(或没配 hub_ha 的单机)能推:备机 / 被挡下的机器拿旧状态
 * 盖掉集群最新的快照,是延续同步最不能出的错(同纪元的 latest 目标端挡不住)。
 */
export async function runClusterSyncNow(o: ClusterSyncNowOpts, io: ClusterCliIo = consoleIo): Promise<number> {
  const epochArg = parseEpochArg(o.epoch)
  if (!epochArg.ok) return fail(o, io, 'bad_epoch', epochArg.message)
  if (epochArg.value === 0) return fail(o, io, 'bad_epoch', '--epoch 要 ≥ 1(延续包的纪元从 1 起)')
  if (!configReadable(o.stateDir, io)) return 1
  const role = bootRole(o.stateDir)
  if (role !== null && role !== 'primary') {
    return fail(o, io, 'not_primary', `这台是${role === 'fenced' ? '被挡下的(fenced)' : '备机'} — 只有主机推延续包,免得拿旧状态盖掉集群最新的快照`)
  }
  const ctx = await openContinuity(o, io)
  if (typeof ctx === 'number') return ctx
  let pointer
  try { pointer = await ctx.service.syncOnce(epochArg.value !== undefined ? { epoch: epochArg.value } : {}) } catch (err) {
    return fail(o, io, 'sync_failed', `推送失败:${scrubSecret(errText(err), ctx.cs.target)}`)
  }
  const target = redactContinuityTarget(ctx.cs.target)
  if (o.json) { io.log(JSON.stringify({ ok: true, clusterId: ctx.cs.clusterId, target, pointer })); return 0 }
  io.log(`✓ 已推送 cluster ${ctx.cs.clusterId} @ epoch ${pointer.epoch} → ${describeTarget(target)}`)
  io.log(`  对象      ${pointer.key}`)
  io.log(`  大小      ${pointer.bytes} 字节`)
  io.log(`  sha256    ${pointer.sha256}`)
  return 0
}

export interface ClusterPullLatestOpts extends SyncOpts { force?: boolean }

/**
 * 把同步目标上最新的延续包拉下来恢复(新电脑 / 备机手动接管)。daemon 开着 db 就不恢复。
 * 本机的 hub_ha / continuity_sync / yi_* 等机器专属配置保留(restoreSealedBundle 缺省如此)。
 */
export async function runClusterPullLatest(o: ClusterPullLatestOpts, io: ClusterCliIo = consoleIo): Promise<number> {
  if ((o.daemonRunning ?? (() => daemonRunningIn(o.stateDir)))()) {
    return fail(o, io, 'daemon_running', 'daemon 正在运行 — 先 `wechat-cc daemon stop`(或停掉 LaunchAgent)再拉')
  }
  const ctx = await openContinuity(o, io)
  if (typeof ctx === 'number') return ctx
  let pulled
  try { pulled = await ctx.service.pullAndRestoreLatest({ daemonRunning: () => false, force: o.force === true }) } catch (err) {
    return fail(o, io, 'pull_failed', `拉取失败:${scrubSecret(errText(err), ctx.cs.target)}`)
  }
  if (!pulled) return fail(o, io, 'no_remote_bundle', `同步目标上还没有 cluster ${ctx.cs.clusterId} 的延续包(主机先 \`cluster sync-now\`)`)
  const { pointer, result } = pulled
  if (!result.ok) {
    const why = result.error === 'epoch_regression'
      ? `远端 epoch ${result.incomingEpoch} 比本机 ${result.currentEpoch} 旧 — 确定要回退就加 --force`
      : result.error === 'epoch_state_unreadable'
        ? '本机 continuity-epoch.json 读不了 — 确定就加 --force'
        : result.error === 'auth_failed'
          ? '解不开:主密钥和封包的那把不一样'
          : result.error === 'daemon_running'
            ? 'daemon 正在运行'
            : `延续包坏了${'detail' in result && result.detail ? `(${scrubSecret(result.detail, ctx.cs.target)})` : ''}`
    if (o.json) { io.log(JSON.stringify({ ok: false, error: result.error, message: why, pointer })); return 1 }
    io.error(`✗ ${why}`)
    return 1
  }
  if (o.json) {
    io.log(JSON.stringify({ ok: true, clusterId: ctx.cs.clusterId, epoch: result.manifest.epoch, pointer, restored: result.restored, undoDir: result.undoDir }))
    return 0
  }
  io.log(`✓ 已恢复 cluster ${ctx.cs.clusterId} @ epoch ${result.manifest.epoch}(${result.restored.length} 项,来自 ${pointer.key})`)
  for (const f of result.restored) io.log(`  · ${f}`)
  io.log(`  被替换的旧文件在 ${result.undoDir} — 确认无误后可删。本机的 hub_ha / 同步设置没动。`)
  return 0
}

// ── doctor ─────────────────────────────────────────────────────────────────────────────────

export type DoctorLevel = 'ok' | 'warn' | 'fail'
export interface DoctorCheck { name: string; ok: boolean; level: DoctorLevel; detail: string }

export interface ClusterDoctorOpts extends CommonOpts {
  /** 再只读地摸一下同步目标(getLatestBundle),看连不连得上、最新纪元是几。 */
  probe?: boolean
  makeSyncTarget?: MakeSyncTarget
  /** 测试注入;缺省 process.env(看 $WECHAT_CONTINUITY_KEY)。 */
  env?: NodeJS.ProcessEnv
  /** 测试注入;缺省 process.platform(0600 检查、macOS 静音)。 */
  platform?: NodeJS.Platform
  /** macOS 静音检查跑外部命令用(测试注入假的)。 */
  macosRun?: MacosQuietDeps['run']
}

const check = (name: string, level: DoctorLevel, detail: string): DoctorCheck => ({ name, ok: level !== 'fail', level, detail })
const zodPaths = (issues: ReadonlyArray<{ path: PropertyKey[] }>): string =>
  [...new Set(issues.map(i => i.path.map(String).join('.') || '(根)'))].join(', ')

/** 本机 PAI 体检:每一项 { name, ok, level, detail }。--probe 时再只读地摸一下同步目标。只读,什么都不写。 */
export async function collectClusterDoctor(o: ClusterDoctorOpts): Promise<DoctorCheck[]> {
  const env = o.env ?? process.env
  const platform = o.platform ?? process.platform
  const checks: DoctorCheck[] = []

  // agent-config.json:读得出来;hub_ha / continuity_sync 写了就要合格(不合格的会被静默丢掉 ⇒ 单机起)。
  const cfgPath = join(o.stateDir, 'agent-config.json')
  let raw: Record<string, unknown> | null = null
  if (!existsSync(cfgPath)) checks.push(check('agent-config', 'warn', '没有 agent-config.json — 全用缺省(单机,没有 hub 主备)'))
  else {
    try { raw = readJsonObject(cfgPath) } catch { raw = null }
    if (!raw) checks.push(check('agent-config', 'fail', `${cfgPath} 读不出来(不是合法的 JSON 对象)— daemon 会全用缺省起`))
    else {
      const bad: string[] = []
      if (raw.hub_ha != null) {
        const r = HubHaSettings.safeParse(raw.hub_ha)
        if (!r.success) bad.push(`hub_ha 不合格(${zodPaths(r.error.issues)})`)
      }
      if (raw.continuity_sync != null) {
        const r = ContinuitySyncSettings.safeParse(raw.continuity_sync)
        if (!r.success) bad.push(`continuity_sync 不合格(${zodPaths(r.error.issues)})`)
      }
      if (bad.length > 0) checks.push(check('agent-config', 'fail', `${bad.join(';')} — 会被忽略`))
      else {
        const hub = loadAgentConfig(o.stateDir).hub_ha
        checks.push(check('agent-config', 'ok', hub ? `hub_ha: ${hub.role} @ epoch ${hub.initialEpoch}` : '读得出来;没配 hub_ha(单机)'))
      }
    }
  }
  const cfg = raw ? loadAgentConfig(o.stateDir) : null
  const hub = cfg?.hub_ha
  const cs = cfg?.continuity_sync

  // hub-ha-state.json:坏了 ⇒ 会按 fenced 起;fenced ⇒ 要 reset-fenced 才回来。
  const persisted = readHubHaState(o.stateDir)
  if (!persisted.ok) checks.push(check('hub-ha-state', 'fail', `${HUB_HA_STATE_FILE} 读不出来 — 会按 fenced 起;确认谁是主机后 \`wechat-cc cluster reset-fenced\``))
  else if (!persisted.state) checks.push(check('hub-ha-state', 'ok', hub ? `还没落过盘 — 按配置(${hub.role})起` : '没有(单机)'))
  else if (persisted.state.role === 'fenced') {
    checks.push(check('hub-ha-state', 'warn', `在 epoch ${persisted.state.ownedEpoch} 被挡下(fenced)— 确认另一台的状态后 \`wechat-cc cluster reset-fenced\``))
  } else if (!hub) checks.push(check('hub-ha-state', 'warn', `落盘是 ${describeState(persisted.state)},但没配 hub_ha — 这份状态现在不起作用`))
  else checks.push(check('hub-ha-state', 'ok', describeState(persisted.state)))

  // continuity_sync + 本机纪元
  const epoch = readContinuityEpoch(o.stateDir)
  if (!cs) checks.push(check('continuity-sync', hub ? 'warn' : 'ok', hub ? `hub 主备没配延续同步 — 接管时没有快照可恢复(${NO_SYNC_HINT})` : '没配(单机不需要)'))
  else if (!epoch.ok) checks.push(check('continuity-sync', 'fail', `${CONTINUITY_EPOCH_FILE} 读不出来 — 恢复会被拒(要 --force)`))
  else {
    const local = epoch.record?.epoch !== undefined ? `本机纪元 ${epoch.record.epoch}` : '本机还没恢复过'
    checks.push(check('continuity-sync', 'ok', `cluster ${cs.clusterId} → ${describeTarget(redactContinuityTarget(cs.target))};${local}`))
  }

  // continuity.key:在、合格、只有主人读得到(POSIX 0600)。
  const keyPath = cs?.keyFile ? resolve(o.stateDir, cs.keyFile) : join(o.stateDir, CONTINUITY_KEY_FILE)
  const { CONTINUITY_KEY_ENV, readMasterKeyFile } = await import('../../adapters/continuity/master-key')
  if (!existsSync(keyPath)) {
    const fromEnv = !cs?.keyFile && given(env[CONTINUITY_KEY_ENV])
    if (fromEnv) checks.push(check('continuity-key', 'ok', `没有 ${keyPath},用 $${CONTINUITY_KEY_ENV}`))
    else if (cs) checks.push(check('continuity-key', 'fail', `没有主密钥 ${keyPath} — 延续包封不了也解不开`))
    else if (hub) checks.push(check('continuity-key', 'warn', `没有主密钥 ${keyPath} — 配延续同步前要先有(主机 setup-primary 会生成)`))
    else checks.push(check('continuity-key', 'ok', '没有(单机不需要)'))
  } else {
    let level: DoctorLevel = 'ok'
    let detail = `${keyPath} 合格`
    try { readMasterKeyFile(keyPath) } catch { level = 'fail'; detail = `${keyPath} 不是 32 字节的 base64url 主密钥` }
    if (level === 'ok' && platform !== 'win32' && process.platform !== 'win32') {   // 同 readS3CredsFile:Windows 的 mode 位没有意义
      try {
        const mode = statSync(keyPath).mode & 0o777
        if ((mode & 0o077) !== 0) { level = 'fail'; detail = `${keyPath} 权限是 0${mode.toString(8)},别人也读得到 — chmod 600 它` }
        else detail = `${keyPath} 合格(0${mode.toString(8)})`
      } catch (err) { level = 'warn'; detail = `${keyPath} 权限查不了:${errText(err)}` }
    }
    checks.push(check('continuity-key', level, detail))
  }

  // 中继:hub 主备靠它看对方在不在 —— 要有 relay_v2_url,且 remote_tunnel 开着。
  const relayUrl = typeof cfg?.relay_v2_url === 'string' && cfg.relay_v2_url.trim() !== '' ? cfg.relay_v2_url.trim() : null
  const tunnel = cfg?.remote_tunnel === true
  if (relayUrl && tunnel) checks.push(check('relay', 'ok', `${relayUrl}(远程隧道开)`))
  else if (relayUrl) checks.push(check('relay', hub ? 'fail' : 'warn', `${relayUrl} 配了但 remote_tunnel 没开 — ${hub ? 'hub 主备连不上中继' : '中继不会被用上'}`))
  else if (tunnel) checks.push(check('relay', 'warn', 'remote_tunnel 开着但没有 relay_v2_url'))
  else checks.push(check('relay', hub ? 'fail' : 'ok', hub ? '没配中继(relay_v2_url)— hub 主备看不到对方在不在' : '没配(单机不需要)'))

  // 技能库
  try {
    const { createFsSkillsVault } = await import('../../adapters/skills-vault/fs-skills-vault')
    const n = createFsSkillsVault(o.stateDir).listSkills().length
    checks.push(check('skills', 'ok', `技能库里 ${n} 个技能`))
  } catch (err) { checks.push(check('skills', 'warn', `技能库读不了:${errText(err)}`)) }

  // macOS 静音(只有 darwin 有这些开关)
  if (platform === 'darwin') {
    const q = inspectMacosQuietState({ platform, ...(o.macosRun ? { run: o.macosRun } : {}) })
    checks.push(q.crashDialogSuppressed
      ? check('macos-quiet', 'ok', `崩溃对话框已压住(DialogType=${q.dialogType ?? '?'})`)
      : check('macos-quiet', 'warn', `崩溃对话框没压住(DialogType=${q.dialogType ?? '未设置'})— \`wechat-cc hand quiet-macos --apply\``))
  } else checks.push(check('macos-quiet', 'ok', `不是 macOS(${platform}),跳过`))

  // --probe:只读地摸一下同步目标。
  if (o.probe) {
    if (!cs) checks.push(check('sync-target', 'warn', '--probe:没配延续同步,没东西可摸'))
    else {
      const { syncTargetFromConfig } = await import('../../features/continuity')
      try {
        const latest = await (o.makeSyncTarget ?? syncTargetFromConfig)(o.stateDir, cs.target).getLatestBundle(cs.clusterId)
        if (!latest) checks.push(check('sync-target', 'warn', `连得上,但还没有 cluster ${cs.clusterId} 的延续包(主机 \`cluster sync-now\`)`))
        else {
          const p = latest.pointer
          const local = epoch.ok ? epoch.record?.epoch : undefined
          const behind = local !== undefined && p.epoch < local
          checks.push(check('sync-target', behind ? 'warn' : 'ok',
            `连得上;最新 epoch ${p.epoch}(${p.bytes} 字节,${p.updatedAt},sha256 ${p.sha256.slice(0, 12)}…)${behind ? ` — 比本机纪元 ${local} 旧` : ''}`))
        }
      } catch (err) {
        checks.push(check('sync-target', 'fail', `摸不到同步目标:${scrubSecret(errText(err), cs.target)}`))
      }
    }
  }
  return checks
}

export async function runClusterDoctor(o: ClusterDoctorOpts, io: ClusterCliIo = consoleIo): Promise<number> {
  const checks = await collectClusterDoctor(o)
  const ok = checks.every(c => c.ok)
  if (o.json) { io.log(JSON.stringify({ ok, checks })); return ok ? 0 : 1 }
  const mark = { ok: '✓', warn: '⚠', fail: '✗' } as const
  for (const c of checks) io.log(`${mark[c.level]} ${c.name.padEnd(16)}${c.detail}`)
  const fails = checks.filter(c => c.level === 'fail').length
  const warns = checks.filter(c => c.level === 'warn').length
  io.log(ok ? `体检通过${warns > 0 ? `(${warns} 条提醒)` : ''}` : `${fails} 项不通过${warns > 0 ? `,${warns} 条提醒` : ''}`)
  return ok ? 0 : 1
}

// ── citty ──────────────────────────────────────────────────────────────────────────────────

const exitWith = (code: number): void => { if (code !== 0) process.exit(code) }
const jsonArg = { type: 'boolean', description: '输出 JSON' } as const

/** S3 / R2 同步目标的参数。没有 secret 参数:secret 只从 --s3-creds-file 或环境变量读(argv 在 ps 里人人看得见)。 */
const s3Args = {
  's3-endpoint': { type: 'string', description: 'S3 兼容桶的地址 https://…(Cloudflare R2:https://<account>.r2.cloudflarestorage.com)' },
  's3-bucket': { type: 'string', description: '桶名' },
  's3-region': { type: 'string', description: 'SigV4 区域(默认 auto,R2 就用它)' },
  's3-prefix': { type: 'string', description: '桶里的键前缀,如 tendhearth/continuity(可选)' },
  's3-creds-file': { type: 'string', description: 'JSON 凭据文件 { accessKeyId, secretAccessKey };不给就读 CONTINUITY_S3_ACCESS_KEY_ID / CONTINUITY_S3_SECRET_ACCESS_KEY(或 AWS_*)' },
} as const

const s3ArgsOf = (args: Record<string, unknown>): S3TargetArgs => {
  const str = (k: string): string | undefined => (typeof args[k] === 'string' ? args[k] as string : undefined)
  return { s3Endpoint: str('s3-endpoint'), s3Bucket: str('s3-bucket'), s3Region: str('s3-region'), s3Prefix: str('s3-prefix'), s3CredsFile: str('s3-creds-file') }
}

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
    'sync-dir': { type: 'string', description: '延续包同步目录(两台都能访问的共享目录;与 --s3-* 二选一)' },
    ...s3Args,
    'interval-min': { type: 'string', description: '延续包同步间隔(分钟,默认 60)' },
    json: jsonArg,
  },
  async run({ args }) {
    exitWith(await runClusterSetupPrimary({
      stateDir: STATE_DIR, cluster: args.cluster, epoch: args.epoch, relay: args.relay,
      syncDir: args['sync-dir'], ...s3ArgsOf(args), intervalMin: args['interval-min'], json: Boolean(args.json),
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
    'sync-dir': { type: 'string', description: '延续包同步目录(与主机一致;与 --s3-* 二选一)' },
    ...s3Args,
    json: jsonArg,
  },
  async run({ args }) {
    exitWith(await runClusterSetupStandby({
      stateDir: STATE_DIR, cluster: args.cluster, keyFile: args['key-file'], epoch: args.epoch, relay: args.relay,
      syncDir: args['sync-dir'], ...s3ArgsOf(args), json: Boolean(args.json),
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

const clusterSyncNowCmd = defineCommand({
  meta: { name: 'sync-now', description: '现在就封一份延续包推到同步目标(只有主机 / 单机能推)' },
  args: {
    epoch: { type: 'string', description: '纪元,≥ 1 的整数(默认本机已知的最大纪元)' },
    json: jsonArg,
  },
  async run({ args }) { exitWith(await runClusterSyncNow({ stateDir: STATE_DIR, epoch: args.epoch, json: Boolean(args.json) })) },
})

const clusterPullLatestCmd = defineCommand({
  meta: { name: 'pull-latest', description: '把同步目标上最新的延续包拉回来恢复(先停 daemon;本机的 hub_ha / 同步设置保留)' },
  args: {
    force: { type: 'boolean', description: '远端纪元比本机旧(或本机纪元记录读不了)也恢复' },
    json: jsonArg,
  },
  async run({ args }) { exitWith(await runClusterPullLatest({ stateDir: STATE_DIR, force: Boolean(args.force), json: Boolean(args.json) })) },
})

const clusterDoctorCmd = defineCommand({
  meta: { name: 'doctor', description: 'PAI 体检:配置、纪元状态、主密钥(0600)、中继、技能库、macOS 静音;--probe 再只读地摸一下同步目标' },
  args: {
    probe: { type: 'boolean', description: '只读地读一下同步目标的 latest(看连不连得上、最新纪元)' },
    json: jsonArg,
  },
  async run({ args }) { exitWith(await runClusterDoctor({ stateDir: STATE_DIR, probe: Boolean(args.probe), json: Boolean(args.json) })) },
})

export const clusterCmd = defineCommand({
  meta: { name: 'cluster', description: '多机集群:hub 主备 + 主权延续(status / setup-primary / setup-standby / reset-fenced / sync-now / pull-latest / doctor)' },
  subCommands: {
    status: clusterStatusCmd,
    'setup-primary': clusterSetupPrimaryCmd,
    'setup-standby': clusterSetupStandbyCmd,
    'reset-fenced': clusterResetFencedCmd,
    'sync-now': clusterSyncNowCmd,
    'pull-latest': clusterPullLatestCmd,
    doctor: clusterDoctorCmd,
  },
})
