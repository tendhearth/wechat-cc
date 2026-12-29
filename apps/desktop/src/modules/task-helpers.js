// @ts-check
/**
 * 一件任务里派出去的小助手:从时间线的步里挑出来,一行一个(派的什么活、哪个模型、此刻在做什么 / 做完没有),点开看它回的话。
 * 操作记录里照旧有它们;这一格只是不让人去一长串操作里找。说法和终端会话那一格(apps/app/src/view/helpers.ts)一致。
 * 设计稿 docs/superpowers/specs/2026-12-28-session-helpers-design.md。
 */
import { taskHelpers as helpersOf, touchesHelper } from '../generated/task-helpers.js'

export { touchesHelper }
/** @typedef {import('./workbench.js').WorkbenchEvent} WorkbenchEvent */

/** claude-opus-5-6 ⇒ Opus 5.6;认不出的照原样。 @param {string|undefined} id */
function modelName(id) {
  const m = id && /^claude-(opus|sonnet|haiku|fable)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/.exec(id)
  if (!m) return id
  const [, name = '', major, minor] = m
  return `${name.charAt(0).toUpperCase()}${name.slice(1)} ${major}${minor ? `.${minor}` : ''}`
}

/** @param {WorkbenchEvent[]} events @param {boolean} [live] */
export const taskHelpers = (events, live = true) => helpersOf(events, live).map(h => ({
  id: h.id, job: h.job, running: h.state === 'running', output: h.said ?? '',
  status: [modelName(h.model ?? undefined), h.state === 'done' ? '做完了' : h.state === 'failed' ? '没做成' : h.state === 'stopped' ? '停了，没说做完' : h.now ?? '正在做'].filter(Boolean).join(' · '),
}))

/** @param {WorkbenchEvent[]} events @param {(value:unknown)=>string} escape @param {boolean} [live] */
export function renderTaskHelpers(events, escape, live = true) {
  const rows = taskHelpers(events, live)
  if (!rows.length) return ''
  const busy = rows.filter(r => r.running).length
  const line = `${rows.length} 个小助手 · ${busy ? `${busy} 个在做` : '都停下了'}`
  return `<details id="wb-helpers" class="wb-disclosure wb-helpers" data-timeline-disclosure><summary>${line}</summary>${rows.map(r => {
    const head = `<strong>${escape(r.job)}</strong><small>${escape(r.status)}</small>`
    const id = `wb-helper-${r.id.replace(/[^A-Za-z0-9_-]/g, '_')}`
    return r.output ? `<details id="${id}" class="wb-helper" data-timeline-disclosure${r.running ? ' data-running' : ''}><summary>${head}</summary><pre>${escape(r.output)}</pre></details>`
      : `<div class="wb-helper"${r.running ? ' data-running' : ''}>${head}</div>`
  }).join('')}</details>`
}

/** 只换那一格,展开着的照旧展开。第一次出现(页面上还没有)⇒ false,调用方整页重画。
 * @param {ParentNode} root @param {string} html */
export function patchTaskHelpers(root, html) {
  const old = root.querySelector('#wb-helpers')
  if (!old || !html) return !old && !html
  const next = document.createElement('div')
  next.innerHTML = html
  for (const el of next.querySelectorAll('details[id]')) if (/** @type {HTMLDetailsElement|null} */ (root.querySelector(`#${CSS.escape(el.id)}`))?.open) el.setAttribute('open', '')
  const focused = old.contains(document.activeElement) ? document.activeElement?.closest('details')?.id : undefined
  old.replaceWith(/** @type {Element} */ (next.firstElementChild))
  if (focused) /** @type {HTMLElement|null} */ (root.querySelector(`#${CSS.escape(focused)} > summary`))?.focus({ preventScroll: true })
  return true
}
