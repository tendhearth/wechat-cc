/**
 * Plugin registry — discovers plugins, decides which are enabled, and produces
 * the `Record<name, McpStdioSpec>` that bootstrap merges into every provider's
 * mcpServers (alongside the core `wechat` + `delegate` children).
 *
 * Trust model (see paths.ts): BUNDLED plugins default ENABLED, USER plugins
 * default DISABLED — discovery is not consent, because a manifest tells the
 * daemon to spawn a process. `plugins.json` records explicit operator choices.
 */
import { existsSync, readdirSync, statSync, mkdirSync } from 'node:fs'
import { delimiter, dirname, join, sep } from 'node:path'
import type { McpStdioSpec } from '../bootstrap/mcp-specs'
import { MANIFEST_FILE, pluginsConfigPath, pluginDataDir } from './paths'
import { parseManifest, type PluginManifest } from './manifest'
import { readJsonFile } from '../../lib/read-json-file'
import { writeFileAtomic } from '../../lib/json-file'

export type PluginSource = 'bundled' | 'user'

export interface LoadedPlugin {
  name: string
  source: PluginSource
  dir: string
  manifest: PluginManifest
  enabled: boolean
  /** Healthcheck passed (or no healthcheck declared). Only ready plugins run. */
  ready: boolean
  /** Human explanation when ready === false (missing setup paths). */
  notReadyReason?: string
  /** Resolved stdio spec (templates expanded); only run when enabled && ready. */
  spec: McpStdioSpec
}

export interface LoadPluginsDeps {
  /** Per-user state home (`~/.claude/channels/wechat` by default). */
  stateDir: string
  /** First-party plugins dir; null in compiled bundles (nothing on disk). */
  bundledDir?: string | null
  /** Running wechat-cc version (selfPkg.version) for `minWechatCcVersion` gating. */
  hostVersion?: string
  /** Diagnostic sink; receives one line per skipped/loaded plugin. */
  log?: (msg: string) => void
}

/**
 * Compare two dotted numeric versions ("1.2.3"). Returns -1/0/1, or null if
 * either side isn't parseable (caller then skips the comparison). Pre-release
 * suffixes are ignored — fine for the coarse min-version gate.
 */
export function cmpVersion(a: string, b: string): -1 | 0 | 1 | null {
  const parse = (v: string) => (v.split('-')[0] ?? '').split('.').map(Number)
  const pa = parse(a), pb = parse(b)
  if (pa.length === 0 || pa.some(Number.isNaN) || pb.some(Number.isNaN)) return null
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] ?? 0, y = pb[i] ?? 0
    if (x < y) return -1
    if (x > y) return 1
  }
  return 0
}

interface EnabledConfig {
  enabled: Record<string, boolean>
}

/** Explicit operator enable/disable choices from `plugins.json` (empty when absent/malformed). */
export function readEnabledMap(stateDir: string): Record<string, boolean> {
  const p = pluginsConfigPath(stateDir)
  if (!existsSync(p)) return {}
  try {
    const parsed = readJsonFile(p) as unknown
    if (parsed && typeof parsed === 'object' && 'enabled' in parsed) {
      const e = (parsed as EnabledConfig).enabled
      if (e && typeof e === 'object') {
        const out: Record<string, boolean> = {}
        for (const [k, v] of Object.entries(e)) if (typeof v === 'boolean') out[k] = v
        return out
      }
    }
  } catch { /* malformed config → treat as no explicit choices */ }
  return {}
}

// Template substitution for manifest command/args/env/healthcheck paths.
//   ${pluginDir} → the plugin's (possibly read-only) install dir
//   ${dataDir}   → its per-user WRITABLE data dir (see pluginDataDir)
const makeSub = (pluginDir: string, dataDir: string) => (s: string): string =>
  s.split('${pluginDir}').join(pluginDir).split('${dataDir}').join(dataDir)

/**
 * Resolve a command to an absolute path against the DAEMON's PATH at load time.
 * MCP children are not guaranteed the daemon's PATH — the core wechat/delegate
 * specs sidestep this by always spawning an absolute `process.execPath`, so a
 * bare `python3` could ENOENT under launchd's minimal env. Resolving here makes
 * the spawned command absolute regardless of the child's env; null means "not
 * found" so the plugin is marked not-ready with an actionable reason instead of
 * failing silently at spawn. A command containing a slash (absolute, or a
 * `${pluginDir}/venv/bin/python` bundled interpreter) is used verbatim if it
 * exists on disk.
 */
