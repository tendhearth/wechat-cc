/**
 * hub-failover —— 多机 hub 的分级接管协调器(纯用例层,不碰 node / 定时器 / 网络)。
 *
 * 一台主机(primary)持有 hub 纪元;备机(standby)连着中继旁听:中继发 `primary_status` /
 * `primary_offline`(见 packages/protocol relay.ts)。主机掉线后分两级接管:
 *
 *   1. App 面(手机 / 桌面经中继连进来的那一面):掉线满 `appTakeoverMs`(默认 90 秒)⇒ 纪元 +1,
 *      先 `restoreLatestSnapshot(next)` 再 `promoteAppSurface(next)`(拿新纪元登中继,中继把旧主机挡在外面)。
 *   2. 微信面:微信同一账号只能一处在线,抢早了会把其实还活着的主机挤下线 ⇒ 等更久
 *      (`wechatTakeoverMs`,默认 20 分钟),或主人 `confirmWechatTakeover()` 明说接管。
 *      这期间主机又报在线(primary_status online)⇒ 不再自动接微信,只等主人确认。
 *
 * 被护栏挡下(中继回 `epoch_stale`)⇒ 立刻 `fenced`,停掉主机职责(只停一次)。
 * 主机端也会收到 epoch 比自己高的状态帧 —— 那就是有人用更高纪元接管了,同样按 fenced 处理。
 *
 * 不自己起定时器:由组装的地方周期性调 `evaluateTick()`。所有会调 deps 的动作排队串行,
 * 两次 tick 叠在一起也不会升两次;升到一半被 fenced ⇒ 后面的步骤不再做。
 */

export type HubFailoverRole = 'primary' | 'standby' | 'fenced'

export interface HubFailoverState {
  role: HubFailoverRole
  epoch: number
  primaryOnline: boolean
  primaryOfflineAt: number | null
  appPromoted: boolean
  wechatPromoted: boolean
}

export interface HubFailoverDeps {
  /** 被更高纪元挡下:停掉一切主机职责(微信收发、中继主机连接、定时任务 …)。只会被调一次。 */
  stopPrimaryDuties: () => void | Promise<void>
  /** 接管 App 面之前,恢复最近一份快照。 */
  restoreLatestSnapshot: (nextEpoch: number) => Promise<void>
  /** 用新纪元接管 App 面(以 primary 身份登中继)。 */
  promoteAppSurface: (nextEpoch: number) => Promise<void>
  /** 接管微信面。 */
  promoteWechatSurface: (epoch: number) => Promise<void>
  now?: () => number
  appTakeoverMs?: number
  wechatTakeoverMs?: number
  initialRole?: 'primary' | 'standby'
  initialEpoch?: number
  /**
   * 重启前已经是接管来的主机(App 面已接)。和 `initialWechatPromoted: false`、`initialPrimaryOfflineAt` 一起,
   * 让微信接管窗口跨重启接着算:到了 `initialPrimaryOfflineAt + wechatTakeoverMs` 才自动接微信,主人确认则随时可接。
   */
  initialAppPromoted?: boolean
  /** 重启前微信面已经接了。 */
  initialWechatPromoted?: boolean
  /** 重启前认定的旧主机掉线时刻(本机钟)。 */
  initialPrimaryOfflineAt?: number | null
}

/** 这次调用实际做了哪几级接管。 */
export type HubFailoverStep = 'app' | 'wechat'

export interface HubFailoverCoordinator {
  state(): HubFailoverState
  onEpochStale(remoteEpoch: number): Promise<void>
  onPrimaryStatus(online: boolean, remoteEpoch: number): void
  onPrimaryOffline(remoteEpoch: number, at?: number): void
  evaluateTick(): Promise<HubFailoverStep[]>
  confirmWechatTakeover(): Promise<HubFailoverStep[]>
  /** 被挡下的那台回到备机身份(重新旁听,能再次接管)。只对 fenced 有效。 */
  rejoinAsStandby(): boolean
}

export const DEFAULT_APP_TAKEOVER_MS = 90_000
export const DEFAULT_WECHAT_TAKEOVER_MS = 1_200_000

const validEpoch = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0
const validDuration = (n: number) => Number.isFinite(n) && n >= 0

