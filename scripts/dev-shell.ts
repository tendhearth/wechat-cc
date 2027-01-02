#!/usr/bin/env bun
/**
 * 开关已签名 Tendhearth CC.app 的本机开发壳模式(<stateDir>/desktop-dev-shell.json):
 *   bun run dev:shell on [--url http://127.0.0.1:4174]
 *   bun run dev:shell off
 *   bun run dev:shell status
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createConnection } from 'node:net'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const DEV_SHELL_FILE = 'desktop-dev-shell.json'
export const DEFAULT_DEV_SHELL_URL = 'http://127.0.0.1:4174'

export interface DevShellConfig {
  enabled: boolean
  url: string
  repoRoot: string
  passthroughRoutes: boolean
}

export function validateDevShellUrl(raw: string): string {
  const parsed = new URL(raw.trim())
  if (parsed.protocol !== 'http:') throw new Error(`只支持 http:// 本机地址: ${raw}`)
  if (parsed.username || parsed.password) throw new Error(`不允许带账号信息: ${raw}`)
  if (!['127.0.0.1', 'localhost'].includes(parsed.hostname)) throw new Error(`只允许 127.0.0.1 / localhost: ${raw}`)
  if (!parsed.port) throw new Error(`必须指定端口(例如 ${DEFAULT_DEV_SHELL_URL}): ${raw}`)
  return parsed.origin
}

export function configPathFor(stateDir: string): string {
  return join(stateDir, DEV_SHELL_FILE)
}

export function enableDevShell(stateDir: string, opts: { repoRoot: string; url?: string; passthroughRoutes?: boolean }): DevShellConfig {
  const url = validateDevShellUrl(opts.url ?? DEFAULT_DEV_SHELL_URL)
  const cfg: DevShellConfig = {
    enabled: true,
    url,
    repoRoot: resolve(opts.repoRoot),
    passthroughRoutes: opts.passthroughRoutes ?? true,
  }
  const target = configPathFor(stateDir)
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, `${JSON.stringify(cfg, null, 2)}\n`, { mode: 0o600 })
  return cfg
}

export function disableDevShell(stateDir: string): boolean {
  const target = configPathFor(stateDir)
  if (!existsSync(target)) return false
  rmSync(target, { force: true })
  return true
}

export function readDevShell(stateDir: string): DevShellConfig | null {
  try {
    const raw = JSON.parse(readFileSync(configPathFor(stateDir), 'utf8')) as Partial<DevShellConfig>
    if (raw.enabled !== true || typeof raw.url !== 'string' || typeof raw.repoRoot !== 'string') return null
    return {
      enabled: true,
      url: validateDevShellUrl(raw.url),
      repoRoot: raw.repoRoot,
      passthroughRoutes: raw.passthroughRoutes !== false,
    }
  } catch {
    return null
  }
}

function probePort(url: string): Promise<boolean> {
  const port = Number(new URL(url).port)
  return new Promise(resolveProbe => {
    const sock = createConnection({ host: '127.0.0.1', port })
    const done = (ok: boolean) => { sock.destroy(); resolveProbe(ok) }
    sock.setTimeout(200)
    sock.once('connect', () => done(true))
    sock.once('error', () => done(false))
    sock.once('timeout', () => done(false))
  })
}

if (import.meta.main) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
  const stateDir = process.env.WECHAT_STATE_DIR
    ?? process.env.WECHAT_CC_STATE_DIR
    ?? join(process.env.HOME ?? '', '.claude', 'channels', 'wechat')
  const [cmd, ...rest] = process.argv.slice(2)
  if (cmd === 'on') {
    const urlIdx = rest.indexOf('--url')
    const url = urlIdx >= 0 ? rest[urlIdx + 1] : undefined
    const cfg = enableDevShell(stateDir, { repoRoot: root, url })
    console.log(`✓ 已开启本机开发壳(${configPathFor(stateDir)})`)
    console.log(`  url=${cfg.url}  repoRoot=${cfg.repoRoot}  passthroughRoutes=${cfg.passthroughRoutes}`)
    console.log('  跑 bun run dev:desktop 后重开一次 Tendhearth CC.app,画面就从这份源码读、改了自动重载;没起 dev:desktop 时自动回退包内画面。')
  } else if (cmd === 'off') {
    const removed = disableDevShell(stateDir)
    console.log(removed ? `✓ 已关闭本机开发壳(${configPathFor(stateDir)} 已删除)` : '本来就是关的。')
  } else if (cmd === 'status' || !cmd) {
    const cfg = readDevShell(stateDir)
    if (!cfg) {
      console.log(`开发壳: 关(${configPathFor(stateDir)} 未启用)`)
    } else {
      const live = await probePort(cfg.url)
      console.log(`开发壳: 开  url=${cfg.url}(${live ? '在线' : '未启动,打开 app 将自动回退包内画面'})  repoRoot=${cfg.repoRoot}`)
    }
  } else {
    console.error('用法: bun run dev:shell <on [--url http://127.0.0.1:4174] | off | status>')
    process.exit(2)
  }
}