function resolveCommand(command: string): string | null {
  if (command.includes('/') || command.includes(sep)) return existsSync(command) ? command : null
  for (const d of (process.env.PATH ?? '').split(delimiter)) {
    if (!d) continue
    const p = join(d, command)
    try { if (statSync(p).isFile()) return p } catch { /* not on this PATH entry */ }
    // NOTE: Windows PATHEXT (.exe/.cmd suffix search) not handled — a bare
    // Windows command should ship an explicit extension or absolute path.
  }
  return null
}

/**
 * Persist an explicit enable/disable choice into `plugins.json` (the dashboard
 * toggle + `wechat-cc plugin enable/disable` both land here). Atomic write.
 */
export function setPluginEnabled(stateDir: string, name: string, enabled: boolean): void {
  const p = pluginsConfigPath(stateDir)
  const map = readEnabledMap(stateDir)
  map[name] = enabled
  mkdirSync(dirname(p), { recursive: true })
  writeFileAtomic(p, JSON.stringify({ enabled: map }, null, 2) + '\n', { mode: 0o600 })
}

/** Expand `${pluginDir}`/`${dataDir}` in command/argv/env into a concrete stdio spec. */
function resolveSpec(manifest: PluginManifest, pluginDir: string, dataDir: string): McpStdioSpec {
  const sub = makeSub(pluginDir, dataDir)
  return {
    command: sub(manifest.spawn.command),
    args: (manifest.spawn.args ?? []).map(sub),
    env: Object.fromEntries(
      Object.entries(manifest.spawn.env ?? {}).map(([k, v]) => [k, sub(v)]),
    ),
  }
}

/**
 * Readiness = command resolves to an absolute path AND every `requiresPaths`
 * entry exists. `spec.command` is rewritten to the resolved absolute path.
 * Both failures return an actionable reason (with the `requires.setup` hint).
 */
function checkReady(manifest: PluginManifest, spec: McpStdioSpec, pluginDir: string, dataDir: string, hostVersion?: string): { ready: true } | { ready: false; reason: string } {
  const hint = manifest.requires?.setup ? ` — ${manifest.requires.setup}` : ''
  // Host-version gate (like VS Code engines.vscode / Obsidian minAppVersion).
  const min = manifest.minWechatCcVersion
  if (min && hostVersion) {
    const c = cmpVersion(hostVersion, min)
    if (c !== null && c < 0) {
      return { ready: false, reason: `requires wechat-cc >= ${min} (current ${hostVersion}) — upgrade wechat-cc` }
    }
  }
  const abs = resolveCommand(spec.command)
  if (!abs) return { ready: false, reason: `command "${spec.command}" not found on PATH${hint}` }
  spec.command = abs
  const sub = makeSub(pluginDir, dataDir)
  const missing = (manifest.healthcheck?.requiresPaths ?? []).map(sub).filter(p => !existsSync(p))
  if (missing.length > 0) return { ready: false, reason: `missing ${missing.join(', ')}${hint}` }
  return { ready: true }
}

/** One discovery root → parsed manifests (invalid ones logged + skipped). */
function scanDir(dir: string, source: PluginSource, log?: (m: string) => void): Array<{ name: string; dir: string; manifest: PluginManifest }> {
  if (!dir || !existsSync(dir)) return []
  const out: Array<{ name: string; dir: string; manifest: PluginManifest }> = []
  let entries: string[]
  try { entries = readdirSync(dir) } catch { return [] }
  for (const entry of entries) {
    const pluginDir = join(dir, entry)
    let isDir: boolean
    try { isDir = statSync(pluginDir).isDirectory() } catch { continue }
    if (!isDir) continue
    const manifestPath = join(pluginDir, MANIFEST_FILE)
    if (!existsSync(manifestPath)) continue
    let raw: unknown
    try { raw = readJsonFile(manifestPath) } catch (e) {
      log?.(`skip ${source}/${entry}: unreadable ${MANIFEST_FILE} (${e instanceof Error ? e.message : String(e)})`)
      continue
    }
    const res = parseManifest(raw)
    if (!res.ok) { log?.(`skip ${source}/${entry}: ${res.reason}`); continue }
    out.push({ name: res.manifest.name, dir: pluginDir, manifest: res.manifest })
  }
  return out
}

/**
 * Discover + resolve plugins from both roots. USER entries override BUNDLED of
 * the same name (local install wins). Enable-state: explicit config value if
 * present, else default-by-source (bundled on, user off).
 */
