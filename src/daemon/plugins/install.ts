/**
 * 从目录装一个插件、更新一个插件。全仓库只有这一条路(手机、桌面、命令行都走它)。
 *  - 按目录里写死的提交号取,先看清单对得上再落地;取的时候不跑任何人的代码、不带主人的登录和 git 设置,地址不许跳转。
 *  - 新装的明着记成关着。更新是整份替换:旧的先挪到一边,新的没准备好就换回来;断电在中间,下次开机换回来。
 *    插件要留的东西放 ${dataDir},放自己目录里的更新后就没了。
 */
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { writeJsonAtomic } from '../../lib/json-file'
import { readJsonFile } from '../../lib/read-json-file'
import type { CatalogEntry } from './catalog'
import { parseManifest } from './manifest'
import { MANIFEST_FILE, userPluginsDir } from './paths'
import { RETIRED_PLUGINS, setPluginEnabled } from './registry'

export type InstallProblem = 'plugin_bad_source' | 'plugin_taken' | 'plugin_download' | 'plugin_mismatch'
export type Git = (args: string[], signal?: AbortSignal) => Promise<string>

/** 我们自己写进插件目录的一张小条:从哪取的、哪个提交、准备步骤跑过没有。没有它 ⇒ 不是从目录装的。 */
const NOTE = '.tendhearth-plugin.json'
export interface PluginNote { url: string; commit: string; prepared: boolean }
export function pluginNote(dir: string): PluginNote | null {
  try { const n = readJsonFile<PluginNote>(join(dir, NOTE)); return typeof n?.url === 'string' && typeof n.commit === 'string' ? n : null } catch { return null }
}
export function writePluginNote(dir: string, n: PluginNote): void {
  rmSync(join(dir, NOTE), { recursive: true, force: true })   // 仓库里可能放了同名的链接:删掉再写
  writeJsonAtomic(join(dir, NOTE), n)
}

/** 地址得是它写的那个样子:不带账号、不带 `..`、不带参数。 */
export function cleanSource(url: string): boolean {
  try { const u = new URL(url); return u.protocol === 'https:' && u.href === url && !u.username && !u.password && !u.search && !u.hash && !/%|\/\//.test(u.pathname) && u.pathname.length > 1 } catch { return false }
}

/** 取别人的仓库用的 git:只走 https,不跟跳转,不读主人的 git 设置、登录和钩子。 */
export const plainGit: Git = (args, signal) => new Promise((resolve, reject) => {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')))
  execFile('git', ['-c', 'protocol.allow=never', '-c', 'protocol.https.allow=always', '-c', 'http.followRedirects=false', '-c', 'credential.helper=', '-c', 'core.hooksPath=/dev/null', '-c', 'core.attributesFile=/dev/null', ...args], {
    windowsHide: true, timeout: 5 * 60_000, maxBuffer: 4 << 20, ...(signal ? { signal } : {}),
    env: { ...env, HOME: '/var/empty', XDG_CONFIG_HOME: '/var/empty', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '', GIT_ATTR_NOSYSTEM: '1' },
  }, (err, out, stderr) => err ? reject(new Error(String(stderr).trim().slice(0, 200) || err.message)) : resolve(out))
})

const previousDir = (stateDir: string) => join(stateDir, 'plugin-previous')

/** 开机时、接插件之前:上次更新到一半断了的换回旧的,没取完的清掉。 */
export function recoverPlugins(stateDir: string, log: (line: string) => void): void {
  try {
    for (const f of readdirSync(stateDir)) if (f.startsWith('plugin-incoming-')) rmSync(join(stateDir, f), { recursive: true, force: true })
    if (!existsSync(previousDir(stateDir))) return
    for (const name of readdirSync(previousDir(stateDir))) {
      const dir = join(userPluginsDir(stateDir), name)
      rmSync(dir, { recursive: true, force: true }); renameSync(join(previousDir(stateDir), name), dir)
      log(`plugin "${name}": last update was interrupted — put the previous version back`)
    }
  } catch (e) { log(`recover: ${e instanceof Error ? e.message : String(e)}`) }
}

/** after:换上以后要做的(准备、打开);回一个错误码 ⇒ 没成,更新的换回旧的,新装的留着、关着。 */
export async function installPlugin(entry: CatalogEntry, stateDir: string, o: { git?: Git; signal?: AbortSignal; log?: (line: string) => void; after?: () => Promise<string | null> } = {}): Promise<{ ok: true } | { ok: false; error: string }> {
  const git = o.git ?? plainGit, { url, commit } = entry.source, log = (e: unknown) => o.log?.(`${entry.name}: ${e instanceof Error ? e.message : String(e)}`)
  if (!cleanSource(url) || !commit) return { ok: false, error: 'plugin_bad_source' }
  const dir = join(userPluginsDir(stateDir), entry.name), old = join(previousDir(stateDir), entry.name), update = existsSync(dir)
  // 手放进来的、从别处装的:不去覆盖。同名换了来源不算更新,信任不跟着过去
  if (update && pluginNote(dir)?.url !== url) return { ok: false, error: 'plugin_taken' }
  mkdirSync(userPluginsDir(stateDir), { recursive: true })
  const at = mkdtempSync(join(stateDir, 'plugin-incoming-'))
  try {
    await git(['init', '-q', '--template=', at], o.signal)
    await git(['-C', at, 'fetch', '-q', '--depth', '1', '--no-tags', '--no-recurse-submodules', '--', url, commit], o.signal)
    const m = parseManifest(JSON.parse(await git(['-C', at, 'show', `${commit}:${MANIFEST_FILE}`], o.signal)))
    if (!m.ok || m.manifest.name !== entry.name || m.manifest.version !== entry.version || m.manifest.hidden || RETIRED_PLUGINS.has(entry.name)) return { ok: false, error: 'plugin_mismatch' }
    await git(['-C', at, 'checkout', '-q', '--force', '--detach', commit], o.signal)
    rmSync(join(at, '.git'), { recursive: true, force: true })
    writePluginNote(at, { url, commit, prepared: false })
    if (update) { mkdirSync(previousDir(stateDir), { recursive: true }); rmSync(old, { recursive: true, force: true }); renameSync(dir, old) }
    else setPluginEnabled(stateDir, entry.name, false)   // 以前装过、开过同名的:这一份没点过启用
    renameSync(at, dir)
  } catch (e) {
    log(e)
    if (update && !existsSync(dir) && existsSync(old)) renameSync(old, dir)
    return { ok: false, error: e instanceof SyntaxError ? 'plugin_mismatch' : 'plugin_download' }
  } finally { rmSync(at, { recursive: true, force: true }) }
  const error = await (o.after?.() ?? Promise.resolve(null)).catch(e => { log(e); return 'plugin_failed' })
  if (error && update && existsSync(old)) { rmSync(dir, { recursive: true, force: true }); renameSync(old, dir) }
  rmSync(old, { recursive: true, force: true })
  return error ? { ok: false, error } : { ok: true }
}
