/**
 * wire-plugins.ts — wechat / delegate stdio MCP specs + the decoupled plugin
 * lane. 从 bootstrap/index.ts 逐字搬出(2026-09-27 bootstrap 拆分,spec
 * 2026-09-27-bootstrap-split-design);块内逻辑与注释不变,只参数化。
 *
 * 产物是后面三块的输入:knowledge(loadedPlugins)、model-options(claude 的
 * wechat/delegate spec + pluginMcpForClaude)、instructions(delegateStdioByProvider
 * + knowledgePluginNames),以及 registerProviders 的各家 spec。
 */
import type { ProviderId } from '../../domain/conversation'
import { disabledProviders, loadAgentConfig } from '../../lib/agent-config'
import { DELEGATE_PEER_IDS } from '../../lib/provider-ids'
import { capabilityProviderIds, delegatePeerFor } from '../../domain/capability-matrix'
import { wechatStdioMcpSpec, delegateStdioMcpSpec, type McpStdioSpec } from './mcp-specs'
import { loadPlugins, pluginMcpSpecs, pluginsStale, type LoadedPlugin } from '../plugins/registry'
import { recoverPlugins } from '../plugins/install'
import { resolveBundledPlugins, type BundledPluginsResolution } from '../plugins/paths'
import { buildPluginsHealth, pluginsHealthWarning, type PluginsHealth } from '../plugins/health'
// JSON import — version field is read at module init. resolveJsonModule is
// on in tsconfig, and `with { type: 'json' }` is the spec'd syntax.
import selfPkg from '../../../package.json' with { type: 'json' }
import type { BootstrapDeps, BootstrapCtx } from './types'

export interface PluginsSlice {
  wechatStdioForClaude: McpStdioSpec | null
  wechatStdioForCodex: McpStdioSpec | null
  wechatStdioForGrok: McpStdioSpec | null
  delegateStdioForGrok: McpStdioSpec | null
  wechatStdioForCursor: McpStdioSpec | null
  wechatStdioForOpenai: McpStdioSpec | null
  wechatStdioForGemini: McpStdioSpec | null
  wechatStdioForAgy: McpStdioSpec | null
  delegateStdioByProvider: Partial<Record<ProviderId, McpStdioSpec>>
  /** 每一家要问别的 AI 时问谁(这台此刻能用的)。没有这一项 ⇒ 没人可问,也没有那个工具。 */
  delegatePeers: Partial<Record<ProviderId, ProviderId>>
  /** 照这个选择(没给 = 自动)重挑一遍,不动正在用的;「谁来做」和空闲重启拿它对一对改没改。 */
  pickDelegatePeers: (chosen?: string) => Partial<Record<ProviderId, ProviderId>>
  /** 这台能临时请来问一句的几家。 */
  delegateChoices: readonly ProviderId[]
  delegateStdioForClaude: McpStdioSpec | null
  delegateStdioForCodex: McpStdioSpec | null
  delegateStdioForCursor: McpStdioSpec | null
  delegateStdioForOpenai: McpStdioSpec | null
  loadedPlugins: ReturnType<typeof loadPlugins>
  /** 装了、开关了、换了版本,和开机时接上的不一样了。 */
  pluginsChanged: () => boolean
  pluginMcp: ReturnType<typeof pluginMcpSpecs>
  knowledgePluginNames: string[]
  pluginMcpForClaude: Record<string, { type: 'stdio' } & McpStdioSpec>
  /** GET /v1/health.plugins — what was actually loaded at boot (src/daemon/plugins/health.ts). */
  pluginsHealth: PluginsHealth
}

