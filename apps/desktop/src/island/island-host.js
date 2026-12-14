// @ts-check
/// <reference lib="dom" />
// island-host.js — 小岛和桌面宿主之间的那几样(设计稿 2026-12-14-island-design §5)。
//
// 宿主管窗口(不激活的面板、贴着屏幕顶边对着刘海居中)、鼠标在不在小岛上、此刻最前面的 app 是哪个;页面管画什么、窗口该多大。
//   命令  island_layout              → { notch_width, bar_height, inside, frontmost }(页面听好事件以后来要一份现成的)
//   命令  island_set_size {width,height}
//   命令  island_quota               → { critical: [家的 id…] }(这台电脑上哪几家的额度快用完了;宿主只带出是哪几家)
//   事件  island://pointer   { inside, x?, y? }   鼠标进出小岛、在上面挪动(x、y 是它在窗口里的位置)。小岛不是键盘窗口,
//                                            网页收不到鼠标移动、:hover 也不会动,所以由宿主看,页面自己给鼠标底下那一行加底色
//   事件  island://frontmost { bundle_id }   最前面的 app 换了
//   事件  island://layout    { notch_width, bar_height }   换了屏幕 / 分辨率
//
// 浏览器里(开发预览、Playwright)没有宿主:鼠标在不在小岛上照宿主的办法算(鼠标位置落没落在那一块里),
// 刘海大小从地址栏读(?notch=200&bar=32),额度快用完的是哪几家也从地址栏读(?quota=claude,codex),
// 最前面的 app 由测试经 window.__islandLab.front() 给。

/** @typedef {{ notchWidth: number, barHeight: number }} IslandLayout */
/** @typedef {{ x: number, y: number }} IslandPoint */
/** @typedef {{ onPointer: (inside: boolean, at?: IslandPoint | null) => void, onFrontmost: (bundleId: string | null) => void, onLayout: (layout: IslandLayout) => void }} IslandHostHandlers */
/** @typedef {{ connect: (handlers: IslandHostHandlers) => Promise<void>, setSize: (size: { width: number, height: number }) => void, quota: () => Promise<string[]>, preview: boolean }} IslandHost */

export const DEFAULT_LAYOUT = Object.freeze({ notchWidth: 200, barHeight: 32 })

/** @param {unknown} v @param {number} fallback @param {number} max */
const px = (v, fallback, max) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.min(Math.round(v), max) : fallback)

/** 宿主给的一份 → 页面用的。读不懂的数退回默认,不让窗口变成零宽或者大得离谱。 @param {unknown} raw @returns {IslandLayout} */
export function readLayout(raw) {
  const r = /** @type {Record<string, unknown>} */ (raw && typeof raw === 'object' ? raw : {})
  return { notchWidth: px(r.notch_width, DEFAULT_LAYOUT.notchWidth, 600), barHeight: Math.max(px(r.bar_height, DEFAULT_LAYOUT.barHeight, 80), 20) }
}

/** 宿主报的鼠标位置;不在小岛上、或者数不像样 ⇒ null。 @param {unknown} raw @returns {IslandPoint | null} */
export function readPoint(raw) {
  const r = /** @type {Record<string, unknown>} */ (raw && typeof raw === 'object' ? raw : {})
  return typeof r.x === 'number' && typeof r.y === 'number' && Number.isFinite(r.x) && Number.isFinite(r.y) ? { x: r.x, y: r.y } : null
}

const QUOTA_ID = /^[a-z0-9_-]{1,32}$/
const QUOTA_MAX = 16

/**
 * 宿主说的「哪几家的额度快用完了」→ 一串家的 id(和会话的 source 是同一套写法)。读不懂就是没有。
 * @param {unknown} raw @returns {string[]}
 */
export function readQuota(raw) {
  const list = /** @type {{ critical?: unknown } | null} */ (raw && typeof raw === 'object' ? raw : null)?.critical
  if (!Array.isArray(list)) return []
  /** @type {string[]} */ const out = []
  for (const id of list) {
    if (typeof id !== 'string' || !QUOTA_ID.test(id) || out.includes(id)) continue
    out.push(id)
    if (out.length === QUOTA_MAX) break
  }
  return out
}

