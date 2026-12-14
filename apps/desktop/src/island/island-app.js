// @ts-check
/// <reference lib="dom" />
// island-app.js — 小岛的胶水:把订到的终端会话按 island-model.js 的规则画出来,接鼠标进出、最前面的 app、点一行。
// 设计稿 docs/superpowers/specs/2026-12-14-island-design.md。
//
// 这里不定规则(谁在等、数字是几、哪一问算看过都在 model 里),也不碰宿主的细节(island-host.js)。
// 时钟、定时器、存储都是传进来的,测试里换成假的。
import {
  CUE_HEIGHT, CUE_WIDTH, EMPTY_HEIGHT, FOOTER_HEIGHT, GROUP_LABEL_HEIGHT, NOTE_HEIGHT, PANEL_WIDTH, QUIET_MS, ROW_HEIGHT, WING_CALM, WING_COUNT,
  askKey, collapsedView, cueDurationMs, cueFor, cueText, frontAcks, groupSessions, isRemote, panelHeight, pruneAcks, windowSize,
} from './island-model.js'
import { barLabel, countHtml, panelHtml } from './island-view.js'
import { DEFAULT_LAYOUT } from './island-host.js'

/** @typedef {import('./island-model.js').IslandSession} IslandSession */
/** @typedef {import('./island-model.js').IslandCue} IslandCue */
/** @typedef {import('./island-host.js').IslandHost} IslandHost */
/** @typedef {{ ok?: boolean, method?: string, reason?: string } | null | undefined} FocusResult */

/** 鼠标移开多久收起。 */
export const COLLAPSE_DELAY_MS = 600
/** 展开着的时候多久重画一次(「2 分钟」那一格要走)。 */
const TICK_MS = 30_000
const QUIET_KEY = 'tendhearth.island.quiet-until'
const EMPTY_GROUPS = Object.freeze({ waiting: [], running: [], done: [] })

/** 跳不过去时那一行底下写什么(和桌面「到终端」按钮同一套话)。 @param {FocusResult} result */
function focusFailure(result) {
  if (result?.ok) return ''
  if (result?.reason === 'automation_denied') return '请在系统设置的「自动化」里允许 CC 控制终端'
  if (result?.reason === 'other_machine') return '这条会话在另一台电脑上'
  if (result?.reason === 'not_found' || result?.method === 'none') return '找不到那个窗口了'
  return '暂时打不开终端,请重试'
}

/**
 * @param {{
 *   root: HTMLElement,
 *   feed: { subscribe: (cb: (rows: IslandSession[] | null) => void) => () => void, start: () => void, stop: () => void },
 *   host: IslandHost,
 *   focus: (sessionId: string) => Promise<FocusResult>,
 *   now?: () => number,
 *   storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null,
 *   setTimer?: (fn: () => void, ms: number) => unknown,
 *   clearTimer?: (id: any) => void,
 * }} deps
 */
