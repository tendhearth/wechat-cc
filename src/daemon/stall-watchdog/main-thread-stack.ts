/**
 * main-thread-stack.ts — 卡死时抓一下主线程在干什么(macOS `sample`,对自己的进程不需要 root)。
 *
 * 2026-12-07 homes 那次卡死,靠 `sample` 才看到主线程停在 `openat`(系统权限框在等人点)。
 * 看门狗在报警前先抓一次,把最深的几帧写进日志和事故记录;再据此给主人一句人话。
 */
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export interface MainThreadStack {
  /** 主线程最深处的几帧(有名字的,由浅到深),抓不到 ⇒ 空数组。 */
  frames: string[]
  /** 最深的有名字的帧是打开 / 查看文件的系统调用 ⇒ 多半在等系统权限框。 */
  waitingOnFile: boolean
}

const FILE_SYSCALL = /^(__)?(open|openat|stat|lstat|fstatat|getattrlist|getattrlistbulk|access|faccessat|opendir|getdirentries)(64)?(\$NOCANCEL|_nocancel)?$/i

/** 解析 `sample` 的调用图:只看主线程那一段,沿最深的那条路往下走,取有名字的帧。 */
export function parseSampleMainThread(text: string): MainThreadStack {
  const lines = text.split('\n')
  const start = lines.findIndex(l => l.includes('com.apple.main-thread'))
  if (start < 0) return { frames: [], waitingOnFile: false }
  const headerIndent = lines[start]!.search(/\S/)
  const frameRe = /^(\s*)[+!:| ]*\s*\d+\s+(.+?)\s+\(in ([^)]+)\)/
  const path: Array<{ depth: number; name: string }> = []
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i]!
    if (!line.trim()) continue
    // 下一个线程的标题(和主线程标题同一层缩进,不以 + 开头)⇒ 主线程这段结束
    if (line.search(/\S/) <= headerIndent && !/^\s*[+!:|]/.test(line)) break
    const m = frameRe.exec(line)
    if (!m) continue
    const depth = line.search(/\d/)
    // sample 的树按样本数排序,第一条分支是主线程待得最久的那条:沿它走到底,一回头(缩进不再变深)就停
    if (path.length && depth <= path[path.length - 1]!.depth) break
    path.push({ depth, name: m[2]!.trim() })
  }
  const named = path.map(p => p.name).filter(n => n !== '???')
  const frames = named.slice(-6)
  const deepest = named[named.length - 1] ?? ''
  return { frames, waitingOnFile: FILE_SYSCALL.test(deepest) }
}

/**
 * 跑 `sample <pid> <秒>` 抓主线程。只在 macOS 上;别的平台 / 失败一律返回 null(报警照发,只是少了现场)。
 * 同步调用:只在看门狗线程里用,主线程已经卡住了,不怕这里等几秒。
 */
export function captureMainThreadStack(pid: number, opts: { platform?: NodeJS.Platform; seconds?: number; timeoutMs?: number } = {}): MainThreadStack | null {
  if ((opts.platform ?? process.platform) !== 'darwin') return null
  const dir = mkdtempSync(join(tmpdir(), 'wcc-stall-'))
  const file = join(dir, 'sample.txt')
  try {
    const r = spawnSync('/usr/bin/sample', [String(pid), String(opts.seconds ?? 1), '-file', file], { timeout: opts.timeoutMs ?? 20_000, stdio: 'ignore', windowsHide: true })
    if (r.status !== 0) return null
    return parseSampleMainThread(readFileSync(file, 'utf8'))
  } catch {
    return null
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
