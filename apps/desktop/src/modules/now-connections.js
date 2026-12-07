// @ts-check
// now-connections.js — 「此刻」右上角状态行打开的「CC 的连接」浮层(spec 2026-10-01)。
// 数据来自 GET /v1/connections(admin 全量)。规则与手机 /connections 一致
// (apps/app/src/view/connections.ts,那边是 TS + i18n,桌面不打包,所以在这里照抄成 JS + 中文):
//   - headline 取最坏的状态;任何「不知道」都是灰,绝不默认绿;
//   - 电脑不在线并进最坏的严重度(红);
//   - 来源行的日期是最新一条消息的时间(不是同步时间);
//   - 读不到 ⇒ 只当「上次所知」:所有点变灰,电脑不说「在线」。
//   - action.run(2026-10-14):桌面当场能做的动作(cli_hooks_install = 接上终端里的 Claude Code / Codex),
//     点了先确认再调路由,做完重拉一次;这种动作在 ok 行上也给(「接了一部分」时把剩下的接上)。
//   - openPlace(2026-10-17,上手门槛):where 是 desktop / settings 的动作也给按钮,点了直接带到那个地方
//     (重新扫码 / 连接手机 / 设置抽屉),不再只写一句「去哪做」让人自己找。宿主认不出的 ⇒ 照旧只写提示。

import { HOOKS_RUN, makeHooksAction } from './terminal-hooks.js'
import { V1, v1 } from '../daemon-client.js'
import { usageWindowDisplay } from '../generated/subscription-usage-display.js'
import { mountButlerStatus } from './butler-status.js'

/** @typedef {'ok'|'warn'|'bad'|'unknown'} Dot */
/** @typedef {'ready'|'behind'|'not_loaded'|'unknown'} State */
/** @typedef {{id:string,name:string,state:'ok'|'fallback'|'needs_you'|'off',code:string,reason:string,action?:{label:string,where:string,url?:string,run?:string}}} Capability */
/** @typedef {{id:string,kind:string,name:string,label?:string,state:State,latestAt:number|null,syncedAt:number|null}} Source */
/** @typedef {{brain?:import('@wechat-cc/protocol').ConnectionsT['brain'],generatedAt:number,sources:Source[],starting?:boolean,computers:Array<{id:string,label:string,online:boolean,since:number|null,version:string|null}>,recent:Array<{matterId:string,title:string,phase:string,at:number}>,outputs:Array<{matterId:string,name:string,mime:string,at:number}>,capabilities?:Capability[],subscriptionUsage?:import('@wechat-cc/protocol').ConnectionsT['subscriptionUsage']}} Connections */

const STALE_AFTER_MS = 30_000
/** @param {number} ms */
const shortDate = ms => { const d = new Date(ms); return `${d.getMonth() + 1}月${d.getDate()}日` }
const pad = (/** @type {number} */ n) => String(n).padStart(2, '0')

/** @type {Record<State, Dot>} */
const DOT = { ready: 'ok', behind: 'warn', not_loaded: 'bad', unknown: 'unknown' }
/** @type {Dot[]} 最坏的在前 */
const SEVERITY = ['bad', 'warn', 'unknown', 'ok']
/** @type {Record<string, Dot>} */
const CAP_DOT = { ok: 'ok', fallback: 'warn', needs_you: 'bad', off: 'unknown' }

