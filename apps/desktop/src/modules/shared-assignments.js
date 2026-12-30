// @ts-check
/// <reference lib="dom" />
/**
 * 设置里的「谁来做」:画面和手机 App 是同一份(apps/app/src/ui/Assignments.tsx 打成 ../generated/shared-ui.js),这里只负责取数和打开。
 * 这台是手的时候,后台把这几条转给家里的电脑,所以看的、改的都是家里那份;here = 看这台自己的(家里派来的活由哪个 AI 做)。
 *设计稿 docs/superpowers/specs/2026-12-28-who-does-what-design.md。
 */
import { V1, v1 } from '../daemon-client.js'

/** @typedef {(method: 'GET' | 'POST', path: string, body?: Record<string, unknown>) => Promise<unknown>} Call */
/** @typedef {'chat' | 'tasks' | 'scheduled' | 'opinion' | 'background' | 'default' | 'models'} Focus */
/** @typedef {{ refresh(focus?: Focus): void, unmount(): void }} Mounted */
/** @typedef {{ mountAssignments(el: HTMLElement, source: ReturnType<typeof assignmentsSource>, o?: { here?: boolean, focus?: Focus }): Mounted }} SharedUi */

/** @param {{ call: Call, changed?: () => void, here?: boolean }} deps */
export function assignmentsSource({ call, changed, here = false }) {
  const where = here ? { query: { here: /** @type {const} */ ('1') } } : {}
  const view = (/** @type {any} */ body) => ({ rows: body.rows, base: body.base })
  return {
    load: async () => view(await v1(call, V1.assignments.get, where)),
    set: async (/** @type {string} */ job, /** @type {string | null} */ provider, /** @type {string | null} */ model) => {
      const next = view(await v1(call, V1.assignments.set, { ...where, body: { job, provider, ...(model === null ? {} : { model }) } }))
      changed?.()
      return next
    },
    // 当手的电脑没有主人那条对话,聊天那条列表答不了它(invalid_entry_owner);/v1/model 只问本机,不转给家里
    models: async (/** @type {string} */ provider) => /** @type {any} */ (await (here
      ? v1(call, V1.model.get, { query: { catalog: '1', provider } })
      : v1(call, V1.workbench.models, { query: new URLSearchParams({ providerId: provider }) }))).catalog?.models ?? [],
    codeOf: (/** @type {unknown} */ error) => String(/** @type {any} */ (error)?.message ?? error),
  }
}

/** @param {{ fold: HTMLDetailsElement, call: Call, changed?: () => void, here?: boolean, load?: () => Promise<SharedUi> }} deps */
export function createSharedAssignments({ fold, call, changed, here = false, load = () => /** @type {Promise<any>} */ (import('../generated/shared-ui.js')) }) {
  const host = /** @type {HTMLElement} */ (fold.querySelector('[data-assignments]'))
  /** @type {Mounted | null} */
  let mounted = null
  /** @type {Promise<void> | null} */
  let mounting = null
  // 打开设置和「展开哪一行」是前后脚两次 open:还在加载时后来的那次也要算数
  /** @type {Focus | undefined} */
  let wanted
  /** @param {Focus} [focus] */
  async function open(focus) {
    if (focus) wanted = focus
    if (mounted) { mounted.refresh(focus); return }
    mounting ??= load()
      .then(ui => { host.replaceChildren(); mounted = ui.mountAssignments(host, assignmentsSource({ call, here, ...(changed ? { changed } : {}) }), { here, ...(wanted ? { focus: wanted } : {}) }) })
      .finally(() => { mounting = null })
    try { await mounting } catch (error) {
      console.error('shared assignments failed', error)
      host.innerHTML = '<p class="empty-state" role="alert">这一格没打开。<button type="button" class="btn" data-reopen>再试一次</button></p>'
      host.querySelector('[data-reopen]')?.addEventListener('click', () => { void open() })
    }
  }
  fold.addEventListener('toggle', () => { if (fold.open && !host.closest('[hidden]')) void open() })
  return { open }
}
