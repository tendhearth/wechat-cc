// @ts-check
/**
 * 一件任务里派出去的小助手:从时间线的步里挑出来,一行一个(派的什么活、哪个模型、此刻在做什么 / 做完没有),点开看它回的话。
 * 操作记录里照旧有它们;这一格只是不让人去一长串操作里找。说法和终端会话那一格(apps/app/src/view/helpers.ts)一致。
 * 设计稿 docs/superpowers/specs/2026-12-28-session-helpers-design.md。
 */
/** @typedef {import('./workbench.js').WorkbenchEvent} WorkbenchEvent */
/** @typedef {NonNullable<WorkbenchEvent['activity']>} Activity */

/** 小助手本身(不是「派一个 / 等一等」那次操作)。 @param {Activity|undefined} a */
const isHelper = a => a?.type === 'agent' && /^(?:claude:task:|codex-child:)/.test(a.id)

/** 这几条更新会不会改到小助手那一格。 @param {WorkbenchEvent[]} events */
export const touchesHelper = events => events.some(e => isHelper(e.activity) || /^(?:claude:task:|codex-child:)/.test(e.activity?.parentId ?? ''))

/** claude-opus-5-6 ⇒ Opus 5.6;认不出的照原样。 @param {string|undefined} id */
function modelName(id) {
  const m = id && /^claude-(opus|sonnet|haiku|fable)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/.exec(id)
  if (!m) return id
  const [, name = '', major, minor] = m
  return `${name.charAt(0).toUpperCase()}${name.slice(1)} ${major}${minor ? `.${minor}` : ''}`
}

/** live:这件任务此刻还有东西在跑;没有了 ⇒ 记录里还写着「在做」的(CC 中途断过)也算停了。
 * @param {WorkbenchEvent[]} events @param {boolean} [live] */
export function taskHelpers(events, live = true) {
  /** @type {Map<string, Activity>} */ const helpers = new Map()
  /** @type {Map<string, Activity>} */ const doing = new Map()
  for (const { activity: a } of events) {
    if (!a) continue
    // Codex 的同一个小助手每问一轮一条:只留最近那轮
    if (isHelper(a)) { const key = a.agentIds?.[0] ?? a.id; const before = helpers.get(key); helpers.delete(key); helpers.set(key, before?.id === a.id ? { ...before, ...a } : a) }
    else if (a.parentId) { if (a.status === 'running') doing.set(a.parentId, a); else if (doing.get(a.parentId)?.id === a.id) doing.delete(a.parentId) }
  }
  return [...helpers.values()].map(last => {
    const a = last.status === 'running' && !live ? { ...last, status: 'interrupted' } : last
    const now = a.status === 'running' ? doing.get(a.id) : undefined
    const state = a.status === 'completed' ? '做完了' : a.status === 'failed' ? '没做成' : a.status === 'running' ? now?.label ?? '正在做' : '停了，没说做完'
    return { id: a.id, job: a.label, running: a.status === 'running', status: [modelName(a.model), state].filter(Boolean).join(' · '), output: a.output ?? '' }
  }).sort((a, b) => Number(b.running) - Number(a.running))
}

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