/** @param {Connections} s @param {{stale?:boolean}} [opts] */
export function connectionsView(s, opts = {}) {
  const sources = s.sources.map(x => {
    const date = x.latestAt === null ? null : shortDate(x.latestAt)
    const label = x.state === 'ready' ? (date ? `最新消息 ${date}` : '已连上')
      : x.state === 'behind' ? (date ? `有一阵没同步 · 最新消息 ${date}` : '有一阵没更新了')
      : x.state === 'not_loaded' ? '没加载' : '不知道'
    const name = x.kind === 'wechat_history' ? '微信聊天记录' : x.kind === 'knowledge' ? '知识库' : (x.label || x.name)
    return { id: x.id, name, dot: DOT[x.state] ?? /** @type {Dot} */ ('unknown'), label }
  })
  // 「CC 现在怎么样」(2026-10-06):能力四态 —— 要你动手的排第一,退路(凑合着用)其次,没开的不算问题。
  const capabilities = (s.capabilities ?? []).map(c => ({ id: c.id, needsYou: c.state === 'needs_you', name: c.name, dot: CAP_DOT[c.state] ?? /** @type {Dot} */ ('unknown'), label: c.reason, action: c.action && (c.state !== 'ok' || c.action.run === HOOKS_RUN) ? c.action : null }))
  const needsYou = (s.capabilities ?? []).filter(c => c.state === 'needs_you').length
  const fallback = (s.capabilities ?? []).filter(c => c.state === 'fallback').length
  const offline = s.computers.filter(c => !c.online).length
  const worst = SEVERITY.find(d => sources.some(x => x.dot === d) || (d === 'bad' && offline > 0)) ?? 'unknown'
  const count = sources.filter(x => x.dot === worst).length
  const badSources = sources.filter(x => x.dot === 'bad').length
  const capWorst = needsYou ? 'bad' : fallback && worst !== 'bad' ? 'warn' : null
  const text = needsYou ? `${needsYou} 个连接问题`
    : capWorst === 'warn' ? `${fallback} 项在凑合着用`
    : worst === 'bad' ? (badSources === 0 ? `${offline} 台电脑不在线` : `${badSources} 项没加载`)
    : worst === 'warn' ? `${count} 项有点旧`
    : worst === 'ok' ? '都连着'
    : s.starting === true ? '电脑还在启动，暂时不知道' : '暂时不知道连接情况'
  const computers = s.computers.map(c => ({
    id: c.id, label: c.label, dot: /** @type {Dot} */ (c.online ? 'ok' : 'bad'),
    detail: !c.online ? '不在线' : opts.stale ? '上次连上时在线' : c.since === null ? '在线' : `在线 · 自 ${shortDate(c.since)}`,
  }))
  const view = {
    headline: { dot: /** @type {Dot} */ (capWorst ?? worst), text },
    capabilities, sources, computers,
    recent: s.recent.map(r => ({ matterId: r.matterId, title: r.title, when: shortDate(r.at) })),
    outputs: s.outputs.map(o => ({ matterId: o.matterId, name: o.name, when: shortDate(o.at) })),
  }
  if (!opts.stale) return view
  const grey = /** @type {Dot} */ ('unknown')
  return {
    ...view,
    headline: { dot: grey, text: '连接情况暂时未更新' },
    capabilities: view.capabilities.map(x => ({ ...x, dot: grey })),
    sources: view.sources.map(x => ({ ...x, dot: grey })),
    computers: view.computers.map(x => ({ ...x, dot: grey })),
  }
}

const REMOTE_PREFIX = 'hand:'
/** @param {string} id 配对过的远程电脑(CC Hand)在 /v1/connections 里的 id 是 `hand:<编号>`;家里这台是 home。 */
const isRemoteComputer = id => id.startsWith(REMOTE_PREFIX)

/**
 * 概览里「电脑」那几行(PAI 多机,2026-12):
 *   - 只有一台(或没有)⇒ 和以前一模一样:「家里的电脑 · 名字 · 在线」,不加点;
 *   - 不止一台(家里这台 + 配对过的算力电脑 hand:<id>)⇒ 家里的排第一,每台各带一个在线 / 不在线的点,
 *     远程那几台标「算力电脑」,没起名字的照写编号。stale ⇒ 点变灰、状态只说「上次所知」(不冒充在线)。
 * @param {Array<{id:string,label:string,dot:Dot,detail:string}>} computers connectionsView 的 computers
 * @param {{stale?:boolean}} [opts]
 * @returns {Array<{id:string,kind:string,name:string,state:string,dot:Dot|null,remote:boolean}>}
 */
