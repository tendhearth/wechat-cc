// 从 cli.ts 逐字搬出(2026-09-27 cli 拆分,spec 2026-09-27-cli-split-design);行为、参数、文案不变。
import { writeFileAtomic } from '../../lib/json-file'
import { defineCommand } from 'citty'
import selfPkg from '../../../package.json' with { type: 'json' }
import { STATE_DIR } from '../../lib/config'
// Plugin management (MCP tool providers). Discovery is not
// consent — user-dir plugins stay disabled until `plugin enable`.
const pluginListCmd = defineCommand({
  meta: { name: 'list', description: 'List discovered plugins and their enable/ready state' },
  args: { json: { type: 'boolean', description: 'JSON output' } },
  async run({ args }) {
    const { loadPlugins, bundledPluginsDir } = await import('../../daemon/plugins')
    const loaded = loadPlugins({ stateDir: STATE_DIR, bundledDir: bundledPluginsDir(STATE_DIR), hostVersion: selfPkg.version })
    if (args.json) {
      console.log(JSON.stringify(loaded.map(p => ({
        name: p.name, source: p.source, version: p.manifest.version ?? null,
        enabled: p.enabled, ready: p.ready,
        notReadyReason: p.notReadyReason ?? null, displayName: p.manifest.displayName ?? null,
      })), null, 2))
      return
    }
    if (loaded.length === 0) {
      console.log('no plugins found — drop one into ~/.claude/channels/wechat/plugins/<name>/ (see docs/plugins.md)')
      return
    }
    for (const p of loaded) {
      const state = !p.enabled ? 'disabled' : p.ready ? 'enabled + ready' : `enabled but NOT READY (${p.notReadyReason})`
      const ver = p.manifest.version ? ` v${p.manifest.version}` : ''
      console.log(`${p.enabled && p.ready ? '●' : '○'} ${p.name}${ver}  [${p.source}]  ${state}`)
    }
  },
})

const pluginEnableCmd = defineCommand({
  meta: { name: 'enable', description: 'Enable a plugin (agent gets its tools after a daemon restart)' },
  args: { name: { type: 'positional', required: true, description: 'Plugin name', valueHint: 'name' } },
  async run({ args }) {
    if (await switchLive(args.name, true)) return
    const { setPluginEnabled, loadPlugins, bundledPluginsDir, needsSetup } = await import('../../daemon/plugins')
    const p = loadPlugins({ stateDir: STATE_DIR, bundledDir: bundledPluginsDir(STATE_DIR), hostVersion: selfPkg.version }).find(x => x.name === args.name)
    if (p?.source === 'user' && needsSetup(p)) { console.error(`"${args.name}" isn't set up yet — run \`wechat-cc plugin setup ${args.name}\` first`); process.exit(1) }
    setPluginEnabled(STATE_DIR, args.name, true)
    console.log(`enabled "${args.name}" — a running CC picks it up by itself once it is idle`)
  },
})

const pluginDisableCmd = defineCommand({
  meta: { name: 'disable', description: 'Disable a plugin' },
  args: { name: { type: 'positional', required: true, description: 'Plugin name', valueHint: 'name' } },
  async run({ args }) {
    if (await switchLive(args.name, false)) return
    const { setPluginEnabled } = await import('../../daemon/plugins')
    setPluginEnabled(STATE_DIR, args.name, false)
    console.log(`disabled "${args.name}" — a running CC drops it by itself once it is idle`)
  },
})

