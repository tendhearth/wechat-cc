/**
 * hub-ha —— 多机 hub 主备(Wave 2)接进 daemon 的那一层:读配置、包 Wave 1 的 `createHubFailoverCoordinator`
 * (src/app/hub-failover.ts)、经 `ctx.interval` 周期性 `evaluateTick()`。
 *
 * **默认关**:`agent-config.json` 里没有 `hub_ha`(或写坏了)⇒ `enabled` 为 false ⇒ 模块 off,单机 daemon 一个字节都不变。
 *
 *   "hub_ha": { "role": "primary" | "standby", "initialEpoch": 0,
 *               "appTakeoverMs"?: 90000, "wechatTakeoverMs"?: 1200000, "tickIntervalMs"?: 5000 }
 *
 * 对外(HubHaRuntime):
 *  - `loginOpts()`:中继登录时带的 `{ epoch, hubRole }`(fenced 按 standby 报,不再以主机身份登)。
 *  - `onRelayControl(msg)`:中继发来的控制帧 —— `primary_status` / `primary_offline` / `{ error: 'epoch_stale' }`
 *    —— 喂给协调器。别的帧原样忽略。
 *  - `bindHooks(...)`:真正「停主机职责 / 恢复快照 / 接管 App 面 / 接管微信面」的那几件事由别的模块晚绑定进来
 *    (它们大多 needs 一大串上游,这里不 import,免得成环)。没绑的接管钩子 ⇒ 抛 ⇒ 协调器这次不升、状态不变、
 *    下一拍重试 —— 宁可不接管,也不在没接好的时候自称主机。
 *
 * 纪元不落盘:`initialEpoch` 由主人在配置里给;运行中从中继帧里学到的更高纪元只留在内存(落盘的语义 —— 哪些
 * 纪元算「我拥有的」—— 另立项,不在这一层猜)。
 */
import { join } from 'node:path'
import { readJsonFile } from '../../lib/read-json-file'
import {
  createHubFailoverCoordinator,
  type HubFailoverCoordinator, type HubFailoverState, type HubFailoverStep,
} from '../../app/hub-failover'
import type { DaemonModule } from '../modules/container'

export type HubHaRole = 'primary' | 'standby'

export interface HubHaConfig {
  role: HubHaRole
  initialEpoch: number
  appTakeoverMs?: number
  wechatTakeoverMs?: number
  tickIntervalMs?: number
}

/** 晚绑定的那几件事(签名与 HubFailoverDeps 一致)。 */
export interface HubHaHooks {
  stopPrimaryDuties: () => void | Promise<void>
  restoreLatestSnapshot: (nextEpoch: number) => Promise<void>
  promoteAppSurface: (nextEpoch: number) => Promise<void>
  promoteWechatSurface: (epoch: number) => Promise<void>
}

export interface HubHaLoginOpts { epoch: number; hubRole: HubHaRole }

export interface HubHaRuntime {
  loginOpts(): HubHaLoginOpts
  onRelayControl(msg: Record<string, unknown>): void
  confirmWechatTakeover(): Promise<void>
  rejoinAsStandby(): void
  state(): HubFailoverState
  bindHooks(hooks: Partial<HubHaHooks>): void
}

export interface HubHaFeatureDeps {
  stateDir: string
  now?: () => number
  /** 开机就有的钩子(也可以之后经 runtime.bindHooks 再绑)。 */
  hooks?: Partial<HubHaHooks>
}

export const HUB_HA_CONFIG_FILE = 'agent-config.json'
export const DEFAULT_HUB_HA_TICK_MS = 5_000
/** setInterval 的合法上限(2³¹−1 ms);再大会被当成 1ms 狂跑。 */
const MAX_TIMER_MS = 0x7fffffff

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const validEpoch = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0
const validDuration = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0

/** 解析 `hub_ha` 一块;不合格(角色不对、纪元不是非负整数、时长是负数 / 非数)⇒ null。 */
export function parseHubHaConfig(raw: unknown): HubHaConfig | null {
  if (!isRecord(raw)) return null
  const { role, initialEpoch, appTakeoverMs, wechatTakeoverMs, tickIntervalMs } = raw
  if (role !== 'primary' && role !== 'standby') return null
  if (!validEpoch(initialEpoch)) return null
  for (const d of [appTakeoverMs, wechatTakeoverMs]) if (d !== undefined && !validDuration(d)) return null
  if (tickIntervalMs !== undefined && !(validDuration(tickIntervalMs) && tickIntervalMs > 0)) return null
  return {
    role, initialEpoch,
    ...(appTakeoverMs !== undefined ? { appTakeoverMs: appTakeoverMs as number } : {}),
    ...(wechatTakeoverMs !== undefined ? { wechatTakeoverMs: wechatTakeoverMs as number } : {}),
    ...(tickIntervalMs !== undefined ? { tickIntervalMs: tickIntervalMs as number } : {}),
  }
}

/** 读 `<stateDir>/agent-config.json` 的 `hub_ha`。文件不在、读不出来、没这一块、写坏了 ⇒ null(= 单机)。 */
export function readHubHaConfig(stateDir: string): HubHaConfig | null {
  let raw: unknown
  try { raw = readJsonFile(join(stateDir, HUB_HA_CONFIG_FILE)) } catch { return null }
  return isRecord(raw) ? parseHubHaConfig(raw.hub_ha) : null
}

export function isHubHaConfigured(stateDir: string): boolean {
  return readHubHaConfig(stateDir) !== null
}

