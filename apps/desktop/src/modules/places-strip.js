// @ts-check
/// <reference lib="dom" />
// places-strip.js —— 正面上半:「现在」。一个地方(项目)一行,位置由主人定,不按状态重排
// (设计稿 docs/superpowers/specs/2026-11-18-cc-two-sides-design.md §3)。
//
// 一行三样:名字、一句现状、时间。不给状态起名字,只用三样人人会读的:
//   圆点 = 它在等你;没看过的那一句用墨色,看过后用次墨色;时间「现在」= 在干。
// 等你批准的,窄窗在行上答,宽窗在置顶卡片答;「去回答」打开那一件。
// 点待定行直达原请求，其他行打开这个地方。
import {V1,v1} from '../daemon-client.js'
import {escapeHtml, showToast} from '../view.js'
import {deskSituation, deskSpeakerHtml, waitingOfflineNoteHtml} from './desk-page.js'
import {DESK_EXPANDED_RAIL_QUERY} from './desk-layout.js'
import {focusTerminalFromButton, terminalFocusHtml, updateTerminalFocus} from './terminal-waiting.js'
import {permissionCwd} from '../generated/permission-display.js'
import {renderCompactPermissionOperation, renderPermissionText} from './permission-operation.js'

/** @typedef {import('../../../../packages/protocol/src/places').PlaceT} Place */

const MIN = 60_000
const WEEK_MS = 7 * 24 * 60 * MIN
const WEEK = ['周日','周一','周二','周三','周四','周五','周六']

/** 时间:在干 = 现在;一小时内按分钟;今天按钟点;昨天;一周内按星期;更早按日子。
 * @param {Pick<Place,'moving'|'updatedAt'|'progress'>} place @param {number} now */