export function computerRows(computers, opts = {}) {
  const multi = computers.length > 1
  const ordered = multi ? [...computers.filter(c => !isRemoteComputer(c.id)), ...computers.filter(c => isRemoteComputer(c.id))] : computers
  return ordered.map(c => {
    const remote = multi && isRemoteComputer(c.id)
    return {
      id: c.id,
      kind: remote ? '算力电脑' : '家里的电脑',
      name: c.label || (isRemoteComputer(c.id) ? c.id.slice(REMOTE_PREFIX.length) : ''),
      state: opts.stale ? '上次所知' : c.dot === 'ok' ? '在线' : '不在线',
      dot: multi ? (opts.stale ? /** @type {Dot} */ ('unknown') : c.dot) : null,
      remote,
    }
  })
}

/** @param {string} tag @param {string} [cls] @param {string} [text] */
function el(tag, cls, text) {
  const n = document.createElement(tag)
  if (cls) n.className = cls
  if (text !== undefined) n.textContent = text
  return n
}
/** @param {Dot} d */
const dot = d => { const n = el('span', `dot ${d}`); n.setAttribute('aria-hidden', 'true'); return n }

/** @param {string} title @param {HTMLElement[]} rows */
function section(title, rows) {
  const s = el('section', 'nc-section')
  if (title) s.append(el('h3', 'nc-section-title', title))
  const ul = el('ul', 'nc-list')
  ul.append(...rows)
  s.append(ul)
  return s
}
/** @param {string} cls @param {Dot|null} d @param {string} name @param {string} detail */
function row(cls, d, name, detail) {
  const li = el('li', `nc-row ${cls}`)
  if (d) li.append(dot(d))
  li.append(el('span', 'nc-name', name), el('span', 'nc-detail', detail))
  return li
}

/** @param {string} cls @param {string} label */
function disclosure(cls, label) {
  const details = el('details', cls)
  const summary = el('summary', 'b3-disclosure')
  const chevron = el('span', 'b3-disclosure-chevron')
  chevron.setAttribute('aria-hidden', 'true')
  summary.dataset.connectionFocus = cls
  summary.append(el('span', 'b3-disclosure-label', label), chevron)
  details.append(summary)
  return details
}

/** @param {string} cls @param {string} label @param {string} text @param {HTMLElement} [action] */
function overviewRow(cls, label, text, action) {
  const n = el('div', `nc-overview-row ${cls}`)
  const value = el('span', 'nc-value', text)
  value.title = text
  n.append(el('span', 'nc-overview-label', label), value)
  if (action) n.append(action)
  return n
}

/** @param {NonNullable<Connections['subscriptionUsage']>[number]} usage @param {number} now */
function usageRow(usage, now) {
  const li = el('li', 'nc-row nc-usage')
  li.append(el('span', 'nc-name', usage.displayName))
  for (const window of usage.windows) {
    const { label, percent, warning } = usageWindowDisplay(window, now)
    const line = el('div', 'nc-usage-window')
    const track = el('div', 'nc-usage-track')
    const fill = el('span', warning ? 'nc-usage-fill warn' : 'nc-usage-fill')
    track.setAttribute('aria-hidden', 'true')
    fill.style.width = `${percent}%`
    track.append(fill)
    line.append(el('span', 'nc-detail', label), track)
    li.append(line)
  }
  return li
}

/**
 * @param {{host:HTMLElement, call:(method:'GET'|'POST', path:string, body?:Record<string, unknown>)=>Promise<unknown>, now?:()=>number, openUrl?:(url:string)=>void, openPlace?:(capabilityId:string, where:string)=>boolean, statusLine?:()=>string, openModel?:(provider:string)=>void, modelName?:(provider:string, model:string)=>string}} o
 *   openPlace:能把人带到那个地方 ⇒ 带过去并返回 true;认不出 ⇒ false(这一行照旧只写提示)。
 */