export function createHubFailoverCoordinator(deps: HubFailoverDeps): HubFailoverCoordinator {
  const now = deps.now ?? (() => Date.now())
  const appTakeoverMs = deps.appTakeoverMs ?? DEFAULT_APP_TAKEOVER_MS
  const wechatTakeoverMs = deps.wechatTakeoverMs ?? DEFAULT_WECHAT_TAKEOVER_MS
  if (!validDuration(appTakeoverMs) || !validDuration(wechatTakeoverMs)) throw new Error('hub_failover_invalid_timeout')
  const initialEpoch = deps.initialEpoch ?? 0
  if (!validEpoch(initialEpoch)) throw new Error('hub_failover_invalid_epoch')

  const s: HubFailoverState = {
    role: deps.initialRole ?? 'standby',
    epoch: initialEpoch,
    primaryOnline: false,
    primaryOfflineAt: deps.initialPrimaryOfflineAt ?? null,
    appPromoted: deps.initialAppPromoted === true,
    wechatPromoted: deps.initialWechatPromoted === true,
  }
  let stopped = false
  let queue: Promise<unknown> = Promise.resolve()
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const p = queue.then(fn)
    queue = p.then(() => undefined, () => undefined)
    return p
  }
  // 经函数读:TS 会把 s.role 的收窄带过 await,而 onEpochStale 恰恰会在 await 期间改它。
  const isFenced = () => s.role === 'fenced'
  const bumpEpoch = (remote: number) => { if (validEpoch(remote)) s.epoch = Math.max(s.epoch, remote) }

  function onEpochStale(remoteEpoch: number): Promise<void> {
    s.role = 'fenced'
    bumpEpoch(remoteEpoch)
    if (stopped) return Promise.resolve()
    stopped = true
    try { return Promise.resolve(deps.stopPrimaryDuties()) } catch (err) { return Promise.reject(err) }
  }

  /** 自己是主机却看到更高的纪元 ⇒ 别人已经接管了。 */
  function fencedByHigher(remoteEpoch: number): boolean {
    return s.role === 'primary' && validEpoch(remoteEpoch) && remoteEpoch > s.epoch
  }

  function onPrimaryStatus(online: boolean, remoteEpoch: number): void {
    if (fencedByHigher(remoteEpoch)) { void onEpochStale(remoteEpoch).catch(() => {}); return }
    s.primaryOnline = online
    if (online) s.primaryOfflineAt = null
    bumpEpoch(remoteEpoch)
  }

  function onPrimaryOffline(remoteEpoch: number, at?: number): void {
    if (fencedByHigher(remoteEpoch)) { void onEpochStale(remoteEpoch).catch(() => {}); return }
    s.primaryOnline = false
    s.primaryOfflineAt = typeof at === 'number' && Number.isFinite(at) ? at : now()
    bumpEpoch(remoteEpoch)
  }

  /** 第一级:纪元 +1,恢复快照,接管 App 面。失败 ⇒ 状态不变(下次 tick 重试),错误往外抛。 */
  async function promoteApp(): Promise<boolean> {
    const nextEpoch = s.epoch + 1
    await deps.restoreLatestSnapshot(nextEpoch)
    if (isFenced()) return false
    await deps.promoteAppSurface(nextEpoch)
    if (isFenced()) return false
    s.role = 'primary'
    s.epoch = Math.max(s.epoch, nextEpoch)
    s.appPromoted = true
    return true
  }

  async function promoteWechat(): Promise<boolean> {
    await deps.promoteWechatSurface(s.epoch)
    if (isFenced()) return false
    s.wechatPromoted = true
    return true
  }

  const appDue = () => s.role === 'standby' && !s.appPromoted && !s.primaryOnline &&
    s.primaryOfflineAt !== null && now() - s.primaryOfflineAt >= appTakeoverMs
  const wechatDue = () => s.role === 'primary' && s.appPromoted && !s.wechatPromoted && !s.primaryOnline &&
    s.primaryOfflineAt !== null && now() - s.primaryOfflineAt >= wechatTakeoverMs

  function evaluateTick(): Promise<HubFailoverStep[]> {
    return serial(async () => {
      const steps: HubFailoverStep[] = []
      if (appDue()) { if (!(await promoteApp())) return steps; steps.push('app') }
      if (wechatDue() && (await promoteWechat())) steps.push('wechat')
      return steps
    })
  }

  function confirmWechatTakeover(): Promise<HubFailoverStep[]> {
    return serial(async () => {
      const steps: HubFailoverStep[] = []
      if (s.role === 'fenced') return steps
      // 本来就是主机(不是接管来的):微信本就在这台,没什么可接。
      if (s.role === 'primary' && !s.appPromoted) return steps
      if (!s.appPromoted) { if (!(await promoteApp())) return steps; steps.push('app') }
      if (!s.wechatPromoted && (await promoteWechat())) steps.push('wechat')
      return steps
    })
  }

  function rejoinAsStandby(): boolean {
    if (s.role !== 'fenced') return false
    s.role = 'standby'
    s.primaryOnline = false
    s.primaryOfflineAt = null
    s.appPromoted = false
    s.wechatPromoted = false
    stopped = false
    return true
  }

  return {
    state: () => ({ ...s }),
    onEpochStale, onPrimaryStatus, onPrimaryOffline, evaluateTick, confirmWechatTakeover, rejoinAsStandby,
  }
}
