// @ts-check
/// <reference lib="dom" />
/**
 * 记忆页:画面和手机 App 是同一份(apps/app/src/desktop/shared-ui.tsx 打成 ../generated/shared-ui.js),这里只负责
 * 取数、打开和打不开时说一声。设计稿 docs/superpowers/specs/2026-12-25-one-interface-memory-first-design.md。
 *
 * 原来那一页(观察、项目记忆、原始文件)2026-12-27 删了,主人同意;数据都还在,CC 照旧用。
 * 那个包约 600 KB,只在第一次打开时加载。
 */
import { V1, v1 } from '../daemon-client.js'

/** 后台的码 → 画面认得的码(和手机 net/errors.ts 同一套说法)。 @type {Record<string, string>} */
const CODES = {
  memory_retraction_not_found: 'not_found', invalid_request: 'invalid',
  later_merge: 'topic_later_merge', into_gone: 'topic_gone', private_topic: 'topic_private', from_exists: 'stale', undone: 'stale',
}

/** @typedef {(method: 'GET' | 'POST', path: string, body?: Record<string, unknown>) => Promise<unknown>} Call */
/** @typedef {{ refresh(): void, openTopic(id: string): void, unmount(): void }} Mounted */
/** @typedef {{ mountMemory(el: HTMLElement, source: ReturnType<typeof memorySource>): Mounted }} SharedUi */

/**
 * 画面要的那几个取数函数,经宿主(admin 的令牌不进网页)。
 * @param {{ call: Call, openMatter: (id: string) => unknown, locateMessage: (id: string) => unknown }} deps
 */
export function memorySource({ call, openMatter, locateMessage }) {
  return {
    memory: async () => /** @type {any} */ (await v1(call, V1.memory.curated)),
    correct: async (/** @type {string} */ id, /** @type {string} */ verdict, /** @type {string | undefined} */ text) =>
      ({ undo: /** @type {any} */ (await v1(call, V1.memory.correct, { body: { id, verdict, ...(text === undefined ? {} : { text }) } })).undo ?? null }),
    retractions: async () => /** @type {any} */ (await v1(call, V1.memory.retractions)).items,
    restore: async (/** @type {string} */ key, /** @type {{ undo?: boolean } | undefined} */ o) => /** @type {any} */ (await v1(call, V1.memory.restore, { body: { key, ...(o?.undo ? { undo: true } : {}) } })),
    portrait: async () => /** @type {any} */ (await v1(call, V1.memory.portraitView)),
    updatePortrait: async () => await v1(call, V1.memory.portraitUpdate),
    // 宿主把后台的 error 码放在 message 里;恢复那条不在了是桌面自己的码
    codeOf: (/** @type {unknown} */ error) => {
      const code = String(/** @type {any} */ (error)?.message ?? error)
      return CODES[code] ?? code
    },
    topics: async (/** @type {any} */ query) => /** @type {any} */ (await v1(call, V1.topics.list, { query })),
    topicDetail: async (/** @type {any} */ query) => /** @type {any} */ (await v1(call, V1.topics.detail, { query })),
    topicOpen: async (/** @type {string} */ id, /** @type {string} */ requestId) => await v1(call, V1.topics.open, { body: { id, requestId } }),
    topicEdit: async (/** @type {'rename' | 'merge' | 'delete' | 'wrong' | 'unmerge' | 'moveFolder'} */ action, /** @type {any} */ body) => await v1(call, V1.topics[action], { body }),
    watchTopics: topicsWatcher(call),
    openMatter: (/** @type {string} */ id) => { void openMatter(id) },
    locateMessage: (/** @type {string} */ id) => { void locateMessage(id) },
  }
}

/**
 * 一直问「话题变了没」,变了就告诉每个在听的;连不上等十秒再问。列表和详情一起听的是同一趟,没人听就停。
 * @param {Call} call
 */
function topicsWatcher(call) {
  /** @type {Set<(snapshot: { revision: string }) => void>} */
  const listeners = new Set()
  let round = 0, revision = '', lost = false
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer
  const tell = (/** @type {{ revision: string }} */ data) => { for (const changed of [...listeners]) changed(data) }
  const ask = async (/** @type {number} */ mine) => {
    let wait = 250
    try {
      const data = /** @type {{ revision: string }} */ (await v1(call, V1.topics.subscribe, { query: { since: revision || undefined, wait_ms: 25_000 } }))
      if (mine !== round) return
      if (lost || data.revision !== revision) { lost = false; revision = data.revision; tell(data) }
    } catch {
      wait = 10_000
      // 断了也说一声:画面重读一次,读不到就照实说,不拿着旧的数字装作还新
      if (mine === round && !lost) { lost = true; tell({ revision: 'lost' }) }
    }
    if (mine === round) timer = setTimeout(() => { void ask(mine) }, wait)
  }
  return (/** @type {(snapshot: { revision: string }) => void} */ changed) => {
    listeners.add(changed)
    if (listeners.size === 1) void ask(++round)
    return () => { if (listeners.delete(changed) && !listeners.size) { round++; revision = ''; lost = false; clearTimeout(timer) } }
  }
}

/** @param {{ pane: HTMLElement, call: Call, openMatter: (id: string) => unknown, locateMessage: (id: string) => unknown, load?: () => Promise<SharedUi> }} deps */
export function createSharedMemory({ pane, call, openMatter, locateMessage, load = () => /** @type {Promise<any>} */ (import('../generated/shared-ui.js')) }) {
  const host = /** @type {HTMLElement} */ (pane.querySelector('#memory-shared'))
  /** @type {Mounted | null} */
  let mounted = null
  /** @type {Promise<void> | null} */
  let mounting = null

  async function open() {
    if (mounted) { mounted.refresh(); return }
    mounting ??= load()
      .then(ui => { host.replaceChildren(); mounted = ui.mountMemory(host, memorySource({ call, openMatter, locateMessage })) })
      .finally(() => { mounting = null })
    try { await mounting } catch (error) {
      // 不把人留在空白里;再点一次「记忆」也会重来
      console.error('shared memory page failed', error)
      host.innerHTML = '<p class="empty-state" role="alert">记忆页没打开。<button type="button" class="btn" id="memory-reopen">再试一次</button></p>'
      host.querySelector('#memory-reopen')?.addEventListener('click', () => { void open() })
    }
  }
  return {
    /** 切到「记忆」那一页时叫:第一次画出来,以后重读一遍。 */
    open,
    /** 从别处点开一个话题(已经切到这一页)。 @param {string} id */
    async openTopic(id) {
      if (!mounted) await open()
      mounted?.openTopic(id)
    },
  }
}