export function mountNowConnections({ host, call, now = () => Date.now(), openUrl, openPlace, statusLine, openModel, modelName }) {
  // 「接上」/「修复」的确认状态放在浮层外面:30 秒一次的刷新整块重画,也不会把「确认中」冲掉。
  const hooks = makeHooksAction({ call, rerender: () => render(), onDone: () => { void refresh() } })
  const butlerHost = el('section')
  const butler = mountButlerStatus({ host: butlerHost, call })
  const checkup = disclosure('nc-checkup', '体检')
  checkup.append(butlerHost)
  const needsAttention = disclosure('nc-needs-you', '')
  const attentionLabel = needsAttention.querySelector('.b3-disclosure-label')
  const attentionBody = el('div')
  needsAttention.append(attentionBody)
  const diagnostics = disclosure('nc-diagnostics', '连接详情')
  const diagnosticsBody = el('div', 'nc-diagnostics-body')
  diagnostics.append(diagnosticsBody)
  /** @type {Connections|null} */ let data = null
  /** @type {number|null} */ let fetchedAt = null
  let failed = false
  let aging = false // 浮层重新打开、上次拉取已超过 30 秒:新结果回来前只当「上次所知」
  let ticket = 0

  function render() {
    const focused = document.activeElement
    const focusKey = focused instanceof HTMLElement && host.contains(focused)
      ? focused.dataset.connectionFocus ?? (focused.dataset.checkup ? `checkup:${focused.dataset.checkup}` : undefined)
      : undefined
    const detailsOpen = host.querySelector('.hooks-detail[open]') !== null
    const stale = (failed || aging) && data !== null
    const v = data ? connectionsView(data, { stale }) : null
    const head = el('p', 'nc-headline')
    head.append(dot(v ? v.headline.dot : 'unknown'), el('span', 'nc-headline-text', v ? v.headline.text : '暂时不知道连接情况'))
    const status = statusLine?.().replace(/。$/, '') || 'CC 的连接'
    const atHome = el('h2', 'nc-title', status)
    atHome.title = status
    /** @type {HTMLElement[]} */
    const parts = [atHome]
    if (!v) parts.push(head)
    if (stale && fetchedAt !== null) {
      const d = new Date(fetchedAt)
      const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`
      parts.push(el('p', 'nc-stale', failed ? `现在读不到连接情况，下面是 ${hm} 时的情况` : `正在更新，下面是 ${hm} 时的情况`))
    }
    if (v) {
      const needsYou = v.capabilities.some(x => x.needsYou) && !stale
      if (attentionLabel) attentionLabel.textContent = v.headline.text
      if (needsYou) parts.push(needsAttention)
      else if (host.contains(needsAttention) && needsAttention.hasAttribute('open')) diagnostics.setAttribute('open', '')
      for (const computer of computerRows(v.computers, { stale })) {
        const online = el('span', 'nc-detail', computer.state)
        const line = overviewRow(computer.remote ? 'nc-computer nc-computer-remote' : 'nc-computer', computer.kind, computer.name, online)
        if (computer.dot) {
          line.dataset.computerId = computer.id
          line.querySelector('.nc-value')?.before(dot(computer.dot))
        }
        parts.push(line)
      }
      const brain = data?.brain
      if (brain) {
        const model = stale ? '上次所知' : brain.model ? modelName?.(brain.provider, brain.model) ?? brain.model
          : brain.provider === 'claude' ? `${brain.name} 默认模型` : '型号待确认'
        const change = el('button', 'nc-link', '换')
        change.setAttribute('type', 'button')
        change.setAttribute('aria-label', '换模型')
        change.dataset.connectionFocus = 'model'
        change.addEventListener('click', ev => { ev.stopPropagation(); openModel?.(brain.provider) })
        parts.push(overviewRow('nc-brain', '大脑', brain.model || brain.provider !== 'claude' || stale ? `${brain.name} · ${model}` : model, openModel ? change : undefined))
      }
      parts.push(checkup)
      parts.push(diagnostics)
      const diagnosticParts = needsYou ? [] : [head]
      /** @param {typeof v.capabilities[number]} x */
      const capabilityRow = x => {
        const li = row('nc-capability', x.dot, x.name, x.label)
        // 能当场打开的(系统设置)给按钮;别的动作在桌面别处做,写成一句提示。
        if (x.action?.run === HOOKS_RUN && !stale) li.append(hooks.node(x.action.label))
        else if (x.action?.url && openUrl) { const b = el('button', 'nc-action', x.action.label); b.setAttribute('type', 'button'); b.addEventListener('click', () => openUrl(/** @type {string} */ (x.action?.url))); li.append(b) }
        else if (x.action && openPlace && (x.action.where === 'desktop' || x.action.where === 'settings')) {
          const b = el('button', 'nc-action', x.action.label); b.setAttribute('type', 'button')
          const where = x.action.where
          b.addEventListener('click', ev => { ev.stopPropagation(); if (!openPlace(x.id, where)) b.replaceWith(el('span', 'nc-action-hint', b.textContent ?? '')) })
          li.append(b)
        }
        else if (x.action) li.append(el('span', 'nc-action-hint', x.action.label))
        for (const control of li.querySelectorAll('button, summary')) {
          if (control instanceof HTMLElement) control.dataset.connectionFocus = `${x.id}:${control.textContent}`
        }
        if (detailsOpen) li.querySelector('.hooks-detail')?.setAttribute('open', '')
        return li
      }
      attentionBody.replaceChildren(...(needsYou ? [section('', v.capabilities.filter(x => x.needsYou).map(capabilityRow))] : []))
      const rows = v.capabilities.filter(x => !needsYou || !x.needsYou).map(capabilityRow)
      for (const usage of data?.subscriptionUsage ?? []) {
        if (usage.windows.length) rows.push(usageRow(usage, now()))
      }
      if (rows.length) diagnosticParts.push(section('CC 现在怎么样', rows))
      if (v.sources.length) diagnosticParts.push(section('来源', v.sources.map(x => row('nc-source', x.dot, x.name, x.label))))
      if (v.recent.length) diagnosticParts.push(section('最近在做', v.recent.map(x => row('nc-recent', null, x.title, x.when))))
      if (v.outputs.length) diagnosticParts.push(section('成果', v.outputs.map(x => row('nc-output', null, x.name, x.when))))
      diagnosticsBody.replaceChildren(...diagnosticParts)
    }
    host.replaceChildren(...parts)
    if (focusKey && document.activeElement !== focused) {
      const control = [...host.querySelectorAll('[data-connection-focus], [data-checkup]')].find(node =>
        node instanceof HTMLElement && (node.dataset.connectionFocus ?? `checkup:${node.dataset.checkup}`) === focusKey)
      if (control instanceof HTMLElement) control.focus({ preventScroll: true })
      else if (focusKey === 'nc-needs-you') diagnostics.querySelector('summary')?.focus({ preventScroll: true })
    }
  }

  async function refresh(refreshUsage = false) {
    void butler.refresh()
    const mine = ++ticket
    try {
      const r = /** @type {Connections} */ (await v1(call, V1.connections.get, refreshUsage ? { query: { usage: 'refresh' } } : undefined))
      if (mine !== ticket) return
      if (!r || !Array.isArray(r.sources) || !Array.isArray(r.computers)) throw new Error('invalid_connections')
      data = { ...r, recent: Array.isArray(r.recent) ? r.recent : [], outputs: Array.isArray(r.outputs) ? r.outputs : [] }
      fetchedAt = now()
      failed = false
      aging = false
    } catch {
      if (mine !== ticket) return
      failed = true
    }
    render()
  }

  /** 浮层打开时调:上次拉取超过 30 秒 ⇒ 先压灰再拉(终审 M2:别让上次的绿冒充现在)。 */
  function open() {
    if (data !== null && fetchedAt !== null && now() - fetchedAt > STALE_AFTER_MS) { aging = true; render() }
    return refresh(true)
  }

  render()
  return { refresh, open, destroy: () => butler.destroy() }
}
