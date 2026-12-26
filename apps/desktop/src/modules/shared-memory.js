// @ts-check
/// <reference lib="dom" />
/**
 * 新的记忆页:画面和手机 App 是同一份(apps/app/src/desktop/shared-ui.tsx 打成 ../generated/shared-ui.js),这里只负责
 * 取数、换页和记住选了哪个。设计稿 docs/superpowers/specs/2026-12-25-one-interface-memory-first-design.md。
 *
 * 缺省是新的(主人 2026-12-26 看过说更好);话题、原始文件和更新画像还在原来的页面,选了那页就记在这台电脑上。
 * 那个包约 480 KB,只在打开新页时加载。
 */
import { V1, v1 } from '../daemon-client.js'

const PAGE_KEY = 'cc.memoryPage'

/** @typedef {(method: 'GET' | 'POST', path: string, body?: Record<string, unknown>) => Promise<unknown>} Call */
/** @typedef {{ refresh(): void, unmount(): void }} Mounted */
/** @typedef {{ mountMemory(el: HTMLElement, source: ReturnType<typeof memorySource>): Mounted }} SharedUi */

/**
 * 画面要的那几个取数函数,经宿主(admin 的令牌不进网页)。
 * 画像那条是普通令牌就能读的,不在宿主的名单里,走 callApi。
 * @param {{ call: Call, callApi: Call, openOldPage: () => void }} deps
 */
export function memorySource({ call, callApi, openOldPage }) {
  return {
    memory: async () => /** @type {any} */ (await v1(call, V1.memory.curated)),
    correct: async (/** @type {string} */ id, /** @type {string} */ verdict, /** @type {string | undefined} */ text) =>
      ({ undo: /** @type {any} */ (await v1(call, V1.memory.correct, { body: { id, verdict, ...(text === undefined ? {} : { text }) } })).undo ?? null }),
    retractions: async () => /** @type {any} */ (await v1(call, V1.memory.retractions)).items,
    restore: async (/** @type {string} */ key, /** @type {{ undo?: boolean } | undefined} */ o) => /** @type {any} */ (await v1(call, V1.memory.restore, { body: { key, ...(o?.undo ? { undo: true } : {}) } })),
    portrait: async () => /** @type {any} */ (await v1(callApi, V1.memory.portrait)).svg ?? null,
    // 宿主把后台的 error 码放在 message 里;恢复那条不在了是桌面自己的码
    codeOf: (/** @type {unknown} */ error) => {
      const code = String(/** @type {any} */ (error)?.message ?? error)
      return code === 'memory_retraction_not_found' ? 'not_found' : code === 'invalid_request' ? 'invalid' : code
    },
    openOldPage,
  }
}

/** @returns {boolean} */
function prefersNew() {
  try { return localStorage.getItem(PAGE_KEY) !== 'old' } catch { return true }
}

/**
 * @param {{ pane: HTMLElement, call: Call, callApi: Call, loadOld: () => void, load?: () => Promise<SharedUi> }} deps
 *   loadOld:原来那一页自己的读取(切回去时要跑,之前没读过)
 */
export function createSharedMemory({ pane, call, callApi, loadOld, load = () => /** @type {Promise<any>} */ (import('../generated/shared-ui.js')) }) {
  const host = /** @type {HTMLElement} */ (pane.querySelector('#memory-shared'))
  const tryNew = /** @type {HTMLButtonElement} */ (pane.querySelector('#memory-try-new'))
  /** @type {Mounted | null} */
  let mounted = null
  /** @type {Promise<void> | null} */
  let mounting = null

  /** @param {'new' | 'old'} page @param {boolean} remember */
  function show(page, remember) {
    pane.dataset.memoryPage = page
    host.hidden = page !== 'new'
    if (remember) try { localStorage.setItem(PAGE_KEY, page) } catch { /* 记不住就只管这一次 */ }
  }
  function openOld({ remember = true } = {}) {
    show('old', remember)
    loadOld()
    if (remember) tryNew.focus()
  }
  async function openNew({ remember = false } = {}) {
    show('new', remember)
    if (mounted) { mounted.refresh(); return }
    mounting ??= load()
      .then(ui => { mounted = ui.mountMemory(host, memorySource({ call, callApi, openOldPage: () => openOld() })) })
      .finally(() => { mounting = null })
    try { await mounting } catch (error) {
      console.error('shared memory page failed', error)
      // 新页打不开 ⇒ 不把人留在空白里:回原来的页面,这次不改他选的
      if (pane.dataset.memoryPage === 'new') openOld({ remember: false })
    }
  }
  tryNew.addEventListener('click', () => { void openNew({ remember: true }) })
  return {
    /** 切到「记忆」那一页时叫。新页开着 ⇒ true,原来那页不用读。 */
    open() {
      if (!prefersNew()) { show('old', false); return false }
      void openNew()
      return true
    },
    /** 从别处点开一个话题:话题还住在原来的页面里。不改主人选的。 */
    showOldForTopic() { if (pane.dataset.memoryPage === 'new') openOld({ remember: false }) },
  }
}
