// @ts-check
// island-feed.js — 小岛订的终端会话主题(设计稿 2026-12-14-island-design §4.2、§4.3)。
//
// 传输和桌宠 presence 主题一样(modules/workbench-live.js createLongPoll):GET /v1/subscribe/terminal?since=<cursor>&wait_ms=,
// 后台那边登记处变了才回,没变最多挂 wait_ms 再回一份。这条路由只认桌面宿主的 operator 凭据,所以传输要用
// api.js 的 invokeWorkbenchApi(宿主替页面发,页面拿不到凭据)。
//
// 红线(不撒谎):拉不到 ⇒ 发 null(小岛画成「联系不上」),不保留上一次的那几行。断了按 1 / 2 / 5 / 10 秒重连,连上第一份马上回。
// 挂满 wait_ms 原样回来(cursor 没变)⇒ 不再发一遍。
import { V1, v1 } from '../daemon-client.js'
import { createLongPoll } from '../modules/workbench-live.js'

/** @typedef {import('./island-model.js').IslandSession} IslandSession */

const TOPIC = 'terminal'
const STATUSES = new Set(['running', 'waiting', 'idle', 'ended'])

/** @param {unknown} v @returns {v is Record<string, unknown>} */
const isObject = v => !!v && typeof v === 'object' && !Array.isArray(v)

/**
 * 线上的一份 → 小岛用的行。形状不对就当拉不到(抛错,走重连),不猜;个别行缺了要紧的字段就丢掉那一行。
 * @param {unknown} r @returns {{ cursor: number, sessions: IslandSession[] }}
 */
export function readTerminalTopic(r) {
  if (!isObject(r) || typeof r.cursor !== 'number' || !Number.isFinite(r.cursor) || !Array.isArray(r.sessions)) throw new Error('terminal topic: unexpected response')
  const sessions = r.sessions.filter(row => isObject(row) && typeof row.session_id === 'string' && !!row.session_id
    && typeof row.status === 'string' && STATUSES.has(row.status) && typeof row.last_event_at === 'number')
  return { cursor: r.cursor, sessions: /** @type {IslandSession[]} */ (sessions) }
}

/**
 * @param {{ invokeApi: (method: 'GET' | 'POST', path: string, body?: Record<string, unknown>) => Promise<unknown>, waitMs?: number, backoff?: number[] }} opts
 */
export function createIslandFeed({ invokeApi, waitMs = 20_000, backoff }) {
  /** @type {IslandSession[] | null | undefined} */ let current
  /** @type {Set<(rows: IslandSession[] | null) => void>} */
  const subscribers = new Set()
  let running = false
  /** @type {number | null} */ let lastCursor = null

  /** @param {IslandSession[] | null} rows */
  function publish(rows) {
    current = rows
    for (const cb of Array.from(subscribers)) {
      try { cb(rows) } catch (err) { console.error('island feed subscriber threw', err) }
    }
  }

  // 下一次请求不许挂着:刚开始订、或者刚断过。createLongPoll 断了以后是拿断之前的 cursor 重试的 —— 后台没重启、内容也没变时,
  // 那一次会挂满 wait_ms 才回,小岛就要白白多画 20 秒「联系不上」。所以断过之后的第一次改成不带 since、不等。
  let fresh = true

  const poll = createLongPoll({
    // createLongPoll 按 version 接着问:这里 version 就是主题的 cursor。
    fetchDetail: async (_id, since, wait) => {
      const r = readTerminalTopic(await v1(invokeApi, V1.subscribe.terminal, { query: fresh ? { wait_ms: 0 } : { since, wait_ms: wait } }))
      fresh = false
      return { ...r, version: r.cursor }
    },
    onDetail: detail => { if (detail.cursor === lastCursor) return; lastCursor = detail.cursor; publish(detail.sessions) },
    onError: () => { fresh = true; lastCursor = null; publish(null) },
    waitMs,
    ...(backoff ? { backoff } : {}),
  })

  return {
    /** 开始订(先马上拿一份)。已经在订 ⇒ 不动。 */
    start() {
      if (running) return
      running = true
      fresh = true
      lastCursor = null
      poll.start(TOPIC, 0)
    },
    stop() {
      running = false
      poll.stop()
    },
    /** @param {(rows: IslandSession[] | null) => void} cb */
    subscribe(cb) {
      subscribers.add(cb)
      return () => { subscribers.delete(cb) }
    },
    /** 还没拿到过 ⇒ undefined;联系不上 ⇒ null。 */
    current() { return current },
  }
}