/** 实际用的 tick 间隔:缺省 5 秒,封顶 2³¹−1,至少 1ms。 */
export function hubHaTickMs(cfg: Pick<HubHaConfig, 'tickIntervalMs'>): number {
  const t = cfg.tickIntervalMs
  if (typeof t !== 'number' || !Number.isFinite(t) || t <= 0) return DEFAULT_HUB_HA_TICK_MS
  return Math.min(Math.max(Math.floor(t), 1), MAX_TIMER_MS)
}

const errMsg = (err: unknown): string => err instanceof Error ? err.message : String(err)

/**
 * 解析中继的控制帧并喂给协调器。认不出的帧 ⇒ 什么都不做(返回 false)。
 * `primary_offline.at` 是中继的钟:封到不晚于本机「现在」,中继钟快了也不会把接管往后推。
 */
export function feedRelayControl(
  coordinator: Pick<HubFailoverCoordinator, 'onPrimaryStatus' | 'onPrimaryOffline' | 'onEpochStale' | 'state'>,
  msg: Record<string, unknown>,
  now: () => number,
  onError: (err: unknown) => void,
): boolean {
  if (!isRecord(msg)) return false
  const status = msg.primary_status
  if (isRecord(status) && typeof status.online === 'boolean' && validEpoch(status.epoch)) {
    coordinator.onPrimaryStatus(status.online, status.epoch)
    return true
  }
  const offline = msg.primary_offline
  if (isRecord(offline) && validEpoch(offline.epoch)) {
    const at = typeof offline.at === 'number' && Number.isFinite(offline.at) ? Math.min(offline.at, now()) : undefined
    coordinator.onPrimaryOffline(offline.epoch, at)
    return true
  }
  if (msg.error === 'epoch_stale') {
    // 中继目前只回 { error },不带纪元;带了(currentEpoch)就记下,不带就按自己知道的。
    const remote = validEpoch(msg.currentEpoch) ? msg.currentEpoch : coordinator.state().epoch
    void coordinator.onEpochStale(remote).catch(onError)
    return true
  }
  return false
}

export function hubHaFeature(deps: HubHaFeatureDeps): DaemonModule<HubHaRuntime> {
  const { stateDir } = deps
  const now = deps.now ?? (() => Date.now())
  return {
    name: 'hub-ha',
    optional: true,
    enabled: () => isHubHaConfigured(stateDir),
    init(ctx): HubHaRuntime {
      const cfg = readHubHaConfig(stateDir)
      if (!cfg) throw new Error('hub_ha_not_configured')
      const hooks: Partial<HubHaHooks> = { ...deps.hooks }
      const unbound = (name: keyof HubHaHooks) => new Error(`hub_ha_hook_unbound:${name}`)

      const coordinator = createHubFailoverCoordinator({
        stopPrimaryDuties: () => {
          const fn = hooks.stopPrimaryDuties
          if (!fn) { ctx.log('fenced but stopPrimaryDuties is not bound — nothing stopped'); return }
          return fn()
        },
        restoreLatestSnapshot: async (next) => { const fn = hooks.restoreLatestSnapshot; if (!fn) throw unbound('restoreLatestSnapshot'); await fn(next) },
        promoteAppSurface: async (next) => { const fn = hooks.promoteAppSurface; if (!fn) throw unbound('promoteAppSurface'); await fn(next) },
        promoteWechatSurface: async (epoch) => { const fn = hooks.promoteWechatSurface; if (!fn) throw unbound('promoteWechatSurface'); await fn(epoch) },
        now,
        initialRole: cfg.role,
        initialEpoch: cfg.initialEpoch,
        ...(cfg.appTakeoverMs !== undefined ? { appTakeoverMs: cfg.appTakeoverMs } : {}),
        ...(cfg.wechatTakeoverMs !== undefined ? { wechatTakeoverMs: cfg.wechatTakeoverMs } : {}),
      })

      const logSteps = (why: string, steps: HubFailoverStep[]) => {
        if (steps.length) ctx.log(`${why}: took over ${steps.join(' + ')} (epoch ${coordinator.state().epoch})`)
      }
      // 同一个错每 5 秒报一次会刷屏:只在错因变了时记一行。
      let lastTickError: string | null = null
      const tickMs = hubHaTickMs(cfg)
      ctx.interval('failover-tick', tickMs, async () => {
        try {
          logSteps('failover', await coordinator.evaluateTick())
          lastTickError = null
        } catch (err) {
          const m = errMsg(err)
          if (m !== lastTickError) ctx.log(`failover tick failed: ${m}`)
          lastTickError = m
        }
      })
      ctx.log(`configured as ${cfg.role} at epoch ${cfg.initialEpoch} (tick ${tickMs}ms)`)

      return {
        loginOpts: () => {
          const s = coordinator.state()
          return { epoch: s.epoch, hubRole: s.role === 'primary' ? 'primary' : 'standby' }
        },
        onRelayControl: (msg) => {
          const wasFenced = coordinator.state().role === 'fenced'
          feedRelayControl(coordinator, msg, now, (err) => ctx.log(`stopPrimaryDuties failed: ${errMsg(err)}`))
          if (!wasFenced && coordinator.state().role === 'fenced') ctx.log(`fenced by a higher epoch (now ${coordinator.state().epoch})`)
        },
        confirmWechatTakeover: async () => { logSteps('owner confirmed', await coordinator.confirmWechatTakeover()) },
        rejoinAsStandby: () => { if (coordinator.rejoinAsStandby()) ctx.log(`rejoined as standby at epoch ${coordinator.state().epoch}`) },
        state: () => coordinator.state(),
        bindHooks: (more) => {
          for (const k of ['stopPrimaryDuties', 'restoreLatestSnapshot', 'promoteAppSurface', 'promoteWechatSurface'] as const) {
            const fn = more[k]
            if (typeof fn === 'function') (hooks as Record<string, unknown>)[k] = fn
          }
        },
      }
    },
  }
}
