// @ts-check
// island-view.js — 小岛画出来的那几段 HTML(设计稿 2026-12-14-island-design §1)。只拼字符串,不碰 DOM;谁在等、
// 排在哪、数字是几都由 island-model.js 定。
//
// 一条红线写在结构里:收起时(顶上那一条 + 提示那一行)只有来源图标、项目名和数字,不出现任何命令或对话内容;
// 「它问的那一项」「最近一句」只在展开的列表里。旁人看屏幕、屏幕共享时看不到在跑什么。
import { escapeHtml } from '../view.js'
import { createAgentAvatars } from '../shared/agent-avatars.js'
import { terminalPendingOperation, terminalTitle } from '../modules/terminal-waiting.js'
import { agoLabel, askKey, footerText, isRemote } from './island-model.js'

/** @typedef {import('./island-model.js').IslandSession} IslandSession */
/** @typedef {import('./island-model.js').IslandGroups} IslandGroups */

const avatars = createAgentAvatars()

/** 名字由后台下发(displayName),这里不存名字表;没带就退回 id。 @param {readonly IslandSession[]} rows */
const nameOf = rows => (/** @type {string} */ id) => rows.find(row => row.source === id)?.displayName ?? id

/**
 * 顶上那一条右边:来源图标(最多三个,叠放)+ 数字。没人在等 ⇒ 空。
 * @param {{ count: number, sources: string[] }} view @param {readonly IslandSession[]} rows
 */
export function countHtml(view, rows) {
  if (!view.count) return ''
  return `${avatars.agentAvatarsHtml(view.sources, { max: 3, nameOf: nameOf(rows) })}<span class="island-count">${view.count}</span>`
}

/** 读屏念的那一句。 @param {{ tone: 'down' | 'waiting' | 'calm', count: number }} view */
export function barLabel(view) {
  if (view.tone === 'down') return '联系不上 CC'
  return view.count ? `${view.count} 条会话在等你` : '没有会话在等你'
}

/** 这一行中间写什么。 @param {IslandSession} row @param {'waiting' | 'running' | 'done'} group */
function whatText(row, group) {
  if (group === 'running') return row.helpers ? `在做 · ${row.helpers} 个小助手` : '在做'
  // 自己这一轮说完了,派出去的还在做:别只说做完了
  if (group === 'done') return row.helpers ? `还有 ${row.helpers} 个小助手在做` : row.last_summary || '做完了'
  if (!row.pending) return '在等你'
  const op = terminalPendingOperation({ pending: /** @type {any} */ (row.pending), project: row.project, cwd: row.cwd })
  return terminalTitle(op.tool, op.titleSummary, row.displayName ?? row.source, op.display)
}

/** 这一行最右边写什么。 @param {IslandSession} row @param {'waiting' | 'running' | 'done'} group @param {boolean} seen @param {number} now */
function whenText(row, group, seen, now) {
  if (group === 'waiting') return seen ? '你去看过了' : agoLabel(now - (row.pending?.since ?? row.last_event_at))
  if (group === 'running') return agoLabel(now - (row.last_prompt_at ?? row.last_event_at))
  const ago = agoLabel(now - row.last_event_at)
  return ago === '刚刚' ? ago : `${ago}前`
}

/**
 * @param {IslandSession} row @param {'waiting' | 'running' | 'done'} group
 * @param {{ acked: ReadonlySet<string>, notes: ReadonlyMap<string, string>, now: number, quota: readonly string[], rows: readonly IslandSession[] }} ctx
 */
function rowHtml(row, group, ctx) {
  const key = askKey(row)
  const seen = group === 'waiting' && key !== null && ctx.acked.has(key)
  const tone = group === 'waiting' ? (seen ? 'seen' : 'waiting') : group
  const note = ctx.notes.get(row.session_id)
  const host = row.host?.name ? `<span class="island-row-host">${escapeHtml(row.host.name)}</span>` : ''
  const where = isRemote(row) ? '<span class="island-row-where">那边</span>' : ''
  // 额度是这台电脑上的账号的事:别的电脑转过来的会话用的是那边的账号,不画。
  const quota = !isRemote(row) && ctx.quota.includes(row.source)
    ? '<span class="island-row-quota" role="img" aria-label="这一家的额度快用完了"></span>' : ''
  return `<li class="island-row" data-tone="${tone}">`
    + `<button type="button" class="island-row-main" data-session="${escapeHtml(row.session_id)}">`
    + avatars.agentAvatarsHtml([row.source], { nameOf: nameOf(ctx.rows) }) + quota
    + `<span class="island-row-project">${escapeHtml(row.project)}</span>${where}${host}`
    + `<span class="island-row-what">${escapeHtml(whatText(row, group))}</span>`
    + `<span class="island-row-when">${escapeHtml(whenText(row, group, seen, ctx.now))}</span>`
    + '</button>'
    + (note ? `<p class="island-row-note" role="status">${escapeHtml(note)}</p>` : '')
    + '</li>'
}

const GROUP_TITLE = Object.freeze({ waiting: '在等你', running: '在做', done: '刚做完' })

/**
 * 展开的那一块。groups 是 null ⇒ 联系不上后台,不画上一次的那几行。
 * @param {IslandGroups | null} groups
 * @param {{ acked: ReadonlySet<string>, notes: ReadonlyMap<string, string>, now: number, quiet: boolean, quota?: readonly string[] }} opts
 */
export function panelHtml(groups, opts) {
  if (!groups) return '<p class="island-empty">联系不上 CC。它回来以后这里会自己恢复。</p>'
  const rows = [...groups.waiting, ...groups.running, ...groups.done]
  const ctx = { ...opts, quota: opts.quota ?? [], rows }
  const body = /** @type {const} */ (['waiting', 'running', 'done']).filter(group => groups[group].length).map(group =>
    `<h2 class="island-group" data-group="${group}">${GROUP_TITLE[group]}</h2>`
    + `<ul class="island-rows">${groups[group].map(row => rowHtml(row, group, ctx)).join('')}</ul>`).join('')
  const empty = '<p class="island-empty">现在没有会话在跑。在终端或 app 里开一条 Claude Code 或 Codex，它会出现在这里。</p>'
  return `<div class="island-list">${body || empty}</div>`
    + '<footer class="island-footer">'
    + `<span class="island-footer-count">${escapeHtml(footerText(groups))}</span>`
    + `<button type="button" class="island-quiet" data-action="quiet" aria-pressed="${opts.quiet}">${opts.quiet ? '恢复提示' : '先安静一小时'}</button>`
    + '</footer>'
}