export function placeTime(place, now) {
  if (place.progress ? place.progress.state === 'working' : place.moving) return '现在'
  const at = place.progress?.at ?? place.updatedAt
  if (at == null) return ''
  const d = now - at
  if (d < MIN) return '刚刚'
  if (d < 60 * MIN) return `${Math.floor(d / MIN)} 分钟前`
  const a = new Date(at), n = new Date(now)
  const day = (/** @type {Date} */ x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime()
  const days = Math.round((day(n) - day(a)) / 86_400_000)
  if (days === 0) return `${String(a.getHours()).padStart(2,'0')}:${String(a.getMinutes()).padStart(2,'0')}`
  if (days === 1) return '昨天'
  if (days < 7) return WEEK[a.getDay()] ?? ''
  return `${a.getMonth() + 1} 月 ${a.getDate()} 日`
}

/** 现状那一句:原料是 daemon 给的 line,按状态补一点人话(不用状态词)。 @param {Place} place */
export function placeLine(place) {
  const line = place.line?.trim() ?? ''
  if (!line) return place.opensTopic ? '还没有可核实的进展，打开话题看记录' : ''
  // 坐回来:你上次看过这一行以后,除了这一句,还有几件也动过。
  const other = place.progress?.other
  const n = (place.alsoChanged ?? 0) - Number(!!other)
  const also = n > 0 ? `,另有 ${n} 件也动过` : ''
  if (place.waiting) return line + also
  const g = place.progress
  if (g) {
    const lead = place.opensTopic ? `${g.summary} · ${line}，${g.next}` : `${g.summary}，${g.next} · ${line}`
    return lead + (other ? `。${other.line}（${other.summary}）` : '') + also
  }
  if (place.status === 'working') return (line.endsWith('…') ? line : `${line}…`) + also
  if (place.status === 'failed') return `${line}(没做成)${also}`
  if (place.status === 'stopped') return `${line}(停了)${also}`
  return line + also
}

/** @param {Place} p @param {boolean} needsFullView */
function askHtml(p, needsFullView) {
  const w = p.waiting
  if (!w) return ''
  const more = w.count > 1 ? `<small>还有 ${w.count - 1} 件</small>` : ''
  const open = `<button type="button" class="place-allow" data-place-open>${needsFullView ? '打开看全再定' : '去回答'}</button>`
  if (w.kind === 'permission' && w.matterId && w.requestId) {
    const allow = '<button type="button" class="place-allow" data-place-decision="allow">允许这一步</button>'
    const openWhenClipped = !needsFullView
      ? '<button type="button" class="place-allow" data-place-open data-place-open-if-clipped hidden>打开看全再定</button>' : ''
    return `<div class="place-ask"><button type="button" data-place-decision="deny">先不做</button>${needsFullView ? open : allow}${openWhenClipped}${more}</div>`
  }
  return `<div class="place-ask">${open}${more}</div>`
}

/** 话题当骨架 3c:拿不准的归属问一下;文案和选项都是 daemon 给的。第一个选项是推荐的那个。 @param {Place} p */
function questionHtml(p) {
  const q = p.question
  if (!q) return ''
  const buttons = q.choices.map((c, i) =>
    `<button type="button"${i === 0 ? ' class="place-allow"' : ''} data-place-answer="${escapeHtml(c.answer)}">${escapeHtml(c.label)}</button>`).join('')
  return `<div class="place-ask place-question" role="group" aria-label="${escapeHtml(q.text)}" data-question-id="${q.id}"><span class="place-question-text">${escapeHtml(q.text)}</span>${buttons}</div>`
}

/** @param {Element|null} card */
function operationClipped(card) {
  return [...(card?.querySelectorAll('[data-approval-fit]') ?? [])].some(part => part.scrollWidth > part.clientWidth)
}

/** @param {Place} place @param {string|null} selected @param {number} now */
function isQuiet(place, selected, now) {
  return place.key !== selected && !place.progress?.blocked && !place.waiting && !place.question && !place.unseen && !place.alsoChanged && !place.moving
    && (place.updatedAt == null || now - place.updatedAt >= WEEK_MS)
}

/** @param {Place} place */
function currentRecap(place) {
  const g = place.progress, recap = place.recap
  if (place.waiting || !recap) return
  if (!g) return recap
  if (!g.blocked && (g.state === 'reported' || g.state === 'ended') && g.target.kind === 'terminal'
      && recap.sessionId === g.target.id && recap.at >= g.at) return recap
}

/** @param {Place} place */
function recapSession(place) {
  const id = currentRecap(place)?.sessionId
  return id && place.sessions?.some(session => session.sessionId === id) ? id : null
}

/** @param {Place[]} places @param {{selected:string|null,stale:boolean,now:number,popover?:boolean,recapDates?:boolean}} o */
export function renderPlacesHtml(places, { selected, stale, now, popover = true, recapDates = false }) {
  const notice = stale ? '<p class="places-stale" role="status">暂时读不到任务列表，下面是上一次的样子</p>' : ''
  if (!places.length) return `${notice}<p class="places-empty">交代给 CC 的事，会按项目一行一行排在这里。</p>`
  const rows = places.map((p, i) => {
    const quiet = isQuiet(p, selected, now)
    const recap = currentRecap(p)
    const line = recap ? (p.progress ? `${p.progress.next} · ` : '') + recap.text : placeLine(p)
    const time = recap && recapDates ? placeTime({ moving: false, updatedAt: recap.at }, now) : placeTime(p, now)
    const sourceId = recap && recapDates && !stale ? recapSession(p) : null
    const shown = p.progress?.target
    const destination = shown ? ` data-place-destination="${escapeHtml(`${shown.kind}:${shown.id}`)}"` : ''
    const actionsId = `place-actions-${i}`
    const control = popover ? `popovertarget="${actionsId}"` : `aria-controls="${actionsId}" aria-expanded="false"`
    return `<li class="place" data-place-key="${escapeHtml(p.key)}" data-quiet="${quiet}" data-waiting="${!!p.waiting}" data-unseen="${p.unseen}" data-moving="${p.moving}"${p.status === 'working' ? ' data-working' : ''} data-selected="${p.key === selected}">
      <button type="button" class="place-row"${destination} aria-pressed="${p.key === selected}">
        <span class="place-dot" aria-hidden="true"></span>
        <span class="place-name">${escapeHtml(p.name)}</span>
        <span class="place-line"${recap ? ` data-recap-source="${recap.source === 'cc' ? 'cc' : 'claude'}"` : ''}>${escapeHtml(line)}</span>
        <span class="place-time"${sourceId ? ' aria-hidden="true"' : ''}>${escapeHtml(time)}</span>
      </button>
      ${sourceId ? `<button class="place-recap-link" type="button" data-place-recap="${escapeHtml(sourceId)}" title="查看这条小结所在的会话" aria-label="${escapeHtml(p.name)}，${escapeHtml(time)}，查看这条小结所在的会话">${escapeHtml(time)}</button>` : ''}
      ${p.formerly ? `<p class="place-formerly">原来叫 ${escapeHtml(p.formerly)}</p>` : ''}
      ${stale ? '' : questionHtml(p)}
      <button class="place-more" type="button" ${control} aria-label="${escapeHtml(p.name)} 的更多操作">⋯</button>
      <div class="place-actions" id="${actionsId}" ${popover ? "popover" : "hidden"}>
        ${i > 0 ? '<button type="button" data-place-move="up">往上挪</button>' : ''}
        ${i < places.length - 1 ? '<button type="button" data-place-move="down">往下挪</button>' : ''}
        <button type="button" data-place-hide>收起这一行</button>
      </div>
    </li>`
  }).join('')
  return `${notice}<ol class="places-list" aria-label="现在">${rows}</ol>`
}

/**
 * @param {{
 *   root: HTMLElement,
 *   call: (method:any, path:string, body?:any, opts?:any) => Promise<any>,
 *   onSelect: (place: Place | null) => void,
 *   onOpenTopic?: (topicId: string) => void,
 *   onOpen: (target: {kind:'matter'|'terminal', id:string, requestId?:string, recapPlaceKey?:string}) => unknown,
 *   onSituation?: (text:string, stale:boolean, idle:boolean) => void,
 *   onPlaceMap?: (enabled: boolean) => void,
 *   onPlaces?: (places: Place[]) => void,
 *   waitingRoot?: HTMLElement,
 *   onCurrent?: (place: Place | null) => void,
 *   now?: () => number,
 *   intervalMs?: number,
 * }} o
 */
export function mountPlacesStrip({ root, call, onSelect, onOpenTopic, onOpen, onPlaces, onPlaceMap, onSituation, waitingRoot, onCurrent, now = Date.now, intervalMs = 3000 }) {
  /** @type {Place[]} */ let places = []
  /** @type {Pick<Place, 'key' | 'name'>[]} */ let hidden = []
  let hiddenOpen = false
  let writingHidden = false
  /** @type {string|null} */ let selected = null
  const recapViewport = root.ownerDocument.defaultView?.matchMedia(DESK_EXPANDED_RAIL_QUERY)
  const supportsPopover = typeof root.showPopover === 'function'
  const openActions = supportsPopover ? '.place-actions:popover-open' : '.place-actions[data-open]'
  let quietOpen = false, waitingOpen = false
  let readEpoch = 0
  let version = '', alive = true, stale = false, acting = false, notified = ''
  /** @type {{mark:string}|undefined} */ let seenAttempt
  /** @type {{key:string,request?:string}|null} */ let inlineWaiting = null
  let waitingMarkup = ''
  /** @type {Map<string,import('./terminal-waiting.js').TerminalRow>} */ let waitingSessions = new Map()
  /** @type {Promise<void>|null} */ let inFlight = null
  const reflectOverflow = () => {
    const moreBelow = root.scrollHeight - root.clientHeight - root.scrollTop > 1
    root.toggleAttribute('data-more-below', moreBelow)
    if (root.parentElement?.classList.contains('places-strip')) root.parentElement.toggleAttribute('data-more-below', moreBelow)
  }
  function reflectWaitingAvailability() {
    const stopped = root.ownerDocument.documentElement.hasAttribute('data-desk-cc-stopped')
    waitingRoot?.querySelectorAll('[data-waiting-offline]').forEach(note => note.toggleAttribute('hidden', !stopped))
    waitingRoot?.querySelectorAll('.place-ask button, .approval-more').forEach(button => {
      button.toggleAttribute('disabled', stopped || (acting && button.hasAttribute('data-place-decision')))
      if (stopped) button.setAttribute('title', 'CC 没在运行')
      else button.removeAttribute('title')
    })
    waitingRoot?.querySelectorAll('[data-place-open-if-clipped]').forEach(open => {
      const card = open.closest('.desk-waiting-card')
      const clipped = operationClipped(card)
      open.toggleAttribute('hidden', !clipped)
      card?.querySelector('[data-place-decision="allow"]')?.toggleAttribute('hidden', clipped)
    })
  }
  function drawWaiting() {
    if (!waitingRoot) return
    // 在一件事的页面里(宽窗口选着一个地方):顶上只留这件事自己的纸条;别的地方的看左栏的圆点和 CC 那一句,不压在正文上面。
    const waiting = places.filter(p => p.waiting && (!selected || selected === p.key) && !(inlineWaiting?.key === p.waiting.itemKey
      && (!inlineWaiting.request || !p.waiting.requestId || p.waiting.requestId === inlineWaiting.request)))
    const more = waiting.length - 2
    const toggle = more > 0 ? `<button class="desk-text-button" type="button" data-waiting-toggle aria-expanded="${waitingOpen}">${waitingOpen ? '收起其余等你定的' : `还有 ${more} 件等你定`}</button>` : ''
    const visibleWaiting = waiting.slice(0, waitingOpen ? waiting.length : 2)
    const cards = visibleWaiting.map(p => {
      const note = p.waiting
      const session = note?.sessionId ? waitingSessions.get(note.sessionId) : undefined
      const cwd = permissionCwd(note?.cwd)
      const operation = note?.display && renderCompactPermissionOperation(note.display, {
        cwd, showSnapshotNotice: note.showSnapshotNotice, hasScriptPreview: note.hasScriptPreview,
      })
      const directory = !operation && cwd ? `<div class="approval-meta" data-approval-fit>在 ${renderPermissionText(cwd)}</div>` : ''
      const needsFullView = note?.hasScriptPreview === true || operation?.needsFullView || (note?.kind === 'permission' && !cwd)
      const question = operation ? note?.summary.split('\n', 1)[0] : note?.summary
      return `<div class="desk-waiting-row">
        ${deskSpeakerHtml('cc')}
        <div class="desk-waiting-card" data-place-key="${escapeHtml(p.key)}" data-item-key="${escapeHtml(note?.itemKey ?? '')}" data-request-id="${escapeHtml(note?.requestId ?? '')}">
          <div class="desk-waiting-label">这件要你定 · ${escapeHtml(p.name)}</div>
          <div class="desk-waiting-question${operation ? ' desk-waiting-question-compact' : ''}">${escapeHtml(question ?? '')}</div>
          ${operation?.html ?? directory}
          ${askHtml(p, !!needsFullView)}
          ${session?.canFocus ? terminalFocusHtml(session.id) : ''}
          ${waitingOfflineNoteHtml}
        </div>
      </div>`
    }).join('')
    waitingRoot.hidden = waiting.length === 0
    if (waitingMarkup !== cards + toggle) {
      waitingMarkup = cards + toggle
      waitingRoot.innerHTML = waitingMarkup
    }
    // Opinions can arrive on a later poll. Keep the card controls mounted.
    waitingRoot.querySelectorAll('.desk-waiting-card').forEach((card, index) => {
      const note = visibleWaiting[index]?.waiting
      const focus = card.querySelector('[data-terminal-focus]')
      if (focus instanceof HTMLButtonElement && note?.sessionId) updateTerminalFocus(focus, waitingSessions.get(note.sessionId)?.host)
      for (const [className, text] of Object.entries({
        'desk-waiting-opinion': note?.ccOpinion && `我只看了这条请求，意见是：${note.ccOpinion}`,
        'desk-waiting-reason': note?.questionReason && `为什么来问你：${note.questionReason}`,
      })) {
        let line = card.querySelector(`.${className}`)
        if (!text) {
          line?.remove()
        } else if (!line) {
          line = card.ownerDocument.createElement('div')
          line.className = className
          line.textContent = text
          if (className === 'desk-waiting-opinion') card.querySelector('.desk-waiting-reason, .place-ask')?.before(line)
          else card.querySelector('.place-ask')?.before(line)
        } else if (line.textContent !== text) {
          line.textContent = text
        }
      }
    })
    reflectWaitingAvailability()
  }

  let redrawPending = false
  const drawRows = () => {
    if (root.querySelector(openActions)) {
      redrawPending = true
      return
    }
    redrawPending = false
    const active = root.ownerDocument.activeElement
    const focused = active?.closest('.place-row, .place-more, .place-recap-link')
    const focusKey = focused?.closest('[data-place-key]')?.getAttribute('data-place-key')
    const at = now()
    root.innerHTML = renderPlacesHtml(places, { selected, stale, now: at, popover: supportsPopover, recapDates: recapViewport?.matches })
    const count = root.querySelectorAll('[data-quiet="true"]').length
    root.toggleAttribute('data-quiet-expanded', quietOpen)
    if (count) root.insertAdjacentHTML('beforeend', `<button class="desk-text-button desk-quiet-toggle" type="button" data-quiet-toggle aria-expanded="${quietOpen}">${quietOpen ? '收起这周没动的' : `这周没动的 ${count} 处`}</button>`)
    if (hidden.length) {
      root.insertAdjacentHTML('beforeend', `<button class="desk-text-button places-hidden-toggle" type="button" data-hidden-toggle aria-expanded="${hiddenOpen}">收起的 ${hidden.length} 处</button>
        <ul class="places-hidden-list" ${hiddenOpen ? '' : 'hidden'}>${hidden.map(({key, name}) =>
          `<li><span>${escapeHtml(name)}</span><button class="desk-text-button" type="button" data-place-restore="${escapeHtml(key)}">放回来</button></li>`).join('')}</ul>`)
    }
    if (focusKey) {
      const row = root.querySelector(`[data-place-key="${CSS.escape(focusKey)}"]`)
      const source = focused?.getAttribute('data-place-recap')
      const selector = source ? `[data-place-recap="${CSS.escape(source)}"]` : focused?.classList.contains('place-more') ? '.place-more' : '.place-row'
      const control = row?.querySelector(selector) ?? row?.querySelector('.place-row')
      control?.closest('button')?.focus({ preventScroll: true })
    }
    reflectOverflow()
  }

  const reportSituation = () => {
    const waitingCount = places.reduce((sum, p) => sum + (p.waiting?.count ?? 0), 0)
    const movingCount = places.reduce((sum, p) => sum + (p.progress?.active ?? Number(p.moving || p.status === 'working')), 0)
    const blocked = places.reduce((sum, p) => sum + (p.progress?.blocked ?? Number(p.status === 'failed')), 0)
    const ready = !!version && !stale
    onSituation?.(ready ? deskSituation(waitingCount, movingCount, blocked) : '', stale, ready && !waitingCount && !movingCount && !blocked)
  }
  const draw = () => {
    drawRows()
    drawWaiting()
    reportSituation()
    onCurrent?.(places.find(p => p.key === selected) ?? null)
  }
  const placeOf = (/** @type {Element|null} */ el) => places.find(p => p.key === el?.closest('[data-place-key]')?.getAttribute('data-place-key'))

  async function refresh() {
    if (!alive || root.ownerDocument.visibilityState !== 'visible') return
    if (!inFlight) inFlight = readPlaces().finally(() => { inFlight = null })
    await inFlight
  }

  async function refreshAfterWrite() {
    ++readEpoch
    await inFlight
    version = ''
    await refresh()
  }

  async function readPlaces() {
    const epoch = readEpoch
    try {
      const data = await v1(call, V1.places.get, undefined, version ? { ifNoneMatch: version } : undefined)
      if (!alive || epoch !== readEpoch) return
      if (data?.notModified) {
        if (stale) { stale = false; draw() }
        else {
          const at = now()
          const list = root.querySelectorAll('.place')
          const needsDraw = places.some((p, i) => {
            const row = list[i]
            if (isQuiet(p, selected, at) && row?.getAttribute('data-quiet') === 'false') return true
            return recapViewport?.matches && p.recap
              && placeTime({ moving: false, updatedAt: p.recap.at }, at) !== row?.querySelector('.place-time')?.textContent
          })
          if (needsDraw) draw()
        }
        return
      }
      if (!Array.isArray(data?.places) || typeof data.version !== 'string') throw Error('invalid_places')
      const changed = data.version !== version || stale
      hidden = data.hidden ?? []
      if (!hidden.length) hiddenOpen = false
      places = data.places; version = data.version; stale = false
      onPlaceMap?.(data.labs?.placeMap === true)
      const current = selected ? places.find(p => p.key === selected) ?? null : null
      if (selected && !current) selected = null
      if (changed) { draw(); onPlaces?.(places) }
      // 只在选中的那个地方变了(换了一个 / 它带的 id 变了 / 它没了)时告诉说话,别每次刷新都重画说话。
      const ids = current ? JSON.stringify([current.key, current.name, current.matterIds, current.messageIds, current.sessionIds]) : ''
      if (ids !== notified) { notified = ids; onSelect(current) }
      // 选着这一行时它又动了:主人正看着,也算看过。
      if (current) markSeen(current)
    } catch { if (alive && epoch === readEpoch && !stale) { stale = true; draw() } }
  }

  /** 主人看了这一行(点开 / 选着时又动了 / 从这一行打开一件):daemon 记下时刻,下次那一句从这以后说起。 @param {Place} place */
  function markSeen(place, opened = false) {
    const mark = `${place.key}@${place.updatedAt ?? ''}`
    // Polls are deduplicated; coming back to an unchanged place is still the owner looking.
    if (mark === seenAttempt?.mark && !opened) return
    const attempt = seenAttempt = { mark }
    void v1(call, V1.places.seen, { body: { key: place.key } }).catch(() => {
      if (seenAttempt === attempt) seenAttempt = undefined
    })
  }

  /** @param {Place|null} place */
  function select(place) {
    // 没有文件夹的话题那一行:点开是话题详情(设计稿 2026-12-20 §5 末条)
    if (place?.opensTopic && onOpenTopic) {
      // 原来选着的那一行不再亮着,说话也不再筛成它
      if (selected) { selected = null; waitingOpen = false; draw(); notified = ''; onSelect(null) }
      onOpenTopic(place.opensTopic)
      return
    }
    if (place?.key === selected) { onSelect(place); return }
    selected = place?.key ?? null
    waitingOpen = false
    draw()
    notified = place ? JSON.stringify([place.key, place.name, place.matterIds, place.messageIds, place.sessionIds]) : ''
    onSelect(place)
    if (place) markSeen(place, true)
    // 主人看了这个地方的说话,就算看过了:没看过的那几件记一下(那一句恢复次墨色)。
    const seenIds = place?.progress ? (place.progress.target.kind === 'matter' ? [place.progress.target.id] : []) : place?.matterIds.slice(0, 20) ?? []
    if (place?.unseen) for (const id of seenIds) void v1(call, V1.matter.seen, { body: { id, surface: 'desktop' } }).catch(() => {})
  }

  /** @param {Place} place */
  function waitingTarget(place) {
    const waiting = place.waiting
    if (!waiting) return
    const request = waiting.requestId ? { requestId: waiting.requestId } : {}
    if (waiting.kind === 'terminal' && waiting.sessionId) return { kind: /** @type {const} */ ('terminal'), id: waiting.sessionId, ...request }
    if (waiting.matterId) return { kind: /** @type {const} */ ('matter'), id: waiting.matterId, ...request }
    if (waiting.sessionId) return { kind: /** @type {const} */ ('terminal'), id: waiting.sessionId, ...request }
  }

  /** @param {Event} event */
  async function click(event) {
    const target = event.target instanceof Element ? event.target : null
    if (!target) return
    const hiddenToggle = target.closest('[data-hidden-toggle]')
    if (hiddenToggle) {
      hiddenOpen = !hiddenOpen
      hiddenToggle.setAttribute('aria-expanded', String(hiddenOpen))
      const list = root.querySelector('.places-hidden-list')
      list?.toggleAttribute('hidden', !hiddenOpen)
      // 入口在名单最底下:展开出来的清单不滚进视野,看着就像点了没反应。
      if (hiddenOpen) list?.scrollIntoView?.({ block: 'nearest' })
      reflectOverflow()
      return
    }
    const restore = target.closest('[data-place-restore]')?.getAttribute('data-place-restore')
    if (restore) {
      await setHidden(restore, false)
      return
    }
    if (target.closest('[data-quiet-toggle]')) {
      quietOpen = !quietOpen
      root.toggleAttribute('data-quiet-expanded', quietOpen)
      const button = target.closest('[data-quiet-toggle]')
      button?.setAttribute('aria-expanded', String(quietOpen))
      if (button) button.textContent = quietOpen ? '收起这周没动的' : `这周没动的 ${root.querySelectorAll('[data-quiet="true"]').length} 处`
      reflectOverflow()
      return
    }
    if (target.closest('[data-waiting-toggle]')) {
      waitingOpen = !waitingOpen
      drawWaiting()
      reportSituation()
      const toggle = waitingRoot?.querySelector('button[data-waiting-toggle]')
      if (toggle instanceof HTMLButtonElement) toggle.focus()
      return
    }
    const more = target.closest('.place-more')
    const actions = more?.nextElementSibling
    if (!supportsPopover && actions instanceof HTMLElement) {
      const wasOpen = actions.hasAttribute('data-open')
      closeActions(false)
      if (!wasOpen) {
        actions.hidden = false
        actions.setAttribute('data-open', '')
        more?.setAttribute('aria-expanded', 'true')
        positionActions()
      }
      flushPendingDraw()
      return
    }
    const focus = target.closest('[data-terminal-focus]')
    if (focus instanceof HTMLButtonElement) {
      await focusTerminalFromButton(focus, call)
      return
    }
    const place = placeOf(target)
    if (!place) {
      if (target.closest('.place-actions')) closeActions()
      return
    }
    const answer = target.closest('[data-place-answer]')?.getAttribute('data-place-answer')
    if (answer && place.question) {
      const group = target.closest('.place-question')
      if (group?.querySelector('[data-place-answer][disabled]')) return
      group?.querySelectorAll('[data-place-answer]').forEach(b => b.setAttribute('disabled', ''))
      const id = Number(group?.getAttribute('data-question-id')) || place.question.id   // 屏幕上的那一个(重绘可能被菜单推迟)
      try { await v1(call, V1.places.answer, { body: { id, answer } }) } catch { showToast('暂时没记上,等一下再点', 'decision') }
      await refreshAfterWrite(); return
    }
    const source = target.closest('[data-place-recap]')?.getAttribute('data-place-recap')
    if (source) {
      // A row menu can defer the redraw while polling already has a newer recap.
      if (!stale && recapViewport?.matches && recapSession(place) === source) {
        await onOpen({ kind: 'terminal', id: source, recapPlaceKey: place.key })
      }
      return
    }
    const row = target.closest('.place-row')
    if (row) {
      // 菜单展开时，轮询可能已经换了目标而屏幕还没重画。不能打开另一件。
      const shown = row.getAttribute('data-place-destination')
      const current = place.progress?.target
      if (shown || current) {
        if (stale || !current || shown !== `${current.kind}:${current.id}`) return
        if (current.kind === 'topic') {
          if (current.id === place.opensTopic) select(place)
          return
        }
        if (!place.waiting && !place.opensTopic) {
          if (!(current.kind === 'matter' ? place.matterIds : place.sessionIds).includes(current.id)) return
          markSeen(place)
          await onOpen({kind:current.kind,id:current.id})
          return
        }
      }
      const waiting = stale ? undefined : waitingTarget(place)
      const linked = waiting && (waiting.kind === 'matter' ? place.matterIds : place.sessionIds).includes(waiting.id)
      if (waiting && linked) {
        markSeen(place)
        await onOpen(waiting)
      } else select(place)
      return
    }
    if (waitingRoot?.contains(target) && target.closest('.place-ask, .approval-more')
      && root.ownerDocument.documentElement.hasAttribute('data-desk-cc-stopped')) return
    const decision = target.closest('[data-place-decision]')?.getAttribute('data-place-decision')
    if (decision && place.waiting?.matterId && place.waiting.requestId && !acting) {
      if (decision === 'allow' && operationClipped(target.closest('.desk-waiting-card'))) {
        reflectWaitingAvailability()
        return
      }
      acting = true
      const pane = root.ownerDocument.body.dataset.pane, selectedAtClick = selected
      const stillViewing = () => alive && root.ownerDocument.body.dataset.pane === pane && selected === selectedAtClick
      waitingRoot?.querySelectorAll('[data-place-decision]').forEach(b => b.setAttribute('disabled', ''))
      try {
        const receipt = await v1(call, V1.workbench.permission, { body: { id: place.waiting.matterId, requestId: place.waiting.requestId, decision } })
        if (receipt?.ok !== true) throw Error('permission_receipt_unknown')
        if (stillViewing()) showToast(decision === 'allow' ? '已允许这一步' : '已选择先不做', 'decision')
      } catch {
        if (stillViewing()) showToast('暂时确认不了这一步的处理结果', 'decision')
      } finally {
        await refreshAfterWrite()
        acting = false
        reflectWaitingAvailability()
      }
      return
    }
    if (target.closest('[data-place-open]') && place.waiting) {
      markSeen(place)
      const waiting = waitingTarget(place)
      if (waiting) await onOpen(waiting)
      return
    }
    const move = target.closest('[data-place-move]')?.getAttribute('data-place-move')
    if (move) {
      closeActions()
      const at = places.findIndex(p => p.key === place.key)
      const to = move === 'up' ? Math.max(0, at - 1) : at + 1
      try { await v1(call, V1.places.move, { body: { key: place.key, to } }) } catch { /* 下次刷新照旧 */ }
      await refreshAfterWrite(); return
    }
    if (target.closest('[data-place-hide]')) {
      closeActions()
      await setHidden(place.key, true)
    }
  }

  /** @param {string} key @param {boolean} hide */
  async function setHidden(key, hide) {
    if (writingHidden) return
    writingHidden = true
    try {
      await v1(call, V1.places.hide, { body: { key, hidden: hide } })
      if (hide && selected === key) select(null)
      await refreshAfterWrite()
      if (hide && hidden.some(place => place.key === key)) {
        root.querySelector('[data-hidden-toggle]')?.scrollIntoView?.({ block: 'nearest' })
      }
    } catch { /* 下次刷新照旧 */ }
    finally { writingHidden = false }
  }

  function flushPendingDraw() {
    if (alive && redrawPending && !root.querySelector(openActions)) drawRows()
  }

  /** @param {boolean} [flush] */
  function closeActions(flush = true) {
    const actions = root.querySelector(openActions)
    if (!(actions instanceof HTMLElement)) return
    if (supportsPopover) actions.hidePopover()
    else {
      const button = actions.previousElementSibling
      if (actions.contains(root.ownerDocument.activeElement) && button instanceof HTMLElement) button.focus()
      button?.setAttribute('aria-expanded', 'false')
      actions.removeAttribute('data-open')
      actions.hidden = true
    }
    if (flush) flushPendingDraw()
  }

  function positionActions() {
    const actions = root.querySelector(openActions)
    if (!(actions instanceof HTMLElement)) return
    const button = actions.previousElementSibling
    if (!button) return
    const anchor = button.getBoundingClientRect()
    const viewport = root.ownerDocument.documentElement
    const edge = 8, gap = 4
    const height = actions.offsetHeight
    const above = anchor.top - gap - edge
    const below = viewport.clientHeight - anchor.bottom - gap - edge
    const flip = height > below && above > below
    actions.style.left = `${Math.max(edge, anchor.right - actions.offsetWidth)}px`
    actions.style.top = `${Math.max(edge, flip ? anchor.top - gap - height : Math.min(anchor.bottom + gap, viewport.clientHeight - edge - height))}px`
  }

  const resize = typeof ResizeObserver === 'function' ? new ResizeObserver(() => {
    reflectOverflow()
    reflectWaitingAvailability()
  }) : null
  resize?.observe(root)
  if (waitingRoot) resize?.observe(waitingRoot)
  const scroll = () => { reflectOverflow(); positionActions() }
  root.addEventListener('scroll', scroll)
  // 矮窗口里整条左栏会滚(#places-root 外面那一层);菜单是 fixed 定位,跟着它重新对齐那一行。
  const railScroll = root.closest('.desk-rail-scroll')
  railScroll?.addEventListener('scroll', scroll)
  const onActionsToggle = (/** @type {Event} */ event) => {
    if (!(event.target instanceof Element) || !event.target.matches('.place-actions')) return
    positionActions()
    flushPendingDraw()
  }
  root.addEventListener('toggle', onActionsToggle, true)
  root.ownerDocument.defaultView?.addEventListener('resize', scroll)
  const dismissOutside = (/** @type {Event} */ event) => {
    const actions = root.querySelector(openActions)
    const target = event.target
    if (target instanceof Element && root.contains(target) && target.closest('.place-more')) return
    if (actions && target instanceof Node && !actions.contains(target)) closeActions()
  }
  const dismissOnEscape = (/** @type {KeyboardEvent} */ event) => {
    if (event.key === 'Escape') closeActions()
  }
  if (!supportsPopover) {
    root.ownerDocument.addEventListener('click', dismissOutside, true)
    root.ownerDocument.addEventListener('keydown', dismissOnEscape)
  }
  const visibility = () => { if (root.ownerDocument.visibilityState === 'visible') void refresh() }
  recapViewport?.addEventListener('change', drawRows)
  root.addEventListener('click', click)
  waitingRoot?.addEventListener('click', click)
  if (waitingRoot) root.ownerDocument.addEventListener('desk-cc-availability', reflectWaitingAvailability)
  root.ownerDocument.addEventListener('visibilitychange', visibility)
  draw(); void refresh()
  const timer = setInterval(() => void refresh(), intervalMs)
  return {
    refresh,
    refreshAfterWrite,
    closeActions,
    places: () => places.slice(),
    selected: () => selected,
    /** @param {import('./terminal-waiting.js').TerminalRow[]} rows */
    setTerminalWaitingRows(rows) {
      waitingSessions = new Map(rows.map(row => [row.id, row]))
      drawWaiting()
    },
    /** @param {{key:string,request?:string}|null} value */
    setInlineWaiting(value) {
      if (inlineWaiting?.key === value?.key && inlineWaiting?.request === value?.request) return
      inlineWaiting = value
      drawWaiting()
    },
    clear: () => { if (selected) select(null) },
    /** @param {string} key */
    selectKey(key) {
      const place = places.find(p => p.key === key)
      if (!place || key === selected) return
      select(place)
      root.querySelector(`[data-place-key="${CSS.escape(key)}"]`)?.scrollIntoView({ block: 'nearest' })
    },
    destroy() {
      alive = false
      clearInterval(timer)
      resize?.disconnect()
      closeActions()
      root.ownerDocument.removeEventListener('click', dismissOutside, true)
      root.ownerDocument.removeEventListener('keydown', dismissOnEscape)
      root.removeEventListener('scroll', scroll)
      railScroll?.removeEventListener('scroll', scroll)
      root.removeEventListener('toggle', onActionsToggle, true)
      root.ownerDocument.defaultView?.removeEventListener('resize', scroll)
      recapViewport?.removeEventListener('change', drawRows)
      root.removeEventListener('click', click)
      waitingRoot?.removeEventListener('click', click)
      if (waitingRoot) root.ownerDocument.removeEventListener('desk-cc-availability', reflectWaitingAvailability)
      root.ownerDocument.removeEventListener('visibilitychange', visibility)
    },
  }
}
