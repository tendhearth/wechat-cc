// hook 启动只有 650 毫秒。只读一次小文件，不引入服务管理或命令登记表。
import { readFileSync } from 'node:fs'
import { homedir, platform } from 'node:os'
import { posix, resolve } from 'node:path'

export function launchAgentPath(home: string): string {
  return posix.join(home, 'Library', 'LaunchAgents', 'com.wechat-cc.daemon.plist')
}

export function readServicePlist(): string | undefined {
  const file = process.env.WECHAT_CC_SERVICE_PLIST
  if (!file && platform() !== 'darwin') return
  try { return readFileSync(file ?? launchAgentPath(homedir()), 'utf8') }
  catch { return undefined }
}

// 只认紧跟在这个键后面的字符串。与桌面 daemon_info.rs 共用一份测试样例。
export function plistStateDir(xml: string | undefined): string | undefined {
  const value = xml && /<key>\s*WECHAT_STATE_DIR\s*<\/key>\s*<string>([^<]*)<\/string>/.exec(xml)?.[1]
  if (!value?.startsWith('/') || value.includes('\0') || value.includes('\uFFFD')) return
  if (/&(?!(?:lt|gt|quot|apos|amp);)/.test(value)) return
  return value.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&')
}

export function serviceStateHint(current: string, dir: string, source = '服务定义里写的'): string | undefined {
  // resolve 同时去掉末尾的斜杠，保留目录名里的空格。
  if (resolve(dir) === resolve(current)) return
  const arg = /^[\w./-]+$/.test(dir) ? dir : `'${dir.replace(/'/g, "'\\''")}'`
  return `这台的后台用的是 ${dir}(${source})。要对它用命令行,前面加 WECHAT_STATE_DIR=${arg}。`
}

export function printServiceStateHint(current: string): void {
  const dir = plistStateDir(readServicePlist())
  const hint = dir && serviceStateHint(current, dir)
  if (hint) console.log(hint)
}
