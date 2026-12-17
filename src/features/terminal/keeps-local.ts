/**
 * keeps-local.ts —— 手这头认文件夹:它是哪个项目、是不是「只留在这台」(adapters/store/kept-local.ts)。
 * 认不出时宁可不送:文件夹不在了、工作副本指的仓库不在了、磁盘一直不回话,只要有名单就当它在名单里。
 */
import { lstat, realpath, stat } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import type { FolderFacts, Hold, KeptLocal } from '../../adapters/store/kept-local'
import { projectIdentity, type ProjectIdentity } from './project-memory'

export type Identify = (path: string) => Promise<ProjectIdentity | null>
export interface Folder extends FolderFacts { identity: ProjectIdentity | null }
/** null ⇒ 磁盘一直不回话,认不出。 */
export type LookAt = (path: string) => Promise<Folder | null>

const markOf = async (path: string) => { try { const s = await stat(path, { bigint: true }); return s.ino > 0n ? [`${s.dev}:${s.ino}`] : [] } catch { return [] } }
const exists = async (path: string) => { try { await lstat(path); return true } catch { return false } }

export async function folderFacts(path: string, identify: Identify = projectIdentity): Promise<Folder> {
  const identity = await identify(path), given = resolve(path)
  let real: string | null = null
  try { real = await realpath(given) } catch { /* 不在了 */ }
  const own = [...identity ? await markOf(identity.key) : [], ...real ? await markOf(real) : []]
  const marks = [...own]
  let broken = false
  for (let at = real; at; at = dirname(at) === at ? null : dirname(at)) {
    if (at !== real) marks.push(...await markOf(at))
    // 有 .git 却认不出仓库:多半是主仓库挪走了的工作副本
    if (!identity && !broken) broken = await exists(join(at, '.git'))
  }
  return { identity, paths: [...new Set(real ? [given, real] : [given])], key: identity?.key ?? null, repo: identity?.repo ?? null, marks, own, unclear: !identity && (!real || broken) }
}

/** 把一个文件夹记进名单要的那几样(命令行用)。 */
export async function keepFolder(kept: KeptLocal, path: string): Promise<{ key: string | null }> {
  const f = await folderFacts(path)
  kept.add(f.paths.at(-1)!, f)
  return { key: f.key }
}

const LOOK_MS = 2_000, TRIES = 3
/**
 * 超时不等于「不是仓库」:先抛,这一趟不送,过一会儿再来。连着几次都不回话 ⇒ 用上次认出来的;从没认出来过 ⇒ null。
 * 不能一直抛:一个卡住的网络盘会把别的项目也堵在后面。
 * 文件夹刚被删掉(做完就删工作副本)⇒ 也用上次认出来的。
 */
export function makeLookAt(identify: Identify = projectIdentity): LookAt {
  const known = new Map<string, Folder>(), failed = new Map<string, number>()
  return async path => {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const folder = await Promise.race([folderFacts(path, identify), new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('认项目超时')), LOOK_MS) })])
      failed.delete(path)
      if (folder.unclear) return known.get(path) ?? folder
      known.set(path, folder)
      return folder
    } catch (err) {
      const n = (failed.get(path) ?? 0) + 1
      failed.set(path, n)
      if (n < TRIES) throw err
      return known.get(path) ?? null
    } finally { clearTimeout(timer) }
  }
}

/** 这个文件夹里哪些话不能送;没设过 ⇒ null。名单是空的时当场回 null,不碰磁盘。 */
export function makeHoldOf(kept: KeptLocal, look: LookAt) {
  return (path: string): Hold | null | Promise<Hold | null> => kept.empty() ? null : look(path).then(f => kept.hold(f))
}
export type HoldOf = (path: string) => Hold | null | Promise<Hold | null>
