/**
 * 「CC 的连接」与「CC 现在怎么样」的能力四态(重构第二批步 6c,从 pipeline-deps.ts 搬出来):插件快照、解密库时间、
 * 知识库、工作台,加上现有信号拼成的能力表。缓存 10s、最多 3 次 detail()(裁定 8);任何一路读不到就当没有。
 */
import { healthWatchFindings } from '../health-watch/state'
import { execFileSync } from 'node:child_process'
import { hostname } from 'node:os'
import type { Bootstrap } from '../bootstrap'
import type { ProbeStatus } from '../../app/first-use-probe'
import type { WechatLinkStatus } from '../../ports/wechat'
import { buildConnections, cacheConnections } from '../connections'
import { buildCapabilities } from '../capabilities'
import { hasFullDiskAccess } from '../../lib/fs-access'
import { ownerMemoryRoot, readNightlyState } from '../../features/memory'
import { relayV2Configured } from '../../features/phone'
import { maxDecryptedMtime } from '../../features/companion'
import { APP_VERSION } from '../../lib/app-version'
import { isConfiguredHand, loadAgentConfig } from '../../lib/agent-config'
import { loadCompanionConfig } from '../../lib/companion-config'
import { configuredYiHandRecords } from '../bootstrap/wire-yi'
import { ownerModeProvider, resolveOwnerSessionKey } from './owner-session-key'

export interface WireConnectionsDeps {
  stateDir: string
  handOnly: boolean
  /** 某台配对过的中继手当前是不是「这是我用的电脑」。缺省 ⇒ 不附 `own` 字段。 */
  isOwnComputer?: (handId: string) => boolean
  /** 手侧读到的家里桌面主入口状态（仅 hand daemon 使用）。 */
  homeEntry?: () => import('@wechat-cc/protocol').ConnectionsT['homeEntry']
  /** 「完全磁盘访问」读到的结果;缺省去问系统(只在 macOS)。测试从这里给定值,不碰真实系统状态。 */
  fullDiskAccess?: () => boolean | null
  boot: Bootstrap
  ilink: Pick<WechatLinkStatus, 'outboundHealth' | 'sessionState' | 'proactiveClosedSince'>
  ownerChatId(): string | null
  /** 配对过的手机数(设置面板在后面才建,被问时才读;抛 ⇒ 当 0)。 */
  phoneDevices(): number
  workbench?: import('../../features/workbench').WorkbenchService
  guardRuntime?: import('../guard/runtime').GuardRuntime
  terminalHooks?: Pick<import('../../features/terminal').TerminalHooksService, 'capabilityInput'>
  subsystems?: () => Array<{ name: string; state: 'ok' | 'degraded' | 'off'; error?: string }>
  /** 真回合里被拒着的执行者(provider-refusals.ts)。 */
  providerRefusals?: () => Record<string, import('../provider-refusals').ProviderRefusal>
}

function localComputerName() {
  if (process.platform === 'darwin') {
    try {
      const name = execFileSync('/usr/sbin/scutil', ['--get', 'ComputerName'], { encoding: 'utf8', timeout: 500, stdio: ['ignore', 'pipe', 'ignore'] }).trim()
      if (name) return name
    } catch { /* use the hostname when no computer name is available */ }
  }
  return hostname().replace(/\.local$/i, '')
}

