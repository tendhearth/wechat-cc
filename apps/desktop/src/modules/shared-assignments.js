// @ts-check
/// <reference lib="dom" />
/**
 * 设置里的「谁来做」:画面和手机 App 是同一份(apps/app/src/ui/Assignments.tsx 打成 ../generated/shared-ui.js),这里只负责取数和打开。
 * 这台是手的时候,后台把这两条转给家里的电脑,所以看的、改的都是家里那份。设计稿 docs/superpowers/specs/2026-12-28-who-does-what-design.md。
 */
import { V1, v1 } from '../daemon-client.js'

/** @typedef {(method: 'GET' | 'POST', path: string, body?: Record<string, unknown>) => Promise<unknown>} Call */
/** @typedef {{ refresh(): void, unmount(): void }} Mounted */
/** @typedef {{ mountAssignments(el: HTMLElement, source: ReturnType<typeof assignmentsSource>): Mounted }} SharedUi */

/** @param {{ call: Call, changed?: () => void }} deps */
export function assignmentsSource({ call, changed }) {
  return {
    load: async () => /** @type {any} */ (await v1(call, V1.assignments.get)).rows,
    set: async (/** @type {string} */ job, /** @type {string | null} */ provider, /** @type {string | null} */ model) => {
      const rows = /** @type {any} */ (await v1(call, V1.assignments.set, { body: { job, provider, ...(model === null ? {} : { model }) } })).rows
      changed?.()
      return rows
    },
    models: async (/** @type {string} */ provider) =>
      /** @type {any} */ (await v1(call, V1.workbench.models, { query: new URLSearchParams({ providerId: provider }) })).catalog?.models ?? [],
    codeOf: (/** @type {unknown} */ error) => String(/** @type {any} */ (error)?.message ?? error),
  }
}

/** @param {{ fold: HTMLDetailsElement, call: Call, changed?: () => void, load?: () => Promise<SharedUi> }} deps */
export function createSharedAssignments({ fold, call, changed, load = () => /** @type {Promise<any>} */ (import('../generated/shared-ui.js')) }) {
  const host = /** @type {HTMLElement} */ (fold.querySelector('#assignments-shared'))
  /** @type {Mounted | null} */
  let mounted = null
  /** @type {Promise<void> | null} */
  let mounting = null
  async function open() {
    if (mounted) { mounted.refresh(); return }
    mounting ??= load()
      .then(ui => { host.replaceChildren(); mounted = ui.mountAssignments(host, assignmentsSource({ call, ...(changed ? { changed } : {}) })) })
      .finally(() => { mounting = null })
    try { await mounting } catch (error) {
      console.error('shared assignments failed', error)
      host.innerHTML = '<p class="empty-state" role="alert">这一格没打开。<button type="button" class="btn" id="assignments-reopen">再试一次</button></p>'
      host.querySelector('#assignments-reopen')?.addEventListener('click', () => { void open() })
    }
  }
  fold.addEventListener('toggle', () => { if (fold.open) void open() })
  return { open }
}
