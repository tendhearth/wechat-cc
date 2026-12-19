/**
 * follow-memory.ts —— 手这头:主人自己的电脑按项目向家里要项目近况并存本地只读缓存
 * (设计稿 2026-12-17-one-cc-many-computers-design.md §4 ②)。
 *
 * - 守住 hook 650ms 预算:总上限 400ms,在线最多等 250ms 拿最新近况,超时或离线立刻落回 7 天内缓存,
 *   在途请求留在后台跑完落库供下一次使用。
 * - 只留在这台的项目(keep-local):绝不向家里发请求,同时清掉本机可能残留的缓存。
 * - 撤销立刻生效 + 旧连接迟到数据不落库:断线或收到 not_own 递增代数 epoch,not_own 立即清空整张缓存表;
 *   旧代数、已断线或已变 keep-local 的迟到响应一律丢弃。
 */
import { performance } from 'node:perf_hooks'
import { isAbsolute } from 'node:path'
import { CliProjectContextResponse } from '@wechat-cc/protocol/desktop-api'
import type { Db } from '../../lib/db'
import { temporary } from '../../lib/topic-provenance'
import { makeFollowedProjectMemory } from '../../adapters/store/followed-project-memory'
import type { YiCliClient } from '../../app/yi-hand'
import type { ProjectRef } from '../../domain/remote-project'
import { projectRefOf } from './follow-hand'
import type { Folder, HoldOf, LookAt } from './keeps-local'
import type { ProjectMemoryRequest } from './project-memory'

/** 缓存超过 7 天没刷新就不用,宁可没有(设计稿 §4 ②)。 */
export const PROJECT_MEMORY_TTL_MS = 7 * 24 * 60 * 60_000
const DEFAULT_TIMEOUT_MS = 400
const DEFAULT_LIVE_WAIT_MS = 250
const LOOK_BUDGET_MS = 150
const RPC_TIMEOUT_MS = 10_000
const CONNECT_REFRESH_LIMIT = 5

export function projectCacheKey(ref: ProjectRef): string {
  return ref.repo ? `repo:${ref.repo}` : `folder:${ref.folderId ?? ref.folder}`
}

type RefreshOutcome =
  | { kind: 'ok'; context: string; reason: string }
  | { kind: 'not_own' }
  | { kind: 'unavailable' }

