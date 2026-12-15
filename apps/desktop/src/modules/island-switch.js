// @ts-check
/// <reference lib="dom" />
// island-switch.js — 「更多 › 实验」里「屏幕顶上的小岛」那个开关(设计稿 2026-12-14-island-design §5.4)。
//
// 开没开是这台电脑自己的设置,记在桌面 app 这一侧,不问后台。只有桌面 app 在 macOS 上才有小岛:
// 宿主说没有(别的系统)、或者根本没有宿主(浏览器预览)时,这个开关一直藏着。
// 同一个开关在 macOS 的应用菜单里还有一份:没绑微信账号的电脑打开主窗口只有安装向导,到不了这里。

/** @typedef {{ supported?: boolean, enabled?: boolean } | null | undefined} IslandStatus */

/**
 * @param {{
 *   toggle: HTMLElement | null,
 *   note: HTMLElement | null,
 *   invoke: (command: string, args: Record<string, unknown>) => Promise<any>,
 *   listen?: ((name: string, callback: (event: any) => void) => unknown) | null,
 * }} deps
 */
export function mountIslandSwitch({ toggle, note, invoke, listen }) {
  if (!toggle || !note) return
  const description = note.textContent ?? ''
  let busy = false

  /** @param {IslandStatus} status */
  const show = status => {
    const supported = status?.supported === true
    toggle.hidden = note.hidden = !supported
    toggle.setAttribute('aria-checked', String(supported && status?.enabled === true))
  }

  void invoke('island_status', {}).then(show, () => show(null))
  // 开关还有一个入口在 macOS 的应用菜单里;那边改了,宿主会说一声,这里跟上。
  try { void Promise.resolve(listen?.('island://status', event => show(event?.payload))).catch(() => {}) } catch { /* 听不到就只管自己这一个入口 */ }

  toggle.addEventListener('click', async () => {
    if (busy) return
    busy = true
    const next = toggle.getAttribute('aria-checked') !== 'true'
    note.textContent = description
    try {
      show(await invoke('island_set_enabled', { enabled: next }))
    } catch (err) {
      console.warn('island switch failed', err)
      // 开关留在原来的位置:没开成就还是关着,照实说。
      note.textContent = next ? '小岛没打开，还是关着的。再点一次试试。' : '小岛没关掉。再点一次试试。'
    } finally {
      busy = false
    }
  })
}
