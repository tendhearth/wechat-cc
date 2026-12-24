// @ts-check
/// <reference lib="dom" />
/** @typedef {import('../../../../src/cli/schema').AvatarInfoOutputT} AvatarInfo */
/**
 * invokeWorkbenchApi:宿主代理(daemon_request)。头像、会话名单都是主人的私事,admin 档(架构终态 F6 起不再起 CLI)。
 * @typedef {{ invokeWorkbenchApi: (method: 'GET'|'POST', path: string, body?: Record<string, unknown>) => Promise<unknown> }} Deps
 */
import { V1, v1 } from '../daemon-client.js'

// Shared helpers left over from the old 「会话」 pane.
//
// 2026-09-27:旧「会话」pane 的 DOM(#sessions-detail / #sessions-body /
// #sessions-sidebar …)2026-06-04 bb47712e 就删了,对应的列表 / 详情 / 搜索 /
// turnHtml 渲染路径同日死,只是文件还留着(1404 行)。本次只留下还有人用的
// 三个导出:dialogue-page.js 用 attachmentUrl / avatarInitial / avatarInfo。
// (2026-12-21 设置里的「项目管理」去掉了,收藏 / 删除项目那三个导出随之删除。)
// 要找旧渲染代码看 git history。

/**
 * Default-avatar initial — first non-whitespace char of the name,
 * uppercased for Latin scripts so "alice" → "A". CJK passes through.
 * @param {string|null|undefined} name
 * @returns {string}
 */
export function avatarInitial(name) {
  if (!name) return '?'
  const trimmed = String(name).trim()
  if (!trimmed) return '?'
  const ch = trimmed.charAt(0)
  return /[a-zA-Z]/.test(ch) ? ch.toUpperCase() : ch
}


/**
 * Look up a custom avatar for a contact key. Never throws — a missing or
 * failing avatar lookup (daemon not running) just means the chat falls back to the letter avatar.
 * @param {Deps} deps
 * @param {string} key
 * @returns {Promise<{ exists: boolean, path: string }|null>}
 */
export async function avatarInfo(deps, key) {
  try {
    const r = /** @type {AvatarInfo} */ (await v1(deps.invokeWorkbenchApi, V1.avatar.info, { query: { key } }))
    if (r && r.ok) return { exists: !!r.exists, path: String(r.path || '') }
    return null
  } catch { return null }
}

// Resolve a local-fs path to a URL the browser can fetch. In Tauri the
// asset protocol does this via convertFileSrc; in the dev shim we route
// through a /attachment endpoint. Keep both paths stub-tolerant — if
// neither is available, the <img> fails gracefully (broken icon).
//
// Exported so dialogue-page.js shares the SAME implementation — production
// Tauri has NO /attachment HTTP handler, so a bare /attachment builder
// would silently break custom avatars in the packaged app.
/** @param {string} path @returns {string} */
export function attachmentUrl(path) {
  const safePath = String(path || '')
  const conv = typeof window !== 'undefined' && (/** @type {any} */ (window)).__TAURI__?.core?.convertFileSrc
  if (typeof conv === 'function') {
    try { return conv(safePath) } catch { /* fall through */ }
  }
  return '/attachment?path=' + encodeURIComponent(safePath)
}