export function makeHandProjectMemory(deps: {
  db: Db
  client: Pick<YiCliClient, 'ready' | 'projectMemory'> | null
  config: () => { enabled: boolean }
  holdOf: HoldOf
  look: LookAt
  /** 是否有 keep-local 名单:名单非空且目录认不出时按「只留在这台」处理。 */
  hasKeptLocal?: () => boolean
  /** 后台刷新已知缓存项前复核该项目是否已被设成 keep-local(只靠 ProjectRef 判断,宁可跳过不外发)。 */
  isProjectHeld?: (project: ProjectRef) => boolean
  log: (line: string) => void
  timeoutMs?: number
  liveWaitMs?: number
  rpcTimeoutMs?: number
  now?: () => number
}) {
  const store = makeFollowedProjectMemory(deps.db)
  const now = deps.now ?? (() => Date.now())
  const rpcTimeoutMs = deps.rpcTimeoutMs ?? RPC_TIMEOUT_MS
  const inFlight = new Map<string, Promise<RefreshOutcome>>()
  /** 每次断线或收到 not_own 递增:旧连接上迟到的响应绝不落库。 */
  let epoch = 0
  let wasReady = false

  function syncReady(): boolean {
    const ready = !!(deps.client?.ready() && deps.client.projectMemory)
    if (wasReady && !ready) epoch++
    wasReady = ready
    return ready
  }

  function revoke(): void {
    epoch++
    store.clear()
  }

  async function isHeld(cwd: string): Promise<boolean> {
    try {
      const h = await deps.holdOf(cwd)
      return !!h?.active
    } catch {
      return deps.hasKeptLocal?.() ?? false
    }
  }

  function startRefresh(key: string, ref: ProjectRef, cwd?: string): Promise<RefreshOutcome> {
    const existing = inFlight.get(key)
    if (existing) return existing
    if (!syncReady() || !deps.client?.projectMemory) return Promise.resolve({ kind: 'unavailable' })
    const startEpoch = epoch
    const ask = deps.client.projectMemory
    const run = (async (): Promise<RefreshOutcome> => {
      let raw: unknown
      try {
        raw = await ask({ project: ref }, rpcTimeoutMs)
      } catch {
        return { kind: 'unavailable' }
      }
      const parsed = CliProjectContextResponse.safeParse(raw)
      if (!parsed.success) return { kind: 'unavailable' }
      if (!parsed.data.ok) {
        if (parsed.data.error === 'not_own') {
          revoke()
          return { kind: 'not_own' }
        }
        return { kind: 'unavailable' }
      }
      // 撤销或断线后旧连接上迟到的数据绝不落库。
      if (!syncReady() || epoch !== startEpoch) return { kind: 'unavailable' }
      // 请求在途期间主人把该项目设成了 keep-local:不落库并清掉旧缓存。
      if (cwd && await isHeld(cwd)) {
        store.remove(key)
        return { kind: 'unavailable' }
      }
      store.put(key, ref, parsed.data.context, parsed.data.reason, now())
      return { kind: 'ok', context: parsed.data.context, reason: parsed.data.reason }
    })().finally(() => {
      if (inFlight.get(key) === run) inFlight.delete(key)
    })
    inFlight.set(key, run)
    return run
  }

  async function bounded<T>(op: () => Promise<T>, maxMs: number): Promise<{ ok: true; value: T } | { ok: false }> {
    if (maxMs <= 0) return { ok: false }
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        Promise.resolve().then(op).then(value => ({ ok: true as const, value })),
        new Promise<{ ok: false }>(resolve => {
          timer = setTimeout(() => resolve({ ok: false }), maxMs)
          timer.unref?.()
        }),
      ])
    } catch {
      return { ok: false }
    } finally {
      clearTimeout(timer)
    }
  }

  async function read(request: ProjectMemoryRequest): Promise<{ context: string; reason: string }> {
    const started = performance.now()
    const timeoutMs = Math.min(deps.timeoutMs ?? DEFAULT_TIMEOUT_MS, DEFAULT_TIMEOUT_MS)
    const liveWaitMs = Math.min(deps.liveWaitMs ?? DEFAULT_LIVE_WAIT_MS, timeoutMs)
    const deadline = started + timeoutMs

    const finish = (context: string, reason: string) => {
      deps.log(`session=${JSON.stringify(request.session_id)} source=${request.source} topic=- chars=${[...context].length} reason=${reason}`)
      return { context, reason }
    }

    if (!deps.config().enabled) return finish('', 'disabled')
    if (!isAbsolute(request.cwd)) return finish('', 'invalid_cwd')
    if (temporary(request.cwd)) return finish('', 'no_match')

    const lookCap = Math.min(LOOK_BUDGET_MS, deadline - performance.now())
    const looked = await bounded(async () => {
      const folder = await deps.look(request.cwd)
      const hold = await deps.holdOf(request.cwd)
      return { folder, hold }
    }, lookCap)
    if (!looked.ok) {
      return finish('', deps.hasKeptLocal?.() ? 'kept_local' : 'timeout')
    }

    const { folder, hold } = looked.value as { folder: Folder | null; hold: { active: boolean } | null }
    const ref = projectRefOf(request.cwd, folder)
    const key = projectCacheKey(ref)

    if (hold?.active) {
      store.remove(key)
      return finish('', 'kept_local')
    }

    const row = store.get(key)
    const fresh = row && now() - row.fetchedAt <= PROJECT_MEMORY_TTL_MS ? row : null
    const stale = !!row && !fresh
    const fallback = (whenMissing: string) =>
      fresh
        ? finish(fresh.context, fresh.context ? 'cache' : fresh.reason)
        : finish('', stale ? 'stale_cache' : whenMissing)

    if (!syncReady()) return fallback('offline')

    const pending = startRefresh(key, ref, request.cwd)
    const waitMs = Math.max(0, Math.min(deadline - performance.now(), liveWaitMs))
    const raced = await bounded(() => pending, waitMs)
    if (!raced.ok) return fallback('timeout')

    if (raced.value.kind === 'not_own') return finish('', 'not_own')
    if (raced.value.kind === 'ok') return finish(raced.value.context, raced.value.reason)
    return fallback('unavailable')
  }

  async function refreshRecent(): Promise<void> {
    if (!syncReady()) return
    const items = store.listRecent(CONNECT_REFRESH_LIMIT)
    for (const item of items) {
      if (!syncReady()) return
      if (now() - item.fetchedAt > PROJECT_MEMORY_TTL_MS) continue
      if (deps.isProjectHeld?.(item.project)) {
        store.remove(item.projectKey)
        continue
      }
      const r = await startRefresh(item.projectKey, item.project)
      if (r.kind === 'not_own') return
    }
  }

  return { read, revoke, refreshRecent }
}

export type HandProjectMemory = ReturnType<typeof makeHandProjectMemory>