/** @param {any} win @param {HTMLElement} root @returns {IslandHost} */
export function createIslandHost(win, root) {
  const tauri = win.__TAURI__
  if (!tauri?.core?.invoke || !tauri?.event?.listen) return previewHost(win, root)
  return {
    preview: false,
    async connect(handlers) {
      // 先听好再要现成的那一份:顺序反了,中间发生的那一次进出就丢了。
      await Promise.all([
        tauri.event.listen('island://pointer', (/** @type {any} */ e) => handlers.onPointer(e?.payload?.inside === true, e?.payload?.inside === true ? readPoint(e.payload) : null)),
        tauri.event.listen('island://frontmost', (/** @type {any} */ e) => handlers.onFrontmost(typeof e?.payload?.bundle_id === 'string' ? e.payload.bundle_id : null)),
        tauri.event.listen('island://layout', (/** @type {any} */ e) => handlers.onLayout(readLayout(e?.payload))),
      ])
      const now = await tauri.core.invoke('island_layout')
      handlers.onLayout(readLayout(now))
      handlers.onFrontmost(typeof now?.frontmost === 'string' ? now.frontmost : null)
      handlers.onPointer(now?.inside === true)
    },
    setSize(size) {
      void Promise.resolve(tauri.core.invoke('island_set_size', size)).catch((/** @type {unknown} */ err) => console.warn('island resize failed', err))
    },
    // 问不到(旧的宿主没有这条命令、文件读不了)就是没有:红点是锦上添花,不该让列表出不来。
    async quota() {
      try { return readQuota(await tauri.core.invoke('island_quota')) } catch { return [] }
    },
  }
}

/** @param {any} win @param {HTMLElement} root @returns {IslandHost} */
function previewHost(win, root) {
  const query = new URLSearchParams(win.location?.search ?? '')
  const num = (/** @type {string} */ key) => (query.has(key) ? Number(query.get(key)) : undefined)
  const lab = { size: { width: 0, height: 0 }, front: (/** @type {string | null} */ _bundleId) => {} }
  win.__islandLab = lab
  /** @type {IslandPoint | null} */ let mouse = null
  /** 鼠标在那一块里的位置(左上角为原点);不在上面 ⇒ null。 @type {IslandPoint | null} */ let at = null
  /** @type {IslandHostHandlers['onPointer']} */ let report = () => {}
  // 和宿主一个办法:拿鼠标位置跟小岛那一块比,进出变了、在上面挪了地方才说。不能靠 mouseenter / mouseleave ——
  // 点一行以后列表整个拆掉、那一块缩回去,鼠标底下的元素没了,浏览器不保证补一次「离开」,小岛就以为鼠标一直没走。
  const check = () => {
    const box = root.getBoundingClientRect()
    const hit = !!mouse && mouse.x >= box.left && mouse.x < box.right && mouse.y >= box.top && mouse.y < box.bottom
    const next = hit && mouse ? { x: Math.round(mouse.x - box.left), y: Math.round(mouse.y - box.top) } : null
    if (next?.x === at?.x && next?.y === at?.y) return
    at = next
    report(at !== null, at)
  }
  return {
    preview: true,
    async connect(handlers) {
      report = handlers.onPointer
      const doc = root.ownerDocument
      doc.addEventListener('mousemove', (/** @type {MouseEvent} */ e) => { mouse = { x: e.clientX, y: e.clientY }; check() })
      doc.documentElement.addEventListener('mouseleave', () => { mouse = null; check() })
      lab.front = bundleId => handlers.onFrontmost(bundleId)
      handlers.onLayout(readLayout({ notch_width: num('notch'), bar_height: num('bar') }))
    },
    // 没有宿主替它改窗口大小:把那一块自己收成算出来的大小、靠上居中,预览里看到的就和真窗口一样。
    setSize(size) {
      lab.size = size
      root.style.width = `${size.width}px`
      root.style.height = `${size.height}px`
      root.style.margin = '0 auto'
      // 那一块变了大小,鼠标没动也可能已经不在上面了(真窗口那边是宿主定时看出来的)。
      check()
    },
    async quota() { return readQuota({ critical: (query.get('quota') ?? '').split(',') }) },
  }
}