type Market = import('@wechat-cc/protocol').PluginMarketT
/** 装和更新都在跑着的 CC 里做(一次一件、装坏了换回旧的都在那边):这里只发请求、看着它做完。 */
async function market(path = '', body?: object): Promise<Market> {
  const m = await ask(path, body)
  if (!m) { console.error('CC is not running — start it first'); process.exit(1) }
  return m
}
/** null = CC 没在跑。 */
async function ask(path: string, body?: object): Promise<Market | null> {
  const { readApiInfo } = await import('../../lib/api-info')
  const api = readApiInfo(STATE_DIR)
  if (!api) return null
  const res = await fetch(`${api.baseUrl}/v1/plugins/market${path}`, { headers: { authorization: `Bearer ${api.operatorToken}`, 'content-type': 'application/json' }, ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}) })
    .catch(() => null)
  if (!res) return null
  const r = await res.json() as Market & { error?: string }
  if (!res.ok) { console.error(`failed: ${r.error ?? res.status}`); process.exit(1) }
  return r
}
/** CC 跑着就让它来开关:它可能正在装 / 更新这一个,两边各写各的会互相盖掉。回 false ⇒ CC 没在跑,或是它不列的(后台用的),照旧直接写。 */
async function switchLive(name: string, on: boolean): Promise<boolean> {
  const m = await ask('')
  if (!m?.installed.some(p => p.name === name)) return false
  await market('/switch', { name, on })
  for (;;) {
    const now = await market()
    if (now.job?.name === name && now.job.state === 'setting_up') { await new Promise(r => setTimeout(r, 1000)); continue }
    if (now.installed.find(p => p.name === name)?.on === on) { console.log(`${on ? 'enabled' : 'disabled'} "${name}" — takes effect once CC is idle`); return true }
    console.error(`✗ ${name}: ${now.job?.name === name ? now.job.error ?? 'failed' : 'failed'}`); process.exit(1)
  }
}
async function addAndWait(p: { name: string; version: string; commit: string }): Promise<boolean> {
  await market('/add', { name: p.name, version: p.version, commit: p.commit })
  for (;;) {
    const m = await market(), running = m.job?.name === p.name && (m.job.state === 'downloading' || m.job.state === 'setting_up')
    if (running) { await new Promise(r => setTimeout(r, 1000)); continue }
    const now = m.installed.find(x => x.name === p.name), ok = now?.version === p.version
    if (ok) console.log(`✓ ${p.name} ${p.version} (${now.on ? 'on' : `off — turn it on: wechat-cc plugin enable ${p.name}`})`)
    if (m.job?.name === p.name && m.job.state === 'failed') console.error(`✗ ${p.name}: ${m.job.error}${ok || !now ? '' : ` (still on ${now.version})`}`)
    else if (!ok) console.error(`✗ ${p.name}: not installed`)
    return ok && m.job?.state !== 'failed'
  }
}

const pluginSearchCmd = defineCommand({
  meta: { name: 'search', description: 'Browse the plugin registry (the market)' },
  args: {
    query: { type: 'positional', required: false, description: 'Filter by name/description', valueHint: 'query' },
    json: { type: 'boolean', description: 'JSON output' },
  },
  async run({ args }) {
    const { fetchCatalog, updateAvailable, loadPlugins, bundledPluginsDir } = await import('../../daemon/plugins')
    const installed = new Map(loadPlugins({ stateDir: STATE_DIR, bundledDir: bundledPluginsDir(STATE_DIR) }).map(p => [p.name, p.manifest.version]))
    let catalog
    try { catalog = await fetchCatalog() } catch (err) {
      console.error(`registry unavailable: ${err instanceof Error ? err.message : String(err)}`)
      console.error('set WECHAT_CC_PLUGIN_REGISTRY to your registry URL (or a local path). See docs/registry.example.json')
      process.exit(1)
    }
    const q = (args.query ?? '').toLowerCase()
    const rows = catalog.plugins.filter(p =>
      !q || p.name.toLowerCase().includes(q) || (p.description ?? '').toLowerCase().includes(q))
    if (args.json) { console.log(JSON.stringify(rows, null, 2)); return }
    if (rows.length === 0) { console.log('no matching plugins'); return }
    for (const p of rows) {
      const has = installed.has(p.name)
      const tag = !has ? '' : updateAvailable(installed.get(p.name), p) ? `  ⬆ update ${installed.get(p.name)}→${p.version}` : '  ✓ installed'
      console.log(`  ${p.name} v${p.version}${tag}\n    ${p.description ?? p.displayName ?? ''}`)
    }
  },
})

const pluginInstallCmd = defineCommand({
  meta: { name: 'install', description: "Install a plugin from the registry (our own are set up and turned on; anyone else's stay off until you enable them)" },
  args: { name: { type: 'positional', required: true, description: 'Plugin name in the registry', valueHint: 'name' } },
  async run({ args }) {
    const m = await market(), p = m.available.find(x => x.name === args.name)
    if (!p && m.stale) { console.error('the registry is unreachable right now — try again later'); process.exit(1) }
    if (!p) { console.error(`"${args.name}" is not in the registry, or is already installed — try \`plugin search\``); process.exit(1) }
    console.log(`installing ${p.name} v${p.version} from ${p.from} …`)
    if (!await addAndWait(p)) process.exit(1)
  },
})

