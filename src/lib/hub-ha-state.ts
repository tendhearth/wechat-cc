/**
 * hub-ha-state —— 多机 hub 主备的「我拥有哪个纪元、我现在是什么身份」落盘(`<stateDir>/hub-ha-state.json`)。
 *
 * 为什么要落盘:纪元只在内存里时,
 *  - 备机接管到 epoch 3 后重启 ⇒ 按 agent-config 的 `standby / initialEpoch 1` 起来,丢了自己已经是主机这件事;
 *  - 被更高纪元挡下(fenced)的旧主机重启 ⇒ 又按 `primary` 去登中继,被中继再挡一次之前,它已经开始干主机的活。
 *
 * 只有「权威的」转换才写(daemon 的 hub-ha 模块负责):接管 App 面 / 微信面成功、被 fenced、主人让它回到备机;
 * CLI 的 `cluster setup-* / reset-fenced` 也写。备机旁听到的纪元不写 —— 那不是它拥有的纪元。
 *
 * 读的语义:文件不在 = 从没写过(按配置起);文件在但读不出来 / 形状不对 = **按 fenced 起(fail closed)**,
 * 由主人 `wechat-cc cluster reset-fenced` 明说怎么办 —— 宁可不当主机,也不在不知道历史的时候自称主机。
 *
 * 这里是 src/lib(地基):只用 node 和 lib 自己。
 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { writeJsonAtomic } from './json-file'
import { readJsonFile } from './read-json-file'

export const HUB_HA_STATE_FILE = 'hub-ha-state.json'

export type HubHaPersistedRole = 'primary' | 'standby' | 'fenced'

export interface HubHaPersistedState {
  v: 1
  ownedEpoch: number
  role: HubHaPersistedRole
  wechatPromoted: boolean
  /**
   * 这台的主机身份是**接管来的**(备机满 appTakeoverMs 接了 App 面),不是配置的原生主机。缺省 ⇒ false。
   * 和 `wechatPromoted: false` 一起 ⇒ 还在微信接管窗口里:重启后也不能直接拉微信(会把可能还活着的旧主机挤下线)。
   */
  appPromoted?: boolean
  /** 接管时认定的「旧主机掉线时刻」(本机钟,ms)。重启后接着这个时刻算 wechatTakeoverMs,而不是从开机重新计。 */
  primaryOfflineAt?: number | null
  updatedAt: string
}

export type HubHaStateRead =
  | { ok: true; state: HubHaPersistedState | null }
  | { ok: false; error: 'corrupt' }

export interface HubHaBootConfig { role: 'primary' | 'standby'; initialEpoch: number }

export interface HubHaBootState {
  initialRole: 'primary' | 'standby'
  /** true ⇒ 起来就是 fenced(不登主机、不干主机的活),直到主人 reset-fenced / rejoin。 */
  startFenced: boolean
  initialEpoch: number
  wechatAlreadyPromoted: boolean
  /** 落盘的主机身份是接管来的(见 HubHaPersistedState.appPromoted)。 */
  appPromoted: boolean
  /** 接管时认定的旧主机掉线时刻;没有 ⇒ null。 */
  primaryOfflineAt: number | null
}

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

/**
 * 形状合格 ⇒ 规整后的状态(多余的键丢掉);不合格 ⇒ null。
 * `appPromoted` / `primaryOfflineAt` 是后加的可选键:没写就不出现在结果里(老文件原样读回),写了但形状不对 ⇒ 不合格。
 */