export function wirePlugins(
  deps: Pick<BootstrapDeps, 'internalApi' | 'handOnly'>,
  ctx: Pick<BootstrapCtx, 'stateDir' | 'log'>,
  /** Injectable for tests: the live resolver reads env + the real repo's plugins/. */
  resolve: (stateDir: string) => BundledPluginsResolution | null = resolveBundledPlugins,
  /** 这台停用的 provider:不给别家配转交给它的工具(提示词里那一段也跟着没有)。 */
  disabled: ReadonlySet<ProviderId> = disabledProviders(loadAgentConfig(ctx.stateDir)),
  /** 这台能不能临时请到那一家(装着、配齐了)。缺省 ⇒ 都当能。 */
  usable: (peer: ProviderId) => boolean = () => true,
): PluginsSlice {
  // RFC 03 §5 — standalone wechat-mcp stdio server. When deps.internalApi is
  // wired, both providers receive a `wechat` MCP server spec that spawns
  // the wechat-mcp child with token-auth env vars.
  const wechatStdioForClaude: McpStdioSpec | null = deps.internalApi ? wechatStdioMcpSpec(deps.internalApi, 'claude') : null
  const wechatStdioForCodex: McpStdioSpec | null = deps.internalApi ? wechatStdioMcpSpec(deps.internalApi, 'codex') : null

  // RFC 03 P4 — delegate-mcp stdio server. Loaded alongside wechat-mcp so the
  // primary agent can call `delegate_<peer>(prompt)` to consult the OTHER
  // provider once. The peer is fixed at boot by delegatePeerFor: the provider's
  // declared defaultPeer, or another one this machine can actually use when that
  // one is turned off / not installed (主脑停用 claude、用网关聊天时曾经没人可问,2026-12-28)。
  const delegateStdioByProvider: Partial<Record<ProviderId, McpStdioSpec>> = {}
  const pickDelegatePeers = (chosen?: string): Partial<Record<ProviderId, ProviderId>> => {
    const picked: Partial<Record<ProviderId, ProviderId>> = {}
    if (deps.internalApi) for (const p of capabilityProviderIds()) {
      const peer = delegatePeerFor(p, { usable, disabled, ...(chosen ? { chosen } : {}) })
      if (peer) picked[p] = peer
    }
    return picked
  }
  const delegatePeers = pickDelegatePeers(loadAgentConfig(ctx.stateDir).delegatePeer)
  if (deps.internalApi) for (const [p, peer] of Object.entries(delegatePeers)) delegateStdioByProvider[p as ProviderId] = delegateStdioMcpSpec(deps.internalApi, peer!)
  const delegateChoices = DELEGATE_PEER_IDS.filter(id => !disabled.has(id) && usable(id))
  const wechatStdioForGrok = deps.internalApi ? wechatStdioMcpSpec(deps.internalApi, 'grok') : null
  const delegateStdioForGrok = delegateStdioByProvider.grok ?? null
  const delegateStdioForClaude: McpStdioSpec | null = delegateStdioByProvider.claude ?? null
  const delegateStdioForCodex: McpStdioSpec | null = delegateStdioByProvider.codex ?? null
  const delegateStdioForCursor: McpStdioSpec | null = delegateStdioByProvider.cursor ?? null
  const wechatStdioForCursor: McpStdioSpec | null = deps.internalApi ? wechatStdioMcpSpec(deps.internalApi, 'cursor') : null
  const delegateStdioForOpenai: McpStdioSpec | null = delegateStdioByProvider.openai ?? null
  const wechatStdioForOpenai: McpStdioSpec | null = deps.internalApi ? wechatStdioMcpSpec(deps.internalApi, 'openai') : null
  const wechatStdioForGemini: McpStdioSpec | null = deps.internalApi ? wechatStdioMcpSpec(deps.internalApi, 'gemini') : null
  const wechatStdioForAgy: McpStdioSpec | null = deps.internalApi && !deps.handOnly ? wechatStdioMcpSpec(deps.internalApi, 'agy') : null

  // Decoupled plugin lane — third-party MCP tool providers
  // spawned as stdio children exactly like wechat/delegate, but discovered
  // from `{stateDir}/plugins/<name>/` (drop-in, survives upgrades) or the
  // bundled `plugins/` dir. wechat-cc never imports plugin code; the process
  // boundary + MCP wire protocol are the only coupling, so a plugin can be
  // any language. USER plugins default DISABLED (a manifest spawns a process
  // = arbitrary code; enable via dashboard / plugins.json); BUNDLED default
  // ENABLED. Unlike installUserMcp (which pollutes the human's global
  // ~/.claude.json), this injects only into the daemon-spawned providers.
  // Where the bundled plugins come from is logged on EVERY boot (2026-09-30):
  // from 09-11 the packaged daemon found none and said nothing for three weeks.
  const bundled = resolve(ctx.stateDir)
  ctx.log('BOOT', bundled
    ? `plugin: bundled plugins dir ${bundled.dir} (via ${bundled.via})`
    : 'plugin: no bundled plugins dir found (env / `wechat-cc plugin source` pointer / app resources / repo all empty)')
  const broken = new Set(recoverPlugins(ctx.stateDir, m => ctx.log('BOOT', m)))
  // 没换回来的那几个:这次开机当作关着(连记都记不下来时也一样)
  const sound = (l: LoadedPlugin[]) => l.map(p => broken.has(p.name) ? { ...p, enabled: false } : p)
  const loadedPlugins = sound(loadPlugins({
    stateDir: ctx.stateDir,
    bundledDir: bundled?.dir ?? null,
    hostVersion: selfPkg.version,
    log: (m) => ctx.log('BOOT', `plugin: ${m}`),
  }))
  const pluginsChanged = () => { try { return pluginsStale(loadedPlugins, sound(loadPlugins({ stateDir: ctx.stateDir, bundledDir: resolve(ctx.stateDir)?.dir ?? null, hostVersion: selfPkg.version }))) } catch { return false } }
  const pluginsHealth = buildPluginsHealth({ stateDir: ctx.stateDir, resolution: bundled, loaded: loadedPlugins })
  const pluginsWarning = pluginsHealthWarning(pluginsHealth)
  if (pluginsWarning) ctx.log('BOOT', `plugin: ${pluginsWarning}`)
  const pluginMcp = pluginMcpSpecs(loadedPlugins)
  // Names of ACTUALLY-registered plugins (enabled AND ready — same gate
  // pluginMcpSpecs applies above), daemon-global (computed once at boot, NOT
  // per-chat), threaded into buildSystemPrompt's `knowledgePlugins` arg
  // (knowledge-orchestration design Task 2). Deliberately == Object.keys(
  // pluginMcp) rather than a looser `enabled`-only filter: a bundled
  // knowledge plugin (e.g. wxsearch) defaults ENABLED but is commonly NOT
  // READY (its healthcheck requires wxvault's decrypted output, which a
  // fresh install/dev box won't have yet) — mentioning it in the prompt
  // before its tools actually exist would send the agent at tools that
  // don't exist. Unknown plugin names are harmless — buildSystemPrompt
  // silently ignores anything outside KNOWN_KNOWLEDGE_PLUGINS.
  const knowledgePluginNames = Object.keys(pluginMcp)
  // Claude's SDK wants each server tagged `type: 'stdio'`; codex/cursor take
  // the bare {command,args,env} shape (structurally identical to McpStdioSpec).
  const pluginMcpForClaude = Object.fromEntries(
    Object.entries(pluginMcp).map(([k, s]) => [k, { type: 'stdio' as const, ...s }]),
  )

  return {
    wechatStdioForGrok, delegateStdioForGrok, wechatStdioForClaude, wechatStdioForCodex, wechatStdioForCursor, wechatStdioForOpenai, wechatStdioForGemini, wechatStdioForAgy,
    delegateStdioByProvider, delegatePeers, pickDelegatePeers, delegateChoices, delegateStdioForClaude, delegateStdioForCodex, delegateStdioForCursor, delegateStdioForOpenai,
    loadedPlugins, pluginsChanged, pluginMcp, knowledgePluginNames, pluginMcpForClaude, pluginsHealth,
  }
}