const pluginUpgradeCmd = defineCommand({
  meta: { name: 'upgrade', description: 'Upgrade an installed plugin to the registry version (preserves plugin data)' },
  args: {
    name: { type: 'positional', required: false, description: 'Plugin name (omit with --all)', valueHint: 'name' },
    all: { type: 'boolean', description: 'Upgrade every installed plugin that has an update' },
  },
  async run({ args }) {
    if (!args.all && !args.name) { console.error('pass a plugin name or --all'); process.exit(1) }
    const todo = (await market()).installed.filter(p => p.update && (args.all || p.name === args.name))
    if (todo.length === 0) { console.log('everything is up to date'); return }
    let failed = false
    for (const p of todo) if (!await addAndWait({ name: p.name, ...p.update! })) failed = true
    if (failed) process.exit(1)
  },
})

const pluginSetupCmd = defineCommand({
  meta: { name: 'setup', description: "Run a plugin's one-time setup, streaming progress (desktop 「连接微信」 calls this)" },
  args: { name: { type: 'positional', required: true, description: 'Plugin name', valueHint: 'name' } },
  async run({ args }) {
    const { loadPlugins, bundledPluginsDir, pluginDataDir, markPrepared } = await import('../../daemon/plugins')
    const { spawn } = await import('node:child_process')
    const { writeFileSync, mkdirSync } = await import('node:fs')
    const { join } = await import('node:path')
    const p = loadPlugins({ stateDir: STATE_DIR, bundledDir: bundledPluginsDir(STATE_DIR) }).find(x => x.name === args.name)
    if (!p) { console.error(`plugin "${args.name}" not found`); process.exit(1) }
    if (!p.manifest.setup) { console.error(`plugin "${args.name}" declares no runnable setup`); process.exit(1) }
    // ${dataDir} = the plugin's writable data dir; create it so setup can write
    // there (a bundled plugin's own dir is read-only/wiped-on-upgrade).
    const dataDir = pluginDataDir(STATE_DIR, p.name)
    mkdirSync(dataDir, { recursive: true })
    const sub = (s: string) => s.split('${pluginDir}').join(p.dir).split('${dataDir}').join(dataDir)
    const setup = p.manifest.setup
    const env = { ...process.env, ...Object.fromEntries(Object.entries(setup.env ?? {}).map(([k, v]) => [k, sub(v)])) }
    // Progress file the desktop wizard polls (same pattern as install-progress.json).
    const progressFile = join(STATE_DIR, 'plugin-setup-progress.json')
    const writeProgress = (o: Record<string, unknown>) => {
      try { writeFileAtomic(progressFile, JSON.stringify({ plugin: args.name, ...o })) } catch { /* best effort */ }
    }
    writeProgress({ running: true, stage: 0, total: 0, label: 'starting' })
    const child = spawn(sub(setup.command), (setup.args ?? []).map(sub), { env, stdio: ['ignore', 'pipe', 'pipe'] })
    let buf = ''
    child.stdout.on('data', (chunk: Buffer) => {
      buf += chunk.toString()
      let i: number
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1)
        process.stdout.write(line + '\n')                                  // live echo (CLI)
        const m = line.replace(/\x1b\[[0-9;]*m/g, '').match(/\[(\d+)\/(\d+)\]\s*(.+)/) // parse "[N/M] label"
        if (m) writeProgress({ running: true, stage: Number(m[1]), total: Number(m[2]), label: (m[3] ?? '').trim() })
      }
    })
    child.stderr.on('data', (c: Buffer) => process.stderr.write(c))
    // Settle on 'error' too: a missing interpreter (e.g. python3 not installed)
    // emits 'error' with no 'error' listener → EventEmitter rethrows → the whole
    // process crashes with a stack trace and leaves progress at {running:true}.
    const code: number = await new Promise<number>((resolve) => {
      child.on('error', (err) => {
        process.stderr.write(`failed to start "${sub(setup.command)}": ${err instanceof Error ? err.message : String(err)}\n`)
        resolve(127)   // conventional "command not found"
      })
      child.on('close', (c) => resolve(c ?? 1))
    })
    if (code === 0) markPrepared(p.dir)
    writeProgress({ running: false, done: true, ok: code === 0, ...(code !== 0 ? { error: `exit ${code}` } : {}) })
    process.exit(code)
  },
})

