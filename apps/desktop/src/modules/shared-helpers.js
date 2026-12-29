// @ts-check
/// <reference lib="dom" />
/**
 * 终端会话派出去的小助手:画面和手机 App 是同一份(apps/app/src/ui/Helpers.tsx),这里只负责取数。
 * 没派过的会话不加载那份画面;老后台没有这条、记录在别的电脑上 ⇒ 这一条不出现。
 * 设计稿 docs/superpowers/specs/2026-12-28-session-helpers-design.md。
 */
import { V1, v1 } from '../daemon-client.js'

/** @typedef {{ update(rows: any[]): void, unmount(): void }} Mounted */
/** @typedef {{ mountHelpers(el: HTMLElement, open: (id: string) => Promise<any>): Mounted }} SharedUi */

/** @param {{ host: HTMLElement, call: any, id: string, load?: () => Promise<SharedUi> }} deps */
export function createSessionHelpers({ host, call, id, load = () => /** @type {Promise<any>} */ (import('../generated/shared-ui.js')) }) {
  /** @type {Mounted | null} */ let mounted = null
  let busy = false, gone = false
  const open = async (/** @type {string} */ helper) => {
    const r = /** @type {any} */ (await v1(call, V1.cli.helpers, { query: { session_id: id, helper } }))
    return { items: r.items ?? [], cut: !!r.cut }
  }
  return {
    async refresh() {
      if (busy || gone) return
      busy = true
      try {
        /** @type {any[]} */ const rows = /** @type {any} */ (await v1(call, V1.cli.helpers, { query: { session_id: id } })).helpers ?? []
        const ui = rows.length && !mounted ? await load() : null
        if (gone) return
        if (ui) mounted = ui.mountHelpers(host, open)
        mounted?.update(rows)
        host.hidden = !rows.length
      } catch (error) {
        // 断一下线不收走已经看着的;从没画出来过就继续不出现
        if (!mounted) host.hidden = true
        if (error instanceof TypeError) console.error('session helpers failed', error)
      } finally { busy = false }
    },
    /** 这一页收了:画面一起收,还在路上的不再画。 */
    dispose() { gone = true; mounted?.unmount(); mounted = null },
  }
}
