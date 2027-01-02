// @ts-check
import { executorName } from './executor-names.js'
import { V1, v1 } from '../daemon-client.js'
import { createAgentAvatars } from '../shared/agent-avatars.js'
import { bindTerminalDraft } from './terminal-draft.js'
import { deskSpeakerHtml, messageDay, waitingOfflineNoteHtml } from './desk-page.js'
import { createChatPictures, watchPictures } from './chat-pictures.js'
import { openConversationFile, readSessionImage } from './converse-media.js'
import { copyMessage, footKeepsNoFocus, messageFootHtml } from './message-foot.js'
import { paintConversation, rememberConversationPosition, showConversationLatest, syncConversationLatest } from './converse-reading.js'
import { escapeWorkbenchHtml as esc, renderWorkbenchMarkdown, renderWorkbenchUserText, captureUserSources, restoreUserSources } from './workbench-markdown.js'
import { recapMemoHtml, sketchRecap } from './recap-memo.js'
import { createSessionHelpers } from './shared-helpers.js'
import { createWebPick } from './web-pick.js'
import { terminalHandoffText } from './terminal-handoff.js'
import { groupActivity, mergeActivity, reopenRefusal, terminalInputReason } from './thing-thread-model.js'
import { permissionActionZh, permissionToolAction } from '../generated/permission-display.js'
import { renderTerminalPermissionOperation } from './permission-operation.js'
import { canFocusTerminal, focusTerminalFromButton, terminalFocusHtml, updateTerminalFocus, terminalPendingOperation, terminalTitle } from './terminal-waiting.js'

const { agentAvatarsHtml } = createAgentAvatars()
const workingInk = '<span class="thing-working-ink">正在做</span>'
/** @typedef {import('./thing-thread-model.js').Activity} Activity */
/** @typedef {import('./thing-thread-model.js').Session & {terminal?:object,can_focus?:true,host?:import('./terminal-waiting.js').SessionHost}} Session */
/** @typedef {import('./thing-thread-model.js').Place} Place */
/** @typedef {Omit<import('./converse.js').ConverseMsg,'id'|'role'> & {id:string,role:string} & {steps?:Activity[],pictures?:number,running?:boolean,contextLabel?:string,recap?:import('@wechat-cc/protocol').SessionRecapT}} ThreadRow */
/** @typedef {(method:any,path:string,body?:any)=>Promise<any>} Call */

/** 日子写在上面那条分隔里,这里只说几点。 @param {number|undefined} at */
function clock(at) {
  const day = messageDay(at)
  return day ? `${String(day.getHours()).padStart(2, '0')}:${String(day.getMinutes()).padStart(2, '0')}` : ''
}