export function loadPlugins(deps: LoadPluginsDeps): LoadedPlugin[] {
  const log = deps.log
  const enabledMap = readEnabledMap(deps.stateDir)

  // bundled first, then user — user overwrites same-name key in the map.
  const bundled = scanDir(deps.bundledDir ?? '', 'bundled', log)
  const user = scanDir(join(deps.stateDir, 'plugins'), 'user', log)
  const byName = new Map<string, { name: string; dir: string; manifest: PluginManifest; source: PluginSource }>()
  for (const b of bundled) {
    if (byName.has(b.name)) log?.(`duplicate bundled plugin name "${b.name}" — "${b.dir}" shadows earlier one`)
    byName.set(b.name, { ...b, source: 'bundled' })
  }
  for (const u of user) {
    const prev = byName.get(u.name)
    if (prev) log?.(prev.source === 'user'
      ? `duplicate user plugin name "${u.name}" — "${u.dir}" shadows "${prev.dir}"`
      : `user plugin "${u.name}" overrides bundled one`)
    byName.set(u.name, { ...u, source: 'user' })
  }

  const loaded: LoadedPlugin[] = []
  for (const p of byName.values()) {
    const def = p.source === 'bundled'          // default enable-state by trust
    const enabled = Object.hasOwn(enabledMap, p.name) ? enabledMap[p.name]! : def
    const dataDir = pluginDataDir(deps.stateDir, p.name)
    // An enabled plugin's ${dataDir} is its own writable area — ensure it exists
    // BEFORE the healthcheck. Manifests reference it (e.g. `${dataDir}/../wxvault/...`
    // to probe a sibling's output), and a `..` traversal through a not-yet-created
    // dir fails existsSync, which would wrongly mark a fresh install NOT READY until
    // some other step happened to create the dir. Only for enabled plugins (disabled
    // ones are withheld regardless, and we don't want to litter dirs during discovery).
    // 0700:wxvault 这类插件在这里放主人解密后的微信记录,不该让同机别的用户读到(状态目录本身未必是 0700)。
    if (enabled) { try { mkdirSync(dataDir, { recursive: true, mode: 0o700 }) } catch { /* checkReady will report */ } }
    const spec = resolveSpec(p.manifest, p.dir, dataDir)
    const health = checkReady(p.manifest, spec, p.dir, dataDir, deps.hostVersion)   // may rewrite spec.command → absolute
    loaded.push({
      name: p.name,
      source: p.source,
      dir: p.dir,
      manifest: p.manifest,
      enabled,
      ready: health.ready,
      ...(health.ready ? {} : { notReadyReason: health.reason }),
      spec,
    })
    if (!enabled) log?.(`${p.source} plugin "${p.name}" disabled (enable in dashboard / plugins.json)`)
    else if (!health.ready) log?.(`plugin "${p.name}" enabled but NOT READY — withheld from agent: ${health.reason}`)
    else log?.(`${p.source} plugin "${p.name}" enabled + ready`)
  }
  return loaded
}

/** 功能已经并进 daemon、只留着当库用的老插件:照旧加载(别的插件引它们的代码),但不再当插件给人看。 */
export const RETIRED_PLUGINS: ReadonlySet<string> = new Set(['wxperson', 'wxfacts', 'wxgraph'])

/** 插件只在开机时接上。开着哪些、各是哪一版和开机时不同,或者那时没准备好的现在好了 ⇒ 要重启一次。原来好好的又坏了不算:重启也没用。 */
export function pluginsStale(booted: LoadedPlugin[], now: LoadedPlugin[]): boolean {
  const on = (l: LoadedPlugin[]) => l.filter(p => p.enabled && !RETIRED_PLUGINS.has(p.name))
  const key = (p: LoadedPlugin) => `${p.name}@${p.manifest.version ?? ''}:${p.source}`, was = new Map(on(booted).map(p => [key(p), p.ready])), is = on(now)
  return is.length !== was.size || is.some(p => !was.has(key(p)) || p.ready && !was.get(key(p)))
}

/** MCP specs for plugins that are enabled AND ready — safe to hand the agent. */
export function pluginMcpSpecs(loaded: LoadedPlugin[]): Record<string, McpStdioSpec> {
  const out: Record<string, McpStdioSpec> = {}
  for (const p of loaded) if (p.enabled && p.ready && p.manifest.kind === 'mcp') out[p.name] = p.spec
  return out
}