export function parseHubHaState(raw: unknown): HubHaPersistedState | null {
  if (!isRecord(raw)) return null
  const { v, ownedEpoch, role, wechatPromoted, updatedAt, appPromoted, primaryOfflineAt } = raw
  if (v !== 1) return null
  if (typeof ownedEpoch !== 'number' || !Number.isSafeInteger(ownedEpoch) || ownedEpoch < 0) return null
  if (role !== 'primary' && role !== 'standby' && role !== 'fenced') return null
  if (typeof wechatPromoted !== 'boolean') return null
  if (typeof updatedAt !== 'string') return null
  const hasAppPromoted = 'appPromoted' in raw
  if (hasAppPromoted && typeof appPromoted !== 'boolean') return null
  const hasOfflineAt = 'primaryOfflineAt' in raw
  if (hasOfflineAt && !(primaryOfflineAt === null || (typeof primaryOfflineAt === 'number' && Number.isFinite(primaryOfflineAt)))) return null
  return {
    v: 1, ownedEpoch, role, wechatPromoted,
    ...(hasAppPromoted ? { appPromoted: appPromoted as boolean } : {}),
    ...(hasOfflineAt ? { primaryOfflineAt: primaryOfflineAt as number | null } : {}),
    updatedAt,
  }
}

export function readHubHaState(stateDir: string): HubHaStateRead {
  const path = join(stateDir, HUB_HA_STATE_FILE)
  if (!existsSync(path)) return { ok: true, state: null }
  let raw: unknown
  try {
    raw = readJsonFile(path)
  } catch (err) {
    // existsSync 和读之间被删了:跟「不在」一样。别的读错(权限、是个目录、不是 JSON)⇒ 坏了。
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return { ok: true, state: null }
    return { ok: false, error: 'corrupt' }
  }
  const state = parseHubHaState(raw)
  return state ? { ok: true, state } : { ok: false, error: 'corrupt' }
}

export function writeHubHaState(stateDir: string, state: HubHaPersistedState): void {
  writeJsonAtomic(join(stateDir, HUB_HA_STATE_FILE), state, { mode: 0o600 })
}

/**
 * 开机按「配置 + 落盘状态」定身份。
 *
 *  - 读不出来 ⇒ fenced(fail closed)。
 *  - 没落过盘 ⇒ 照配置。
 *  - 落盘是 fenced ⇒ 还是 fenced(哪怕配置写着 primary;要解除走 `cluster reset-fenced`)。
 *  - 落盘是 primary 且纪元不比配置旧 ⇒ 以那个纪元当主机(接管过的备机重启后仍是主机)。接管来的(appPromoted)连同
 *    旧主机掉线时刻一起带回来:微信接管窗口(wechatTakeoverMs)跨重启接着算,没到点之前重启也不拉微信。
 *  - 落盘是 standby 且纪元不比配置旧 ⇒ 当备机。**不照配置的 primary 起**:中继对「同纪元」的主机登录是顶掉在线的
 *    那台,一台被挡下后回到备机的旧主机若按配置的 primary + 学到的纪元登录,会把真正的主机挤下去。
 *  - 配置的纪元比落盘的新 ⇒ 主人改过配置,照配置(纪元取两者大的)。
 */
export function resolveBootHubHaState(cfg: HubHaBootConfig, read: HubHaStateRead): HubHaBootState {
  const plain = { wechatAlreadyPromoted: false, appPromoted: false, primaryOfflineAt: null } as const
  if (!read.ok) return { initialRole: 'standby', startFenced: true, initialEpoch: cfg.initialEpoch, ...plain }
  const s = read.state
  if (s === null) return { initialRole: cfg.role, startFenced: false, initialEpoch: cfg.initialEpoch, ...plain }
  const epoch = Math.max(cfg.initialEpoch, s.ownedEpoch)
  if (s.role === 'fenced') return { initialRole: 'standby', startFenced: true, initialEpoch: epoch, ...plain }
  if (s.ownedEpoch >= cfg.initialEpoch) {
    if (s.role === 'primary') {
      return {
        initialRole: 'primary', startFenced: false, initialEpoch: s.ownedEpoch,
        wechatAlreadyPromoted: s.wechatPromoted,
        appPromoted: s.appPromoted === true,
        primaryOfflineAt: typeof s.primaryOfflineAt === 'number' ? s.primaryOfflineAt : null,
      }
    }
    return { initialRole: 'standby', startFenced: false, initialEpoch: s.ownedEpoch, ...plain }
  }
  return { initialRole: cfg.role, startFenced: false, initialEpoch: epoch, ...plain }
}