const pluginSetupStatusCmd = defineCommand({
  meta: { name: 'setup-status', description: 'Emit the last plugin-setup progress (JSON) — polled by the desktop wizard' },
  async run() {
    const { readFileSync, existsSync } = await import('node:fs')
    const { join } = await import('node:path')
    const f = join(STATE_DIR, 'plugin-setup-progress.json')
    if (!existsSync(f)) { console.log(JSON.stringify({ running: false })); return }
    try { console.log(readFileSync(f, 'utf8').trim() || '{}') }
    catch { console.log(JSON.stringify({ running: false, error: 'unreadable progress' })) }
  },
})

const pluginSyncCmd = defineCommand({
  meta: { name: 'sync', description: "Run a plugin's repeatable local refresh action" },
  args: { name: { type: 'positional', required: true, description: 'Plugin name', valueHint: 'name' } },
  async run({ args }) {
    const { loadPlugins, bundledPluginsDir, pluginDataDir } = await import('../../daemon/plugins')
    const { spawn } = await import('node:child_process')
    const { mkdirSync } = await import('node:fs')
    const p = loadPlugins({ stateDir: STATE_DIR, bundledDir: bundledPluginsDir(STATE_DIR) }).find(x => x.name === args.name)
    if (!p) { console.error(`plugin "${args.name}" not found`); process.exit(1) }
    if (!p.enabled || !p.ready) { console.error(`plugin "${args.name}" is not enabled + ready`); process.exit(1) }
    if (!p.manifest.sync) { console.error(`plugin "${args.name}" declares no runnable sync action`); process.exit(1) }
    const dataDir = pluginDataDir(STATE_DIR, p.name)
    mkdirSync(dataDir, { recursive: true })
    const sub = (s: string) => s.split('${pluginDir}').join(p.dir).split('${dataDir}').join(dataDir)
    const action = p.manifest.sync
    const env = { ...process.env, ...Object.fromEntries(Object.entries(action.env ?? {}).map(([k, v]) => [k, sub(v)])) }
    const child = spawn(sub(action.command), (action.args ?? []).map(sub), { env, stdio: 'inherit' })
    const code: number = await new Promise<number>((resolve) => {
      child.on('error', (err) => {
        console.error(`failed to start "${sub(action.command)}": ${err instanceof Error ? err.message : String(err)}`)
        resolve(127)
      })
      child.on('close', (c) => resolve(c ?? 1))
    })
    process.exit(code)
  },
})

// 内置插件来源(2026-09-30):安装包不带一等插件(1747de09),打包版 daemon 靠状态目录里
// 登记的来源找到它们。`self deploy` 从源码 checkout 部署时会自动登记;这里是手动入口。
const pluginSourceCmd = defineCommand({
  meta: { name: 'source', description: 'Show or set where the daemon loads first-party (bundled) plugins from' },
  args: {
    dir: { type: 'positional', required: false, description: 'Plugins dir to register (e.g. <checkout>/plugins)', valueHint: 'dir' },
    json: { type: 'boolean', description: 'JSON output' },
  },
  async run({ args }) {
    const { registerPluginsSource, readPluginsSourcePointer, resolveBundledPlugins } = await import('../../lib/plugins-source')
    if (args.dir) {
      const r = registerPluginsSource(STATE_DIR, args.dir)
      if (args.json) console.log(JSON.stringify(r, null, 2))
      else if (r.ok) console.log(`registered ${r.dir} (${r.plugins.join(', ')}) — restart the daemon to load them`)
      else console.error(`plugin source: ${r.error}`)
      if (!r.ok) process.exit(1)
      return
    }
    const pointer = readPluginsSourcePointer(STATE_DIR)
    const resolved = resolveBundledPlugins(STATE_DIR)
    if (args.json) { console.log(JSON.stringify({ pointer, resolved }, null, 2)); return }
    console.log(`registered source: ${pointer ?? '(none)'}`)
    console.log(resolved ? `this process resolves: ${resolved.dir} (via ${resolved.via})` : 'this process resolves: no bundled plugins dir')
  },
})

export const pluginCmd = defineCommand({
  meta: { name: 'plugin', description: 'Manage plugins (MCP tool providers)' },
  subCommands: { list: pluginListCmd, search: pluginSearchCmd, install: pluginInstallCmd, upgrade: pluginUpgradeCmd, setup: pluginSetupCmd, sync: pluginSyncCmd, 'setup-status': pluginSetupStatusCmd, enable: pluginEnableCmd, disable: pluginDisableCmd, source: pluginSourceCmd },
})
