/**
 * 把目录里的一个插件取到本机:按提交号取(目录里写死的那一个,插件仓库后来换了标签也装不进来),
 * 先看清单对得上名字和版本再落地。不跑它的任何代码,不带主人的 GitHub 登录,不拉子模块。
 */
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import type { CatalogEntry } from './catalog'
import { parseManifest } from './manifest'
import { MANIFEST_FILE, userPluginsDir } from './paths'

export type FetchProblem = 'plugin_bad_source' | 'plugin_taken' | 'plugin_download' | 'plugin_mismatch'
export type Git = (args: string[], signal?: AbortSignal) => Promise<string>

/** 取别人的仓库用的 git:只走 https,不问密码,不带登录,不跑钩子。 */
export const plainGit: Git = (args, signal) => new Promise((resolve, reject) => {
  execFile('git', ['-c', 'protocol.allow=never', '-c', 'protocol.https.allow=always', '-c', 'credential.helper=', '-c', 'core.hooksPath=/dev/null', ...args],
    { windowsHide: true, timeout: 5 * 60_000, maxBuffer: 4 << 20, ...(signal ? { signal } : {}), env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '', GIT_LFS_SKIP_SMUDGE: '1' } },
    (err, out, stderr) => err ? reject(new Error(String(stderr).trim().slice(0, 200) || err.message)) : resolve(out))
})

export async function fetchPlugin(entry: CatalogEntry, stateDir: string, o: { git?: Git; signal?: AbortSignal; log?: (line: string) => void } = {}): Promise<{ ok: true } | { ok: false; error: FetchProblem }> {
  const git = o.git ?? plainGit, { url, commit } = entry.source
  if (!url.startsWith('https://') || !commit) return { ok: false, error: 'plugin_bad_source' }
  const dir = join(userPluginsDir(stateDir), entry.name), update = existsSync(dir)
  // 手放进来的、连着源码的不是从目录装的:不去覆盖
  if (update && !existsSync(join(dir, '.git'))) return { ok: false, error: 'plugin_taken' }
  mkdirSync(join(stateDir, 'plugins'), { recursive: true })
  // 新装先落在一边,对上了才搬进插件目录:半份东西不会被当成插件
  const at = update ? dir : mkdtempSync(join(stateDir, 'plugin-incoming-'))
  try {
    if (!update) await git(['init', '-q', '--template=', at], o.signal)
    await git(['-C', at, 'fetch', '-q', '--depth', '1', '--no-tags', '--no-recurse-submodules', '--', url, commit], o.signal)
    const m = parseManifest(JSON.parse(await git(['-C', at, 'show', `${commit}:${MANIFEST_FILE}`], o.signal)))
    if (!m.ok || m.manifest.name !== entry.name || m.manifest.version !== entry.version) return { ok: false, error: 'plugin_mismatch' }
    await git(['-C', at, 'checkout', '-q', '--force', '--detach', commit], o.signal)
    if (!update) renameSync(at, dir)
    return { ok: true }
  } catch (e) {
    o.log?.(`${entry.name}: ${e instanceof Error ? e.message : String(e)}`)
    return { ok: false, error: e instanceof SyntaxError ? 'plugin_mismatch' : 'plugin_download' }
  } finally { if (!update) rmSync(at, { recursive: true, force: true }) }
}
