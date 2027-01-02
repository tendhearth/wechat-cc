/** 跑一个插件自己写的准备步骤(装依赖之类)。跑的是它的代码:只在主人点了启用之后。 */
import { spawn } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { pluginNote, writePluginNote } from './install'
import { pluginDataDir } from './paths'
import type { LoadedPlugin } from './registry'

/** 从目录装的:这一版的准备跑成过才算数(启动命令在、旧产物在都不算)。手放进来的照旧看它自己的健康检查。 */
export const needsSetup = (p: Pick<LoadedPlugin, 'dir' | 'manifest' | 'ready'>): boolean => !!p.manifest.setup && !(p.ready && (pluginNote(p.dir)?.prepared ?? true))

export function markPrepared(dir: string): void { const n = pluginNote(dir); if (n) writePluginNote(dir, { ...n, prepared: true }) }

export function runPluginSetup(p: Pick<LoadedPlugin, 'name' | 'dir' | 'manifest'>, stateDir: string, o: { signal?: AbortSignal; log?: (line: string) => void; timeoutMs?: number } = {}): Promise<boolean> {
  const setup = p.manifest.setup
  if (!setup) return Promise.resolve(true)
  const dataDir = pluginDataDir(stateDir, p.name)
  mkdirSync(dataDir, { recursive: true, mode: 0o700 })
  const sub = (s: string) => s.split('${pluginDir}').join(p.dir).split('${dataDir}').join(dataDir)
  return new Promise(resolve => {
    const child = spawn(sub(setup.command), (setup.args ?? []).map(sub), {
      cwd: p.dir, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'], timeout: o.timeoutMs ?? 20 * 60_000, ...(o.signal ? { signal: o.signal } : {}),
      env: { ...process.env, ...Object.fromEntries(Object.entries(setup.env ?? {}).map(([k, v]) => [k, sub(v)])) },
    })
    let tail = ''
    child.stderr.on('data', (c: Buffer) => { tail = (tail + c.toString()).slice(-400) })
    child.on('error', e => { o.log?.(`${p.name} setup: ${e.message}`); resolve(false) })
    child.on('close', code => { if (code !== 0) o.log?.(`${p.name} setup exit ${code}: ${tail.trim()}`); try { if (code === 0) markPrepared(p.dir) } catch (e) { o.log?.(`${p.name} setup: ${e instanceof Error ? e.message : String(e)}`); return resolve(false) }
      resolve(code === 0) })
  })
}