export function mountIsland({ root, feed, host, focus, now = () => Date.now(), storage = null, setTimer = setTimeout, clearTimer = clearTimeout }) {
  root.innerHTML = '<div class="island-bar" id="island-bar" role="status">'
    + '<span class="island-wing island-wing-left"><span class="island-dot" aria-hidden="true"></span></span>'
    + '<span class="island-notch" aria-hidden="true"></span>'
    + '<span class="island-wing island-wing-right" id="island-count"></span>'
    + '</div>'
    + '<p class="island-cue" id="island-cue" aria-live="polite" hidden></p>'
    + '<section class="island-panel" id="island-panel" aria-label="终端会话" hidden><div class="island-panel-body"></div></section>'
  const bar = /** @type {HTMLElement} */ (root.querySelector('#island-bar'))
  const countEl = /** @type {HTMLElement} */ (root.querySelector('#island-count'))
  const cueEl = /** @type {HTMLElement} */ (root.querySelector('#island-cue'))
  const panel = /** @type {HTMLElement} */ (root.querySelector('#island-panel'))
  // 列表每次重画都换掉里面的元素;外面这一层不换,展开时那一小段动画挂在它身上,才不会每重画一次就再动一下。
  const panelBody = /** @type {HTMLElement} */ (panel.querySelector('.island-panel-body'))

  /** undefined = 还没拿到过;null = 联系不上。 @type {IslandSession[] | null | undefined} */ let rows
  /** 提示的基线:上一份。刚打开、断线刚恢复 ⇒ null(不补报)。 @type {IslandSession[] | null} */ let prev = null
  /** @type {Set<string>} */ let acked = new Set()
  /** @type {import('./island-model.js').IslandFront | null} */ let front = null
  /** @type {import('./island-host.js').IslandLayout} */ let layout = { ...DEFAULT_LAYOUT }
  let expanded = false
  // 点一行跳走以后鼠标多半还停在小岛上:先收起,等它离开过一次再认「移上来」。
  let waitForLeave = false
  /** @type {IslandCue | null} */ let cue = null
  /** @type {Map<string, string>} */ const notes = new Map()
  /** @type {unknown} */ let cueTimer = null
  /** @type {unknown} */ let collapseTimer = null
  /** @type {unknown} */ let ackTimer = null
  /** @type {unknown} */ let tickTimer = null
  let lastSize = ''
  // 宿主说了刘海多宽、顶上那一条多高以后才报大小:真窗口是头一次报大小才露面的,拿默认的数先露一下再改会闪。
  let layoutKnown = false
  /** 鼠标在小岛窗口里的位置(宿主报的);不在上面 ⇒ null。 @type {import('./island-host.js').IslandPoint | null} */ let pointerAt = null
  /** @type {Element | null} */ let hovered = null
  /** 这台电脑上哪几家的额度快用完了(宿主读的)。每展开一次读一次,收起时不读。 @type {string[]} */ let quota = []
  let quotaAsked = 0
  let quietUntil = 0
  try { quietUntil = Number(storage?.getItem(QUIET_KEY)) || 0 } catch { /* 读不到就当没安静过 */ }

  const groupsNow = () => (rows ? groupSessions(rows, now()) : null)
  const isQuiet = () => quietUntil > now()

  // 鼠标底下能点的那一样(一行、或者页脚的按钮)加底色。小岛不是键盘窗口,网页自己的 :hover 不会动,
  // 所以按宿主报的位置自己找;列表每次重画都是新的元素,画完要重新找一遍。
  function applyHover() {
    const doc = root.ownerDocument
    let next = null
    if (pointerAt && expanded && typeof doc.elementFromPoint === 'function') {
      const box = root.getBoundingClientRect()
      next = doc.elementFromPoint(box.left + pointerAt.x, box.top + pointerAt.y)?.closest('.island-row-main, .island-quiet') ?? null
    }
    if (next === hovered) return
    hovered?.removeAttribute('data-hover')
    next?.setAttribute('data-hover', 'true')
    hovered = next
  }

  function render() {
    const groups = groupsNow()
    const view = collapsedView(rows === undefined ? EMPTY_GROUPS : groups, acked)
    const wing = view.count ? WING_COUNT : WING_CALM
    const showCue = !!cue && !expanded
    root.dataset.tone = view.tone
    root.dataset.expanded = String(expanded)
    root.dataset.cue = String(showCue)
    bar.setAttribute('aria-label', barLabel(view))
    countEl.innerHTML = countHtml(view, groups?.waiting ?? [])
    cueEl.hidden = !showCue
    cueEl.textContent = cue ? cueText(cue) : ''
    cueEl.dataset.kind = cue?.kind ?? ''
    panel.hidden = !expanded
    panelBody.innerHTML = expanded ? panelHtml(rows === undefined ? EMPTY_GROUPS : groups, { acked, notes, now: now(), quiet: isQuiet(), quota }) : ''
    const height = expanded ? panelHeight(rows === undefined ? EMPTY_GROUPS : groups, notes.size) : 0
    const size = windowSize({ notchWidth: layout.notchWidth, barHeight: layout.barHeight, wing, expanded, cue: showCue, panel: height })
    const vars = {
      '--island-notch': layout.notchWidth, '--island-bar': layout.barHeight, '--island-wing': wing, '--island-panel': height,
      '--island-panel-width': PANEL_WIDTH, '--island-cue-width': CUE_WIDTH, '--island-cue': CUE_HEIGHT, '--island-row': ROW_HEIGHT,
      '--island-group': GROUP_LABEL_HEIGHT, '--island-footer': FOOTER_HEIGHT, '--island-note': NOTE_HEIGHT, '--island-empty': EMPTY_HEIGHT,
    }
    for (const [name, value] of Object.entries(vars)) root.style.setProperty(name, `${value}px`)
    const key = `${size.width}x${size.height}`
    if (layoutKnown && key !== lastSize) { lastSize = key; host.setSize(size) }
    applyHover()
  }

  function clearCue() {
    if (cueTimer !== null) { clearTimer(cueTimer); cueTimer = null }
    cue = null
  }

  /** @param {IslandCue} next */
  function showCue(next) {
    clearCue()
    cue = next
    cueTimer = setTimer(() => { cueTimer = null; cue = null; render() }, cueDurationMs(next))
  }

  /** 最前面的 app 是会话所在的终端、待满了 ⇒ 那一问算看过;还没到点的,到点再来看一次。 */
  function checkFrontAcks() {
    if (ackTimer !== null) { clearTimer(ackTimer); ackTimer = null }
    const groups = groupsNow()
    if (!groups) return false
    const result = frontAcks(groups.waiting, acked, front, now())
    for (const key of result.acked) acked.add(key)
    if (result.nextAt !== null) ackTimer = setTimer(() => { ackTimer = null; if (checkFrontAcks()) render() }, Math.max(0, result.nextAt - now()))
    return result.acked.length > 0
  }

  /** 展开时问一次宿主。回来得晚的旧答案不算数(又展开过一次了);读不到就是没有。 */
  function refreshQuota() {
    const asked = ++quotaAsked
    void Promise.resolve().then(() => host.quota()).catch(() => []).then(next => {
      if (asked !== quotaAsked) return
      const list = Array.isArray(next) ? next : []
      if (list.join('\n') === quota.join('\n')) return
      quota = list
      if (expanded) render()
    })
  }

  /** @param {boolean} next */
  function setExpanded(next) {
    if (collapseTimer !== null) { clearTimer(collapseTimer); collapseTimer = null }
    if (expanded === next) return
    expanded = next
    if (tickTimer !== null) { clearTimer(tickTimer); tickTimer = null }
    if (expanded) {
      const tick = () => { tickTimer = setTimer(() => { render(); tick() }, TICK_MS) }
      tick()
      refreshQuota()
    } else {
      notes.clear()
    }
    render()
  }

  /** @param {string} sessionId */
  async function jump(sessionId) {
    const row = rows?.find(candidate => candidate.session_id === sessionId)
    if (!row) return
    // 点了这一行就是去看了:不管跳没跳成,这一问不再把数字点亮。
    const key = askKey(row)
    if (key) acked.add(key)
    if (isRemote(row)) { notes.set(sessionId, `这条会话在另一台电脑上${row.machine ? `(${row.machine})` : ''}`); render(); return }
    if (!row.can_focus) { notes.set(sessionId, '这条会话没报过它在哪个终端,跳不过去'); render(); return }
    notes.set(sessionId, '正在找终端…')
    render()
    /** @type {FocusResult} */ let result = null
    try { result = await focus(sessionId) } catch { result = null }
    const failure = focusFailure(result)
    if (failure) { notes.set(sessionId, failure); render(); return }
    notes.delete(sessionId)
    waitForLeave = true
    setExpanded(false)
    render()
  }

  function toggleQuiet() {
    quietUntil = isQuiet() ? 0 : now() + QUIET_MS
    try { if (quietUntil) storage?.setItem(QUIET_KEY, String(quietUntil)); else storage?.removeItem(QUIET_KEY) } catch { /* 记不住就只管这一次 */ }
    if (quietUntil) clearCue()
    render()
  }

  panel.addEventListener('click', event => {
    const target = event.target instanceof Element ? event.target : null
    if (target?.closest('[data-action="quiet"]')) { toggleQuiet(); return }
    const sessionId = target?.closest('[data-session]')?.getAttribute('data-session')
    if (sessionId) void jump(sessionId)
  })

  const unsubscribe = feed.subscribe(next => {
    if (next === null) {
      rows = null; prev = null
      clearCue(); notes.clear()
      if (ackTimer !== null) { clearTimer(ackTimer); ackTimer = null }
      render()
      return
    }
    const fresh = isQuiet() ? null : cueFor(prev, next, now())
    rows = next; prev = next
    acked = pruneAcks(acked, groupSessions(next, now()).waiting)
    if (fresh) showCue(fresh)
    checkFrontAcks()
    render()
  })

  void host.connect({
    onPointer(inside, at) {
      pointerAt = inside ? at ?? null : null
      if (!inside) {
        waitForLeave = false
        if (expanded && collapseTimer === null) collapseTimer = setTimer(() => { collapseTimer = null; setExpanded(false) }, COLLAPSE_DELAY_MS)
        applyHover()
        return
      }
      if (collapseTimer !== null) { clearTimer(collapseTimer); collapseTimer = null }
      if (!waitForLeave) setExpanded(true)
      applyHover()
    },
    onFrontmost(bundleId) {
      if (front?.bundleId === bundleId) return
      front = { bundleId, since: now() }
      if (checkFrontAcks()) render()
    },
    onLayout(next) { layout = next; layoutKnown = true; render() },
  }).catch(err => console.warn('island host connect failed', err))

  render()
  feed.start()

  return {
    destroy() {
      unsubscribe()
      feed.stop()
      for (const timer of [cueTimer, collapseTimer, ackTimer, tickTimer]) if (timer !== null) clearTimer(timer)
      cueTimer = collapseTimer = ackTimer = tickTimer = null
    },
  }
}