/** 这句贴了几张图。老记录没记数:Claude 会在字里留「[Image #1]」,照它数。 @param {Activity} item */
export function saidPictures(item) {
  return item.kind !== 'you' ? 0 : item.images ?? new Set((item.full ?? item.text).match(/\[Image #\d+\]/g)).size
}

/** @param {Element} element @param {string} value */
function setText(element, value) {
  if (element.textContent === value) return
  const child = element.firstChild
  if (child?.nodeType === Node.TEXT_NODE && !child.nextSibling) child.nodeValue = value
  else element.textContent = value
}

/** @param {Element} label @param {Activity} item */
function updateStepLabel(label, item) {
  const target = item.target
  if (!target || target === item.text || !item.text.endsWith(` ${target}`)) {
    if (label.lastElementChild) label.textContent = item.text
    else setText(label, item.text)
    return
  }
  if (label.lastElementChild?.matches('code') && label.textContent === item.text) return
  const code = document.createElement('code')
  code.textContent = target
  label.replaceChildren(item.text.slice(0, -target.length), code)
}

/** @param {Selection|null} selection @param {Element} node */
function selectionTouches(selection, node) {
  if (!selection || selection.isCollapsed) return false
  for (let i = 0; i < selection.rangeCount; i++) {
    if (selection.getRangeAt(i).intersectsNode(node)) return true
  }
  return false
}

/** @param {Element} row @param {ThreadRow} message @param {Selection|null} [selection] @returns {boolean|'defer'} */
function updateSteps(row, message, selection = null) {
  if (!message.steps) return false
  const list = row.querySelector('ol')
  if (!list) return false
  row.toggleAttribute('data-step-running', !!message.running)
  const summary = /** @type {Element} */ (row.querySelector('.thing-step-summary'))
  const peek = /** @type {HTMLElement} */ (row.querySelector('.thing-step-peek'))
  const keepSummary = selectionTouches(selection, summary)
  const keepPeek = selectionTouches(selection, peek)
  if (!keepSummary) {
    const count = /** @type {Element} */ (summary.querySelector('.thing-step-count'))
    const ink = summary.querySelector('.thing-working-ink')
    if (message.running && !ink) count.insertAdjacentHTML('beforebegin', workingInk)
    else if (!message.running) ink?.remove()
    setText(count, message.text)
  }
  if (!keepPeek) {
    const lastStep = message.steps.at(-1)
    const text = message.running && lastStep?.verb !== 'tool' ? lastStep?.text : ''
    peek.hidden = !text
    setText(peek, text ?? '')
  }
  // Reading a selection inside a tool's output shouldn't freeze its live status or replace the selected nodes.
  if (selectionTouches(selection, list)) return 'defer'
  const existing = new Map([...list.children].map(node => [node.getAttribute('data-step-id'), node]))
  let cursor = list.firstElementChild
  for (const item of message.steps) {
    const node = existing.get(item.id) ?? document.createElement('li')
    node.setAttribute('data-step-id', item.id)
    node.toggleAttribute('data-error', !!item.error)
    if (!node.firstElementChild || !!node.querySelector('details') !== !!item.detail) {
      node.innerHTML = item.detail ? '<details><summary></summary><pre></pre></details>' : '<span></span>'
    }
    updateStepLabel(/** @type {Element} */ (node.querySelector('summary') ?? node.firstElementChild), item)
    if (item.detail) setText(/** @type {Element} */ (node.querySelector('pre')), item.detail)
    if (node !== cursor) list.insertBefore(node, cursor)
    cursor = node.nextElementSibling
    existing.delete(item.id)
  }
  for (const node of existing.values()) node.remove()
  return keepSummary || keepPeek ? 'defer' : true
}

/** 记录里的那一句是不是刚发的这一句:带图时执行者会在前后补上图的编号。 @param {string} said @param {string} sent */
const sameWords = (said, sent) => { const flat = (/** @type {string} */ v) => v.replace(/\[Image #\d+\]/g, '').replace(/\s+/g, ' ').trim(); return flat(said) === flat(sent) }

/** @param {{host:HTMLElement,call:Call,id:string,focusEnabled?:boolean,agent:string,place:()=>Place,ended:()=>boolean,onDelegate?:import('./thing-thread.js').Delegate,onStatus:(name:string,status:string)=>void,onWaiting:(request:string|null)=>void}} options */
export function mountTerminalThread({host, call, id, focusEnabled = false, agent, place, ended, onDelegate, onStatus, onWaiting}) {
  host.innerHTML = `<div class="converse-scroll thing-scroll"><button type="button" class="converse-earlier" data-converse-lead hidden>更早的</button></div>
    <button type="button" class="converse-latest" hidden>有新回复 · 回到最新</button>
    <div class="thing-helpers" hidden></div>
    <div class="desk-waiting thing-waiting" hidden><div class="desk-waiting-row">${deskSpeakerHtml('cc')}<div class="desk-waiting-card">
      <div class="thing-waiting-body">
        <div class="desk-waiting-label">这件要你定</div><div class="desk-waiting-question"></div>
        <div class="thing-waiting-operation"></div><p data-remember-rule hidden></p>
        <div class="desk-waiting-opinion" hidden></div><div class="desk-waiting-reason" hidden></div>
      </div>
      <div class="place-ask"><button type="button" data-place-decision="deny">先不做</button><button type="button" class="place-allow" data-place-decision="allow">允许这一步</button><button type="button" data-place-decision="remember" hidden>以后这类都不用问</button><span class="thing-waiting-note" hidden>这里看不全，请回到原程序看全再定。</span></div>
      ${waitingOfflineNoteHtml}
    </div></div></div>
    <div class="thing-compose-status"><span><span role="status"></span><span data-draft-hint hidden></span></span><button class="desk-text-button" type="button" hidden>停止这一轮</button></div>
    <p class="thing-ended-note" hidden>这次会话已经结束了。接着说会把它重新打开。</p>
    <form class="converse-compose thing-compose">${deskSpeakerHtml('user')}<span class="converse-recipient"></span>
      <textarea rows="1" maxlength="4000" data-terminal-input disabled></textarea><button type="submit" aria-label="发送" disabled>↑</button></form>`
  /** @template {Element} T @param {string} selector @returns {T} */
  const find = selector => /** @type {T} */ (host.querySelector(selector))
  const helpers = createSessionHelpers({ host: /** @type {HTMLElement} */ (find('.thing-helpers')), call, id })
  // Each cached transcript owns its button and feedback, even while a focus request is in flight.
  const focusAction = focusEnabled ? document.createElement('span') : null
  if (focusAction) {
    focusAction.className = 'thing-terminal-action'
    focusAction.innerHTML = terminalFocusHtml(id)
  }
  const focusButton = focusAction?.querySelector('button')
  focusButton?.addEventListener('click', () => void focusTerminalFromButton(focusButton, call))
  const scroll = /** @type {HTMLElement} */ (find('.thing-scroll'))
  footKeepsNoFocus(scroll)
  scroll.addEventListener('click', event => {
    const button = event.target instanceof Element ? /** @type {HTMLElement|null} */ (event.target.closest('[data-copy-said]')) : null
    const id = button?.closest('[data-converse-message]')?.getAttribute('data-converse-message')
    const item = id ? items.find(said => said.id === id) : undefined
    if (button && item) void copyMessage(button, item.full ?? item.text)
  })
  const earlier = /** @type {HTMLButtonElement} */ (find('[data-converse-lead]'))
  const latest = /** @type {HTMLButtonElement} */ (find('.converse-latest'))
  const card = /** @type {HTMLElement} */ (find('.thing-waiting'))
  const cardBody = /** @type {HTMLElement} */ (find('.thing-waiting-body'))
  const operationView = find('.thing-waiting-operation')
  const allow = /** @type {HTMLButtonElement} */ (find('[data-place-decision="allow"]'))
  const remember = /** @type {HTMLButtonElement} */ (find('[data-place-decision="remember"]'))
  const rulePreview = /** @type {HTMLElement} */ (find('[data-remember-rule]'))
  const deny = find('[data-place-decision="deny"]')
  const fullNote = /** @type {HTMLElement} */ (find('.thing-waiting-note'))
  const offlineNote = /** @type {HTMLElement} */ (find('[data-waiting-offline]'))
  const form = /** @type {HTMLFormElement} */ (find('form'))
  const input = /** @type {HTMLTextAreaElement} */ (find('textarea'))
  const send = /** @type {HTMLButtonElement} */ (find('[type=submit]'))
  const stop = /** @type {HTMLButtonElement} */ (find('.thing-compose-status button'))
  const note = find('.thing-compose-status [role=status]')
  const draftHint = /** @type {HTMLElement} */ (find('[data-draft-hint]'))
  const recipient = find('.converse-recipient')
  /** @type {string|undefined} */ let decisionToFocus
  function applyDecisionFocus() {
    if (!decisionToFocus || pending()?.hash !== decisionToFocus || card.hidden || host.hidden) return
    decisionToFocus = undefined
    const decision = /** @type {HTMLElement} */ (find('.desk-waiting-card'))
    decision.tabIndex = -1
    decision.scrollIntoView({ block: 'nearest' })
    decision.focus({ preventScroll: true })
  }
  const endedNote = /** @type {HTMLElement} */ (find('.thing-ended-note'))
  const handoff = document.createElement('button')
  handoff.type = 'button'
  handoff.className = 'desk-text-button thing-handoff'
  handoff.dataset.terminalHandoff = ''
  handoff.textContent = '新交办…'
  handoff.title = '带上这次会话的摘录，选择执行者'
  const draft = bindTerminalDraft(id, input, reflectComposer, error => setText(note, reopenRefusal(error) || '没送成，请重试'))
  form.before(draft.recovery)
  // 网页上点的那几处:发出去才清掉;后来知道没送到,和话一起放回来
  const webPick = createWebPick({ form, input, before: send, call, id, takesImages: () => session?.say_images === true, usable: () => alive && !host.closest('[hidden], [inert]'), note: text => setText(note, text) })
  /** @type {Activity[]} */ let items = []
  /** @type {Session|null} */ let session = null
  /** @type {string|null|undefined} */ let before
  /** @type {Map<string,string>} */ let stepKeys = new Map()
  /** @type {{text:string,typed:string,sentAt:number,after:Set<string>,receipt?:string,back?:()=>void}|null} */ let outgoing = null
  let connection = 0
  let composing = false, remote = false
  let handingOff = false
  let alive = true, polling = false, paging = false, sending = false, deciding = false, stopping = false
  let confirmed = '', answered = '', lastRecipient = '', loaded = false, sessionFresh = false
  let lastOperation = '', lastRequest = ''
  /** @type {import('@wechat-cc/protocol').SessionRecapT|undefined} */ let recap
  /** @type {HTMLElement|null} */ let memo = null
  let dismissedAt = -1, recapVersion = 0
  /** @type {string|undefined} */ let activitySource
  let activityEnded = false
  const redrawFrame = () => { if (memo) sketchRecap(memo, id) }
  const memoSize = typeof ResizeObserver === 'function' ? new ResizeObserver(redrawFrame) : null
  const fonts = document.fonts
  fonts?.addEventListener?.('loadingdone', redrawFrame)
  let empty = '正在读取…'
  const isVisible = () => document.visibilityState === 'visible' && !host.closest('[hidden], [inert]')
  const ccStopped = () => document.documentElement.hasAttribute('data-desk-cc-stopped')
  const name = () => session?.displayName || executorName(session?.source || agent) || '这个执行者'
  const archivedInPlaces = ended
  // The session itself knows first; the place list lags a moment behind when it is picked up again.
  const readOnly = () => session ? session.status === 'ended' : archivedInPlaces()
  const pending = () => !readOnly() && session?.pending?.actionable && session.pending.hash !== answered ? session.pending : null

  const inputReason = () => terminalInputReason(session, name(), !!pending(), { stopped: ccStopped(), fresh: sessionFresh, remote })

  function reflectComposer() {
    const blocked = !session && !loaded && !ccStopped() ? '正在读取…' : inputReason()
    draft.recovery.hidden = !draft.unconfirmed
    input.disabled = !session
    input.ariaLabel = `对 ${name()} 说`
    input.placeholder = blocked || '接着说…'
    send.disabled = !!blocked || draft.sending || draft.unconfirmed || !!outgoing || !input.value.trim()
    send.title = blocked
    const showHint = !!input.value && !!blocked && !note.textContent
    input.ariaDescription = showHint ? blocked : null
    draftHint.hidden = !showHint
    setText(draftHint, showHint ? blocked : '')
  }

  function reflect() {
    const who = name()
    const locked = readOnly()
    endedNote.hidden = !locked
    if (focusAction) focusAction.hidden = locked || !canFocusTerminal(session)
    if (focusButton) updateTerminalFocus(focusButton, session?.host)
    if (onDelegate) {
      const container = locked ? endedNote : form
      if (handoff.parentElement !== container) container.insertBefore(handoff, locked ? null : send)
      handoff.hidden = !items.some(item => (item.kind === 'you' || item.kind === 'said') && (item.full ?? item.text).trim())
      handoff.disabled = handingOff || document.documentElement.hasAttribute('data-desk-cc-stopped')
    }
    const request = pending()
    const waiting = place().waiting
    const matched = request?.hash && waiting?.requestId === request.hash && (!waiting.sessionId || waiting.sessionId === id)
    const opinion = find('.desk-waiting-opinion'), reason = find('.desk-waiting-reason')
    const question = find('.desk-waiting-question')
    const restore = rememberConversationPosition(scroll)
    card.hidden = !request
    const operation = request && session ? terminalPendingOperation({ ...session, pending: request }) : null
    const rendered = operation && renderTerminalPermissionOperation(operation)
    const action = operation?.tool && (operation.display || permissionToolAction(operation.tool, 'zh-Hans'))
      ? permissionActionZh(operation.display?.body, operation.tool, who)
      : undefined
    setText(question, action ?? (operation ? terminalTitle(operation.tool, operation.titleSummary, who) : ''))
    const html = rendered?.html ?? ''
    const requestId = request?.hash ?? ''
    if (html !== lastOperation || requestId !== lastRequest) {
      operationView.innerHTML = html
      if (requestId !== lastRequest) cardBody.scrollTop = 0
      lastOperation = html
      lastRequest = requestId
    }
    const blind = !rendered || rendered.needsFullView
    if (blind) allow.remove()
    else if (!allow.parentElement) deny.after(allow)
    // 「允许」不在时,原因写在按钮旁边:卡片正文会滚,那里的说明不一定看得见。
    fullNote.hidden = !blind
    const line = blind ? undefined : request?.rememberRule
    rulePreview.hidden = !line
    setText(rulePreview, line ?? '')
    if (!line) remember.remove()
    else {
      remember.hidden = false
      if (!remember.parentElement) allow.after(remember)
    }
    const ccOpinion = matched ? waiting?.ccOpinion : ''
    const questionReason = matched ? waiting?.questionReason : ''
    opinion.toggleAttribute('hidden', !ccOpinion)
    reason.toggleAttribute('hidden', !questionReason)
    setText(opinion, ccOpinion ? `我只看了这条请求，意见是：${ccOpinion}` : '')
    setText(reason, questionReason ? `为什么来问你：${questionReason}` : '')
    onWaiting(request?.hash ?? (answered || null))
    const stopped = ccStopped()
    offlineNote.hidden = !stopped
    for (const button of card.querySelectorAll('button')) {
      if (button.hasAttribute('data-wake-cc')) continue
      button.disabled = deciding || stopped
      if (stopped) button.title = 'CC 没在运行'
      else button.removeAttribute('title')
    }
    const state = session?.status
    if (locked || loaded || stopped) onStatus(who, locked ? '已经结束' : stopped ? 'CC 没在运行' : !sessionFresh ? '尚未同步'
      : request || (state === 'waiting' && !answered) ? '等你定' : state === 'running' && !session?.stale ? '正在做' : '停着')
    const target = agentAvatarsHtml([session?.source || agent]) + ' 对 ' + esc(who) + ' 说'
    if (lastRecipient !== target) { recipient.innerHTML = target; lastRecipient = target }
    reflectComposer()
    stop.hidden = locked || !session?.run_id
    stop.disabled = stopping
    setText(stop, confirmed && confirmed === session?.run_id ? '再点一次，确认停止' : '停止这一轮')
    restore()
    applyDecisionFocus()
  }

  /** @param {boolean} prepend */
  function draw(prepend = false) {
    const groups = groupActivity(items)
    const keys = new Map()
    const working = sessionFresh && session?.status === 'running' && !session.stale
      && !ccStopped() && !readOnly() && !pending() && !outgoing
    /** @type {ThreadRow[]} */ const rows = groups.flatMap((group, index) => {
      const item = group[0]
      if (item.notice) return { id: item.id, role: 'context', contextLabel: item.text, text: item.full ?? '', at: item.at ?? undefined }
      const steps = item.kind === 'step' ? group : undefined
      if (steps) {
        const key = steps.map(step => stepKeys.get(step.id)).find(Boolean) ?? item.id
        for (const step of steps) keys.set(step.id, key)
        const running = working && activitySource !== 'archive' && index === groups.length - 1
        return { id:key, role:'step', text:running ? `· ${steps.length} 步` : `做了 ${steps.length} 步`, steps, running, at:item.at ?? steps.find(step => step.at != null)?.at ?? undefined }
      }
      /** @type {ThreadRow} */ const speech = { id:item.id, role:item.kind === 'you' ? 'user' : 'cc', text:item.full ?? item.text, at:item.at ?? undefined, pictures:saidPictures(item) }
      if (item.kind === 'you' && item.codexInstructions) {
        // Older transcripts stored project context and the owner's task under one paging cursor.
        return [{ id:'context:' + item.id, role:'context', contextLabel:'Codex 加载了项目说明',
          text:item.codexInstructions, at:speech.at }, speech]
      }
      return speech
    })
    stepKeys = keys
    // The session can be working before its first tool call, or after a spoken update.
    if (working && !rows.at(-1)?.running) rows.push({id:'terminal-working', role:'working', text:'正在做'})
    if (outgoing) rows.push({id:'pending', role:'user', text:outgoing.text, at:outgoing.sentAt, pending:true})
    if (recap && !readOnly() && recap.at > dismissedAt && !sending && !deciding) {
      rows.push({ id: 'session-recap', role: 'recap', text: recap.text, recap })
    }
    const restore = prepend ? rememberConversationPosition(scroll) : null
    earlier.hidden = !before
    paintConversation(scroll, rows, render, `<p class="empty-state">${esc(empty)}</p>`, {
      latest, prepend, decoration: row => {
        if (row.contextLabel) return row.contextLabel
        if (row.recap) return row.recap
        const {steps, running} = /** @type {ThreadRow} */ (row)
        return steps ? [steps, running] : [session?.source || agent, name(), picturesHtml(row)]
      },
      update: (node,row) => {
        if (row.recap) return false
        if (row.role === 'working') return true
        const selection = node.ownerDocument.getSelection()
        if (row.steps && node.matches('.thing-steps')) return updateSteps(node, row, selection)
        if (selectionTouches(selection, node)) return 'defer'
        if (row.role === 'context' || node.matches('.thing-context')) {
          if (row.role !== 'context' || !node.matches('.thing-context')) return false
          const summary = node.querySelector('summary')
          if (summary) setText(summary, row.contextLabel ?? '')
          const body = node.querySelector('pre')
          if (body) setText(body, row.text)
          return true
        }
        if (node.contains(node.ownerDocument.activeElement)) return 'defer'
        // Retain the reading position inside code blocks when the daemon expands a reply in place.
        const horizontal = [...node.querySelectorAll('pre')].map(pre => pre.scrollLeft)
        const openSources = captureUserSources(node)
        node.innerHTML = speechHtml(row)
        node.setAttribute('aria-label', speaker(row))
        restoreUserSources(node,openSources)
        node.querySelectorAll('pre').forEach((pre,index)=>{pre.scrollLeft = horizontal[index] ?? 0})
        return true
      },
    })
    const nextMemo = /** @type {HTMLElement|null} */ (scroll.querySelector('.thing-recap'))
    if (nextMemo !== memo) {
      memoSize?.disconnect()
      memo = nextMemo
      if (memo) { redrawFrame(); memoSize?.observe(memo) }
    }
    if (restore) restore()
    lookForPictures()
  }

  /** @param {ThreadRow} row */
  function render(row) {
    if (row.recap) return recapMemoHtml(row.recap)
    if (row.role === 'context') return `<details class="converse-process thing-context"><summary>${esc(row.contextLabel ?? '')}</summary><pre class="converse-process-lines">${esc(row.text)}</pre></details>`
    if (row.role === 'working') return `<div class="thing-working-line">${workingInk}</div>`
    if (row.steps) {
      const shell = document.createElement('div')
      shell.className = 'thing-steps'
      shell.innerHTML = '<details><summary class="thing-step-summary"><span class="thing-step-count"></span></summary><ol></ol></details><p class="thing-step-peek"></p>'
      updateSteps(shell, row)
      return shell.outerHTML
    }
    return `<div class="converse-msg converse-msg-${row.role === 'user' ? 'user' : 'cc'}" role="group" aria-label="${esc(speaker(row))}"${row.pending ? ' data-sending' : ''}>${speechHtml(row)}</div>`
  }

  /** 名字不写在画面上,读屏每条都听得到。 @param {ThreadRow} row */
  const speaker = row => row.role === 'user' ? '你' : name()

  // 贴的图还在 Claude / Codex 自己的记录里:快滚到了才去取,点一下放大。
  const pictures = createChatPictures({ read: (stepId, i, max) => readSessionImage(call, id, stepId, i, max), changed: () => { if (alive) draw() },
    inUse: () => new Set(items.map(item => item.id)) })
  const lookForPictures = watchPictures(() => ({ root: scroll, waiting: [...scroll.querySelectorAll('[data-picture-wanted]')] }), node => {
    const row = node.closest('[data-converse-message]')?.getAttribute('data-converse-message')
    if (row) pictures.want(row, Number(node.dataset.pictureWanted))
  })
  /** @param {ThreadRow} row */
  function picturesHtml(row) {
    const all = Array.from({ length: row.pictures ?? 0 }, (_, i) => {
      const picture = pictures.get(row.id, i)
      if (picture === 'missing') return ''
      if (picture === 'wanted') return `<span class="thing-picture-wait" data-picture-wanted="${i}"></span>`
      // 尺寸一次给定:等图解码才撑开的话,正在读的那一行会被顶走。
      const scale = Math.min(1, 360 / picture.width, 320 / picture.height)
      return `<button type="button" class="thing-picture" data-said-picture="${i}" aria-label="打开图片 ${i + 1}"><img src="${esc(picture.src)}" width="${Math.round(picture.width * scale)}" height="${Math.round(picture.height * scale)}" alt=""></button>`
    }).join('')
    return all && `<div class="thing-pictures">${all}</div>`
  }
  scroll.addEventListener('click', event => {
    const button = event.target instanceof Element ? /** @type {HTMLElement|null} */ (event.target.closest('[data-said-picture]')) : null
    const row = button?.closest('[data-converse-message]')?.getAttribute('data-converse-message')
    const file = button && row ? pictures.file(row, Number(button.dataset.saidPicture)) : undefined
    if (file) openConversationFile({ invoke: (cmd, args) => /** @type {any} */ (window).__TAURI__.core.invoke(cmd, args) }, `你贴的图 ${Number(button?.dataset.saidPicture) + 1}`, file)
  })

  /** @param {ThreadRow} row */
  function speechHtml(row) {
    const you = row.role === 'user', pictured = picturesHtml(row)
    const avatar = you ? deskSpeakerHtml('user') : `<span class="desk-speaker">${agentAvatarsHtml([session?.source || agent])}</span>`
    // 图就在上面,句首的「[Image #1]」不用再写一遍;句子中间提到的留着。
    const text = pictured ? row.text.replace(/^(\s*\[Image #\d+\])+\s*/, '').replace(/^\[图片\]$/, '') : row.text
    const body = you ? renderWorkbenchUserText(text, String(row.id)) : renderWorkbenchMarkdown(row.text)
    return `<span class="converse-speaker">${avatar}</span><div class="converse-cc-body">
      ${pictured}${pictured && !text ? '' : `<div class="converse-bubble${you ? '' : ' cc-readable-markdown wb-markdown'}">${body}</div>`}</div>${row.pending ? '' : messageFootHtml(clock(row.at), row.text.trim() ? 'data-copy-said' : '')}`
  }

  /** @param {string} [cursor] */
  const read = cursor => v1(call, V1.cli.activity, {query:{session_id:id,full:1,limit:40,...(cursor ? {before:cursor} : {})}})
  /** @param {any} page @returns {Activity[]} */
  const stepsIn = page => (page.items ?? []).filter((/** @type {Activity} */ step) => typeof step.id === 'string')

  function returnDraft() {
    if (!outgoing) return
    const {typed, back} = outgoing
    outgoing = null
    draft.restore(typed)
    back?.()
  }

  async function refresh() {
    if (!alive || polling || !isVisible()) return
    polling = true
    void helpers.refresh()
    const version = recapVersion, readConnection = connection
    // A cached ended status can lock the composer, but only the place list stops status polling.
    const archived = archivedInPlaces()
    let historyChanged = false
    try {
      const [sessions, activity] = await Promise.allSettled([
        archived && session?.status === 'ended' && !outgoing ? Promise.resolve(null) : v1(call,V1.cli.sessions,{query:{owner:1,session_id:id}}), read(),
      ])
      if (!alive || readConnection !== connection) return
      if (!archived) loaded = true
      sessionFresh = sessions.status === 'fulfilled' && (!!sessions.value || !!session) && !ccStopped()
      if (sessions.status === 'fulfilled' && sessions.value) {
        session = sessions.value.sessions?.find((/** @type {Session} */ entry) => entry.session_id === id) ?? null
        if (session?.pending?.hash && session.pending.hash !== answered) answered = ''
        const receipt = session?.last_say
        if (outgoing?.receipt && receipt?.id === outgoing.receipt && receipt?.state === 'failed') returnDraft()
      }
      if (activity.status === 'fulfilled') {
        remote = false
        const page = activity.value
        if (version === recapVersion) recap = page.recap?.text ? page.recap : undefined
        const source = page.source ?? (archived ? 'archive' : 'live')
        // A missing transcript can already be using the archive before the final import.
        historyChanged = activitySource !== undefined && (activitySource !== source || activityEnded !== archived)
        activitySource = source
        activityEnded = archived
        if (historyChanged) {
          items = []
          stepKeys.clear()
          before = undefined
        }
        let fresh = stepsIn(page)
        const known = new Set(items.map(item => item.id))
        // If more than a page arrived between polls, bridge to the last known page.
        let cursor = page.earlier
        while (known.size && fresh.length && !fresh.some(item => known.has(item.id)) && cursor) {
          const bridge = await read(cursor)
          if (!alive || readConnection !== connection || (bridge.source && bridge.source !== source)) return
          fresh = mergeActivity(fresh, stepsIn(bridge), 'earlier')
          if (bridge.earlier === cursor) break
          cursor = bridge.earlier
        }
        if (before === undefined || !items.length) before = page.earlier ?? null
        if (outgoing) {
          const {after, text, sentAt} = outgoing
          const newestKnown = fresh.findLastIndex(step => after.has(step.id))
          if (fresh.slice(newestKnown + 1).some(step => step.kind === 'you' && !after.has(step.id)
            && (step.at == null || step.at >= sentAt - 1000) && sameWords(step.full ?? step.text, text))) outgoing = null
        }
        items = mergeActivity(items, fresh, 'latest')
        empty = '这次会话还没有内容。'
      } else {
        if (/cli_session_remote/.test(String(activity.reason))) remote = true
        // A session without a readable transcript answers 200 only while it has a recap.
        if (version === recapVersion && /no_transcript/.test(String(activity.reason?.message))) recap = undefined
        if (!items.length) empty = '这次会话还没有内容。'
      }
      if (!readOnly() && (sessions.status === 'rejected' || (activity.status === 'rejected'
        && !/no_transcript|cli_session_remote/.test(String(activity.reason?.message))))) {
        if (!note.textContent) setText(note, '尚未同步，请重试')
      } else if (note.textContent === '尚未同步，请重试') setText(note, '')
    } catch {
      if (alive && !readOnly()) setText(note, '尚未同步，请重试')
    } finally {
      polling = false
      if (alive) {
        reflect()
        draw()
        if (historyChanged) showConversationLatest(scroll, latest)
        if (readConnection !== connection && !ccStopped()) void refresh()
      }
    }
  }

  handoff.onclick = async () => {
    if (!onDelegate || handoff.disabled || !isVisible()) return
    const source = place()
    const text = terminalHandoffText(items, source.name, name())
    if (!text) return
    handingOff = handoff.disabled = true
    let cancelled = false
    try {
      const result = await onDelegate({ text, terminal: { sessionId: id, placeKey: source.key } })
      cancelled = result === null
    } catch {
      if (alive) setText(note, '暂时打不开交办预览，请重试')
    } finally {
      handingOff = false
      if (alive) {
        reflect()
        if (cancelled && isVisible() && !handoff.hidden && !handoff.disabled && document.activeElement === document.body && !document.querySelector('dialog[open]')) {
          handoff.focus({ preventScroll: true })
        }
      }
    }
  }

  earlier.onclick = async () => {
    if (!before || paging) return
    const cursor = before
    const source = activitySource
    const archived = activityEnded
    paging = earlier.disabled = true
    try {
      const page = await read(cursor)
      if (!alive || source !== activitySource || archived !== activityEnded || (page.source && page.source !== source)) return
      items = mergeActivity(items, stepsIn(page), 'earlier')
      before = page.earlier ?? null
      draw(true)
    } catch { if (alive && !readOnly()) setText(note, '尚未同步，请重试') }
    finally { paging = earlier.disabled = false }
  }
  scroll.addEventListener('scroll', () => syncConversationLatest(scroll, latest))
  latest.onclick = () => showConversationLatest(scroll, latest)
  input.addEventListener('compositionstart', () => { composing = true })
  input.addEventListener('compositionend', () => { composing = false })
  input.addEventListener('blur', () => { composing = false })
  input.addEventListener('keydown', event => {
    if (event.key === 'Enter' && !event.shiftKey && !composing && !event.isComposing && event.keyCode !== 229) {
      event.preventDefault()
      if (!event.repeat && !send.disabled) form.requestSubmit()
    }
  })
  form.onsubmit = async event => {
    event.preventDefault()
    const text = input.value.trim()
    if (!alive || !isVisible() || !text || composing || send.disabled || inputReason() || !draft.begin(text)) return
    const message = {text, typed:text, sentAt:Date.now(), after:new Set(items.map(item => item.id))}
    outgoing = message
    sending = true
    setText(note, '')
    reflect()
    draw()
    try {
      const picked = await webPick.stage()
      if (picked) message.text = `${text}\n\n${picked.text}`
      if (picked && message.text.length > 4000) throw Error('pick_too_long')
      const result = await v1(call,V1.cli.sessionSay,{body:{session_id:id,text:message.text,...picked?.body}})
      picked?.sent()
      dismissedAt = Date.now()
      if (outgoing === message) Object.assign(outgoing,{receipt:result.say_id, back:picked?.back})
    } catch (error) {
      if (outgoing === message) {
        outgoing = null
        draft.reject(text, error)
      }
    } finally {
      sending = false
      draft.finish()
      if (alive) { reflect(); draw(); void refresh() }
    }
  }
  card.onclick = async event => {
    const button = event.target instanceof Element ? event.target.closest('button[data-place-decision]') : null
    const hash = pending()?.hash
    if (!(button instanceof HTMLButtonElement) || button.disabled || !hash || deciding) return
    deciding = true
    reflect()
    draw()
    try {
      const permanent = button.dataset.placeDecision === 'remember'
      const receipt = await v1(call,V1.cli.decide,{body:{session_id:id,hash,decision:permanent ? 'allow' : button.dataset.placeDecision,...(permanent ? {remember:true} : {})}})
      if (!alive) return
      answered = hash
      dismissedAt = Date.now()
      setText(note, receipt.rule ? `好，${receipt.rule}。` : button.dataset.placeDecision === 'deny' ? '已选择先不做' : '已允许这一步')
    } catch { if (alive && !readOnly()) setText(note, '暂时确认不了这一步的处理结果') }
    finally { deciding = false; if (alive) { reflect(); draw(); void refresh() } }
  }
  stop.onclick = async () => {
    const run = session?.run_id
    if (!run || stopping) return
    if (confirmed !== run) { confirmed = run; reflect(); return }
    stopping = true
    reflect()
    try {
      await v1(call,V1.cli.stop,{body:{session_id:id,run_id:run,confirmed:true}})
      confirmed = ''
    } catch { if (alive) setText(note, '这一轮已经结束或换了一轮，请刷新') }
    finally { stopping = false; if (alive) { reflect(); void refresh() } }
  }
  reflect()
  draw()
  void refresh()
  const timer = window.setInterval(refresh, 3000)
  document.addEventListener('visibilitychange', refresh)
  function onAvailability() {
    connection++
    sessionFresh = false
    reflect()
    draw()
    if (!ccStopped()) void refresh()
  }
  document.addEventListener('desk-cc-availability', onAvailability)
  return {
    focusAction,
    reflect() { reflect(); if (readOnly()) draw() },
    refresh,
    /** @param {string} requestId */
    focusDecision(requestId) { decisionToFocus = requestId; applyDecisionFocus() },
    clearDecisionFocus() { decisionToFocus = undefined },
    refreshRecap() {
      recapVersion++
      recap = undefined
      draw()
      void refresh()
    },
    destroy() {
      alive = false
      pictures.dispose()
      helpers.dispose()
      webPick.dispose()
      focusAction?.remove()
      draft.dispose()
      memoSize?.disconnect()
      fonts?.removeEventListener?.('loadingdone', redrawFrame)
      clearInterval(timer)
      document.removeEventListener('visibilitychange', refresh)
      document.removeEventListener('desk-cc-availability', onAvailability)
    },
  }
}