export function wireConnections(d: WireConnectionsDeps) {
  const { stateDir, boot, ilink, ownerChatId } = d
// 「CC 的连接」(spec 2026-10-01):插件快照 / 解密库时间 / 知识库 / 工作台。裁定 8:缓存 10 s、最多 3 次 detail()。
// wechatSyncedAt = wxvault 解密库的最近落盘时间(同步时间),不是最新微信消息时间。
const startedAt = Date.now() - Math.round(process.uptime() * 1000)
let computerName: string | undefined
const read = cacheConnections(() => buildConnections({
  plugins: () => boot.pluginsHealth ?? null,
  wechatSyncedAt: () => { const m = maxDecryptedMtime(stateDir); return m > 0 ? m : null },
  knowledge: () => ({ enabled: (loadAgentConfig(stateDir) as { knowledge_enabled?: boolean }).knowledge_enabled === true, built: !!boot.knowledge, latestAt: boot.knowledge?.store.latestMessageAtMs() ?? null, syncedAt: boot.knowledge?.store.lastSyncAtMs() ?? null }),
  computer: () => ({ label: computerName ??= localComputerName(), since: startedAt, version: APP_VERSION }),
  detailLimit: 3,
  // PAI 多机(2026-12):配对过的中继手跟在本机后面。只给 id / 名字 / 在不在线 / 是否我的电脑 —— 令牌不出这里。
  extraComputers: () => configuredYiHandRecords(loadAgentConfig(stateDir)).map(h => ({
    id: `hand:${h.id}`, label: h.name, online: boot.yiHub?.isConnected(h.id) ?? false, since: null, version: null,
    ...(d.isOwnComputer ? { own: d.isOwnComputer(h.id) } : {}),
  })),
  ...(d.workbench ? { workbench: d.workbench.connectionsRead } : {}),
  // 「CC 现在怎么样」(2026-10-06):现有信号拼成四态能力表(capabilities.ts);任何一路读不到就当没有,不让整张卡挂掉。
  capabilities: () => {
    const cfg = loadAgentConfig(stateDir)
    const provider = cfg.provider ?? 'claude'
    const probe = (boot.providerProbes?.() ?? []).find(p => p.id === provider)
    const agent = boot.registry.get(provider)?.provider
    const firstUse: ProbeStatus | undefined = agent && 'probeStatus' in agent && typeof agent.probeStatus === 'function'
      ? agent.probeStatus() : undefined
    const outbound = d.handOnly ? null : ilink.outboundHealth()
    const guard = d.guardRuntime?.health()
    const fda = d.fullDiskAccess ? d.fullDiskAccess() : process.platform === 'darwin' ? hasFullDiskAccess() : null
    // 手也挂着定时器，但没有主人对话时 runMemoryNightly 会直接跳过。
    const companion = loadCompanionConfig(stateDir)
    const nightly = companion.memory_nightly_enabled && (!d.handOnly || ownerMemoryRoot(stateDir, companion.default_chat_id ?? ''))
      ? readNightlyState(stateDir) : null
    return buildCapabilities({
      wechat: outbound && { outbound: outbound.state, expired: ilink.sessionState.listExpired().length, lastError: outbound.lastError ?? null, ownerWindowClosedSince: (() => { const o = ownerChatId(); return o ? ilink.proactiveClosedSince(o) : null })() },
      brain: { provider, name: boot.registry.namesOf(provider).name, registered: boot.registry.has(provider), retrying: probe?.state === 'retrying', lastError: probe?.last_error ?? null, refused: d.providerRefusals?.()[provider] ?? null, ...(firstUse ? { firstUse } : {}) },
      guard: guard?.enabled ? { safe: guard.safe, paused: !!guard.paused, detail: guard.detail ?? null } : null,
      fullDiskAccess: fda === null ? null : { granted: fda, settingsUrl: 'x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles' },
      knowledge: cfg.knowledge_enabled === true ? { built: !!boot.knowledge, embed: boot.knowledge?.embedStatus?.() ?? (boot.knowledge?.embedder ? 'python' : 'none') } : null,
      memory: nightly && { failures: nightly.failures, firstRunDone: nightly.firstRunDone },
      watch: healthWatchFindings(stateDir),
      background: (() => { const h = boot.registry.cheapEvalHealth?.(); return h ? { failures: h.consecutiveFailures, lastError: h.lastError } : null })(),
      phone: d.handOnly ? null : (() => {
        let devices = 0
        try { devices = d.phoneDevices() } catch { /* 读不到就当没配对 */ }
        const relay = relayV2Configured(stateDir)
        // 老中继那一套还在配置里(远程开着,或指着自建的老中继),却没有 relay_v2_url:随 v1 退休,远程这次没开。
        const legacyRelay = !relay && (cfg.remote_tunnel === true || (typeof cfg.remote_relay_url === 'string' && cfg.remote_relay_url.trim() !== ''))
        return { relay, devices, legacyRelay }
      })(),
      terminal: (() => { try { return d.terminalHooks?.capabilityInput() ?? null } catch { return null } })(),
      subsystems: d.subsystems?.() ?? [],
    })
  },
}))
return () => {
  const snapshot = read()
  const chatId = loadCompanionConfig(stateDir).default_chat_id ?? ownerChatId()
  const key = chatId ? resolveOwnerSessionKey(chatId, {
    resolveProject: boot.resolve, getMode: id => boot.coordinator.getMode(id), defaultProviderId: boot.defaultProviderId,
  }) : null
  const mode = chatId ? boot.coordinator.getMode(chatId) : null
  const cfg = loadAgentConfig(stateDir)
  const provider = mode ? ownerModeProvider(mode, boot.defaultProviderId) : cfg.provider
  const pin = mode?.kind === 'solo' ? mode.model : undefined
  const model = key && chatId
    ? boot.sessionManager.reportedModel({ ...key, chatId }) ?? boot.sessionManager.effectiveTarget({ ...key, chatId }, pin).model ?? null
    : null
  // 只有手带这个字段。A2A 配对只说明可以回叫，不能证明现在连着。实时信号不进上面的快照缓存。
  const brain = cfg.yi_brain
  const active = boot.agentConfig?.yi_brain
  const sameTarget = brain && active && brain.handId === active.handId && brain.authToken === active.authToken &&
    brain.url === active.url && brain.relay?.hubDaemonId === active.relay?.hubDaemonId && brain.relay?.relayUrl === active.relay?.relayUrl
  const homeConnection = sameTarget && boot.homeConnection ? boot.homeConnection() : 'unknown'
  const entry = d.homeEntry?.()
  return {
    ...snapshot, brain: { provider, name: boot.registry.namesOf(provider).name, model },
    ...(isConfiguredHand(cfg) ? { homeConnection, ...(entry ? { homeEntry: entry } : {}) } : {}),
  }
}
}
