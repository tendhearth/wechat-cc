// @ts-check
/// <reference lib="dom" />
/**
 * Dashboard module: "Agents (A2A)" tab.
 * Renders the registered-agents list, hooks up Add Agent modal flow,
 * pause/resume/remove/activity actions.
 *
 * Click handler is attached ONCE to the list (delegated) — not per-refresh —
 * so there are no event-listener leaks across list reloads.
 */

import { showToast, armConfirm } from "../view.js"
import { invokeApi } from '../api.js'
import { initHuntBag, refreshHuntBag } from './journal.js'
import { initPeople, refreshPeople } from './people.js'
import { V1, v1 } from '../daemon-client.js'

// ── module-level state ────────────────────────────────────────────────────
/** @type {Record<string, unknown> | null} */
let previewedCard = null
let previewedUrl = ''

// A page visit owns its reads and UI writes. Drafts survive visits; requests do not.
let active = true
let pageGeneration = 0
let refreshGeneration = 0
/** @type {HTMLElement | null} */
let initializedList = null
// Keep mutations single-flight even if their page or dialog closes.
const agentMutations = new Map()
/** @type {{ generation: number } | null} */
let inboundOperation = null
let inboundAvailable = true
/** @type {{ generation: number } | null} */
let socialEnableOperation = null
let activityRevision = 0
/** @typedef {{ id: string, generation: number }} TestSession */
/** @type {TestSession | null} */
let testSession = null
const testSending = new Map()
/** @typedef {{ generation: number }} AddSession */
/** @type {AddSession | null} */
let addSession = null
/** @type {{ session: AddSession | null } | null} */
let previewOperation = null
const addInstalling = new Map()

/** @param {number} generation */
function isPageCurrent(generation) { return active && pageGeneration === generation }

export function deactivateA2AAgentsTab() {
  active = false
  pageGeneration++
  refreshGeneration++
  deactivatePairing()
  closeActivityDrawer()
  closeTestModal()
  closeAddModal(false)
}

/** @param {unknown} err */
function readErrorText(err) { return err instanceof Error ? err.message : String(err) }
/**
 * @param {string} what
 */
function renderReadError(what) {
  return `<div class="fd-empty" role="status">${escapeHtml(what)}暂时读不到。<button class="btn ghost" data-action="forage-retry" type="button">重试</button></div>`
}
/** @param {Event} e */
async function onForageRetry(e) {
  const target = /** @type {any} */ (e.target)?.closest?.('[data-action="forage-retry"]')
  if (!target || target.disabled || !active) return
  target.disabled = true
  try { await refresh() } finally { if (target.isConnected) target.disabled = false }
}


// ── public API ────────────────────────────────────────────────────────────


// ── 社交总开关 ──────────────────────────────────────────────────────────
//
// 2026-08-31:此前社交未启用时,这个页面只会说「先在命令行运行 wechat-cc social enable 并重启守护进程」——
// 一个桌面产品把人踢回终端。现在给一个就地按钮。社交仍然【默认关闭】:这一下点击就是用户的明确同意。
// 关没关看 /v1/health 里社交模块的状态(off);degraded(开着但没起来)不算关,不劝人去开。
const SOCIAL_OFF_HINT = '开启后，CC 隔几天会自己去邻居家坐坐，回来讲给你听。'

/** 未启用时统一的空态:一句人话 + 一个就地启用按钮(不再打发人去终端)。 */
/** @param {string} what */
function renderSocialOffState(what) {
  return `<div class="fd-empty">${escapeHtml(what)}${escapeHtml(SOCIAL_OFF_HINT)}
    <div style="margin-top:8px"><button class="btn" data-action="social-enable" type="button">启用社交</button></div></div>`
}

/** @param {Event} e */
async function onSocialNoteClick(e) {
  const button = /** @type {any} */ (e.target)?.closest?.('[data-action="social-enable"]')
  if (button) await onSocialEnableClick(button)
}

/**
 * 点「启用社交」:落盘,然后【提示】需要重启才生效 —— 不自动重启。
 *
 * 与同页的入站开关(/v1/social/inbound)保持一致的姿态。重启会短暂断开微信
 * 连接,那是用户该自己挑时机的事;替他决定不合适。
 * @param {any} btn
 */
async function onSocialEnableClick(btn) {
  if (!btn || btn.disabled || !active || socialEnableOperation) return
  const operation = { generation: pageGeneration }
  socialEnableOperation = operation
  btn.disabled = true
  const original = btn.textContent
  btn.textContent = '启用中…'
  try {
    const r = /** @type {{enabled?:boolean, restart_required?:boolean}} */ (
      await v1(invokeApi, V1.social.enable, { body: { enabled: true } }))
    if (!isPageCurrent(operation.generation)) return
    if (!r || r.enabled !== true) throw new Error('启用未生效')
    btn.textContent = '已启用'
    showToast(r.restart_required ? '社交已启用，重启 CC 生效' : '社交已启用')
  } catch (err) {
    if (!isPageCurrent(operation.generation)) return
    btn.disabled = false
    btn.textContent = original
    showToast(`启用失败:${readErrorText(err)}`)
  } finally {
    if (socialEnableOperation === operation) socialEnableOperation = null
  }
}

export async function initA2AAgentsTab() {
  const list = document.getElementById('a2a-agents-list')
  if (!list) return

  const pane = document.querySelector?.('.dash-pane[data-pane="a2a-agents"]')
  if (!pane || !/** @type {HTMLElement} */ (pane).hidden) await refresh()
  else deactivateA2AAgentsTab()
  if (initializedList === list) return
  initializedList = list

  // Wire all event handlers ONCE.
  document.getElementById('a2a-add-btn')?.addEventListener('click', openAddModal)
  document.getElementById('a2a-add-form')?.addEventListener('submit', onPreviewSubmit)
  document.getElementById('a2a-install-confirm')?.addEventListener('click', onInstallConfirm)
  document.getElementById('a2a-install-cancel')?.addEventListener('click', closeAddModal)
  document.getElementById('a2a-add-close')?.addEventListener('click', closeAddModal)
  // ✕ in modal header (any stage) + backdrop click (click outside the
  // content area). HTML <dialog> doesn't close on backdrop click by
  // default — event target === the dialog itself only when the click
  // landed on the backdrop (not on any descendant); use that as the
  // signal. Esc uses the same owner-invalidating close handlers below.
  document.getElementById('a2a-add-modal-close')?.addEventListener('click', closeAddModal)
  document.getElementById('a2a-add-modal')?.addEventListener('click', (e) => {
    if (e.target instanceof HTMLDialogElement) closeAddModal()
  })
  document.getElementById('a2a-test-modal-close')?.addEventListener('click', closeTestModal)
  document.getElementById('a2a-test-modal')?.addEventListener('click', (e) => {
    if (e.target instanceof HTMLDialogElement) closeTestModal()
  })
  document.getElementById('a2a-activity-close')?.addEventListener('click', closeActivityDrawer)
  document.getElementById('a2a-test-inbound')?.addEventListener('click', () => runTest(false))
  document.getElementById('a2a-test-outbound')?.addEventListener('click', () => runTest(true))
  document.getElementById('a2a-test-close')?.addEventListener('click', closeTestModal)
  // Delegated click handler on the list container (attached ONCE; not per
  // refresh — duplicating would multiply calls per click).
  list.addEventListener('click', onCardAction)

  document.getElementById('fd-hero-status')?.addEventListener('click', onForageRetry)
  document.getElementById('fd-inbound-note')?.addEventListener('click', onForageRetry)
  document.getElementById('fd-social-note')?.addEventListener('click', onSocialNoteClick)
  document.getElementById('fd-connect-btn')?.addEventListener('click', () => {
    const details = document.querySelector?.('#fd-net > details')
    if (details) /** @type {HTMLDetailsElement} */ (details).open = true
    document.getElementById('fd-pair-start')?.focus()
  })
  for (const [id, close] of /** @type {Array<[string, () => void]>} */ ([['a2a-add-modal', closeAddModal], ['a2a-test-modal', closeTestModal]])) {
    const modal = document.getElementById(id)
    modal?.addEventListener('cancel', event => { event.preventDefault(); close() })
    modal?.addEventListener('close', () => {
      // The browser may deliver an old close event after the dialog reopened.
      if (modal instanceof HTMLDialogElement && !modal.open) {
        if (id === 'a2a-add-modal') invalidateAddSession()
        else testSession = null
      }
    })
  }
  document.getElementById('a2a-add-preview')?.addEventListener('input', syncInstallButton)
  // 觅食台 — inbound toggle, pairing.
  document.getElementById('fd-inbound-toggle')?.addEventListener('click', onInboundToggle)
  document.getElementById('fd-pair-start')?.addEventListener('click', onPairStart)
  document.getElementById('fd-pair-accept')?.addEventListener('click', onPairAccept)
  initHuntBag()
  initPeople()
}

export async function refresh() {
  active = true
  const generation = pageGeneration
  const request = ++refreshGeneration
  /**
   * @param {import('../daemon-client.js').V1Key} call
   * @param {string} key
   */
  const read = async (call, key) => {
    try {
      const data = /** @type {any} */ (await v1(invokeApi, call))
      if (!data || (key && !Array.isArray(data[key]))) throw new Error('返回内容不完整')
      if (call === V1.social.inbound && typeof data.enabled !== 'boolean') throw new Error('返回内容不完整')
      return { data, error: '' }
    } catch (err) { return { data: null, error: readErrorText(err) } }
  }
  const [list, inbound, health, info] = await Promise.all([
    read(V1.a2a.list, 'agents'), read(V1.social.inbound, ''),
    read(V1.health.get, 'subsystems'), read(V1.a2a.info, ''),
    refreshHuntBag(), refreshPeople(),
  ])
  if (!isPageCurrent(generation) || request !== refreshGeneration) return
  const banner = document.getElementById('a2a-server-banner')
  if (banner) renderServerBanner(info.data, banner)
  renderForageDesk({
    agents: list.data?.agents ?? null, agentsError: list.error,
    inbound: inbound.data, inboundError: inbound.error,
    socialOff: (health.data?.subsystems ?? []).some((/** @type {any} */ s) => s?.name === 'social' && s.state === 'off'),
  })
}

/**
 * Render the operator-visible "your A2A base URL is X" banner — so they
 * can share it with external agents without hunting through the Add
 * Agent modal.
 * @param {Record<string, any> | null} info
 * @param {HTMLElement} banner
 */
function renderServerBanner(info, banner) {
  if (!info) {
    banner.innerHTML = '<span class="dot off"></span> 暂时连不上 CC，请到首页检查连接。'
  } else if (!info.enabled) {
    banner.innerHTML = '<span class="dot off"></span> 觅食网还没开通。在 <code>agent-config.json</code> 里加上 <code>"a2a_listen": { "port": 8717 }</code>，再重启 CC。'
  } else {
    const url = String(info.base_url ?? '')
    banner.innerHTML = `<span class="dot on"></span> 你的 CC 在线，朋友的 CC 能找到它
      <details class="a2a-tech"><summary>接入地址</summary><code class="a2a-base-url">${escapeHtml(url)}/a2a/notify</code></details>`
  }
}

/**
 * Render the registered-agents cards into `list` (preserved verbatim
 * markup — `.a2a-agent-card`, `data-action`, ids — Playwright a2a.spec
 * depends on the `.empty` state text).
 * @param {Array<any>} agents
 * @param {HTMLElement} list
 */
function renderAgents(agents, list) {
  list.innerHTML = ''
  if (agents.length === 0) {
    list.innerHTML = '<li class="empty">还没连上朋友的 CC — 生成一个配对码念给朋友，就能连上。</li>'
    return
  }
  for (const a of agents) {
    const li = document.createElement('li')
    li.className = 'a2a-agent-card' + (a.paused ? ' paused' : '')
    li.dataset.id = a.id
    const inbound = a.counts?.inbound ?? 0
    const outbound = a.counts?.outbound ?? 0
    const exchanged = inbound + outbound > 0
      ? `收到 ${inbound} 条 · 送出 ${outbound} 条`
      : '还没有来往'
    li.innerHTML = `
      <header class="a2a-card-head">
        <span class="dot ${a.paused ? 'off' : 'on'}"></span>
        <strong>${escapeHtml(a.name)}</strong>
        <span class="plugin-name">${escapeHtml(a.id)}</span>
        ${a.paused ? '<span class="plugin-source">已暂停</span>' : ''}
      </header>
      <div class="a2a-card-counts">${exchanged}</div>
      <details class="a2a-tech"><summary>技术详情</summary><code>${escapeHtml(peerReach(a))}</code> · ↓ ${inbound} · ↑ ${outbound}</details>
      <div class="a2a-card-actions">
        <button class="btn ghost" data-action="pause" data-id="${escapeHtml(a.id)}">${a.paused ? '恢复' : '暂停'}</button>
        <button class="btn ghost" data-action="test" data-id="${escapeHtml(a.id)}">测试连通</button>
        <button class="btn ghost" data-action="activity" data-id="${escapeHtml(a.id)}">看往来</button>
        <button class="btn danger" data-action="remove" data-id="${escapeHtml(a.id)}">断开</button>
      </div>
    `
    if (agentMutations.has(String(a.id))) li.querySelectorAll('button').forEach(button => { button.disabled = true })
    list.appendChild(li)
  }
}

/**
 * Render the whole 觅食台 from live data.
 * @param {{ agents:Array<any>|null, inbound:any, socialOff?:boolean }} data
 */
/**
 * 伙伴的可达地址,一行人话。
 *
 * 六位配对码建立的对端**没有 url** —— 它的可达性在 transport/mailbox_addr/
 * relays 里。原先这里直接印 `a.url`,对信箱对端就渲染出字符串 "undefined",
 * 看着像装坏了。见 routes-a2a.list.test.ts(接口那半边的同一个洞)。
 */
/** @param {any} a */
export function peerReach(a) {
  if (a.url) return a.url
  if (a.transport === 'mailbox') {
    const hosts = (a.relays ?? [])
      .map((/** @type {string} */ u) => { try { return new URL(u).host } catch { return u } })
      .join('、')
    return hosts ? `信箱 · 经 ${hosts}` : '信箱 · 还没有中继'
  }
  return '没有地址'
}

/** @param {{ agents: Array<any> | null, agentsError?: string, inbound: any, inboundError?: string, socialOff?: boolean }} data */
export function renderForageDesk(data) {
  const agents = Array.isArray(data.agents) ? data.agents : null
  const status = document.getElementById('fd-hero-status')
  if (status) {
    status.innerHTML = agents
      ? `<span class="fd-status-line"><span>连着 <b>${agents.length} 位</b>朋友的 CC</span></span>`
      : renderReadError('朋友列表')
  }
  const note = document.getElementById('fd-social-note')
  if (note) {
    note.hidden = !data.socialOff
    note.innerHTML = data.socialOff ? renderSocialOffState('社交还没开。') : ''
  }

  const toggle = /** @type {HTMLButtonElement | null} */ (document.getElementById('fd-inbound-toggle'))
  const inboundNote = document.getElementById('fd-inbound-note')
  if (toggle) {
    const on = data.inbound?.enabled === true
    inboundAvailable = data.inbound != null
    toggle.disabled = !inboundAvailable || !!inboundOperation
    toggle.classList.toggle('fd-on', on)
    toggle.setAttribute('aria-checked', on ? 'true' : 'false')
    if (inboundNote && data.inbound == null) {
      inboundNote.hidden = false
      inboundNote.innerHTML = renderReadError('连接设置')
      inboundNote.dataset.readError = 'true'
    } else if (inboundNote?.dataset.readError) {
      inboundNote.hidden = true
      inboundNote.textContent = ''
      delete inboundNote.dataset.readError
    }
  }
  const peers = document.getElementById('fd-peers')
  const peersCount = document.getElementById('fd-peers-count')
  if (peers) {
    const shown = (agents ?? []).slice(0, 4)
    let html = shown.map(a => `<span class="fd-peer">${escapeHtml(lastGlyph(a.name || a.id))}</span>`).join('')
    if (agents && agents.length > 4) html += `<span class="fd-peer">+${agents.length - 4}</span>`
    peers.innerHTML = html
  }
  if (peersCount) peersCount.textContent = agents ? `连着 ${agents.length} 位朋友的 CC` : '朋友列表暂时读不到'
  const list = document.getElementById('a2a-agents-list')
  if (list) {
    if (agents) renderAgents(agents, list)
    else list.innerHTML = `<li class="empty">${renderReadError('朋友列表')}</li>`
  }
}

/**
 * Last visible glyph of a name (handles surrogate pairs) — for common CN
 * nicknames like 老王/小李 (老/小 + surname prefix pattern) this surfaces
 * the surname rather than the generic 老/小 prefix.
 * @param {string} s
 */
function lastGlyph(s) { const g = Array.from(String(s || '?')); return g[g.length - 1] || '?' }

// ── event handlers ────────────────────────────────────────────────────────

/** @param {MouseEvent} e */
async function onCardAction(e) {
  const target = /** @type {any} */ (e.target)?.closest?.('button[data-action]')
  if (!(target instanceof HTMLButtonElement) || target.disabled || !active) return
  const action = target.dataset.action
  if (action === 'social-enable') { await onSocialEnableClick(target); return }
  if (action === 'forage-retry') { await onForageRetry(e); return }
  const id = target.dataset.id
  if (!action || !id) return
  if (action === 'pause' || action === 'remove') {
    if (agentMutations.has(id)) return
    if (action === 'remove' && !armConfirm(target, '再点一次，确认断开')) return
    const card = target.closest('.a2a-agent-card')
    const wasPaused = card?.classList.contains('paused')
    const operation = { generation: pageGeneration }
    agentMutations.set(id, operation)
    card?.querySelectorAll('button').forEach(button => { button.disabled = true })
    try {
      await v1(invokeApi, action === 'pause' ? V1.a2a.pause : V1.a2a.remove, { body: action === 'pause' ? { id, paused: !wasPaused } : { id } })
      if (isPageCurrent(operation.generation)) await refresh()
    } catch (err) {
      if (isPageCurrent(operation.generation)) showToast(`${action === 'remove' ? '断开' : wasPaused ? '恢复' : '暂停'}失败：${readErrorText(err)}`)
    } finally {
      if (agentMutations.get(id) === operation) {
        agentMutations.delete(id)
        if (active) {
          document.querySelectorAll('.a2a-agent-card').forEach(currentCard => {
            if (currentCard instanceof HTMLElement && currentCard.dataset.id === id) currentCard.querySelectorAll('button').forEach(button => { button.disabled = false })
          })
        }
      }
    }
  } else if (action === 'activity') {
    await openActivityDrawer(id)
  } else if (action === 'test') {
    await openTestModal(id)
  }
}

async function onInboundToggle() {
  const toggle = /** @type {HTMLButtonElement | null} */ (document.getElementById('fd-inbound-toggle'))
  const note = document.getElementById('fd-inbound-note')
  if (!toggle || toggle.disabled || !active || inboundOperation) return
  const operation = { generation: pageGeneration }
  inboundOperation = operation
  toggle.disabled = true
  const next = !toggle.classList.contains('fd-on')
  try {
    const r = /** @type {any} */ (await v1(invokeApi, V1.social.setInbound, { body: { enabled: next } }))
    if (!isPageCurrent(operation.generation) || inboundOperation !== operation) return
    if (typeof r?.enabled !== 'boolean') throw new Error('返回内容不完整')
    const enabled = r.enabled
    toggle.classList.toggle('fd-on', enabled)
    toggle.setAttribute('aria-checked', enabled ? 'true' : 'false')
    if (note) {
      note.hidden = false
      note.textContent = r.restart_required
        ? (enabled ? '已开启，重启 CC 生效。' : '已关闭，重启 CC 生效。')
        : (enabled ? '已开启。' : '已关闭。')
    }
  } catch (err) {
    if (isPageCurrent(operation.generation) && note) { note.hidden = false; note.textContent = `切换失败：${readErrorText(err)}` }
  } finally {
    if (inboundOperation === operation) {
      inboundOperation = null
      const currentToggle = /** @type {HTMLButtonElement | null} */ (document.getElementById('fd-inbound-toggle'))
      if (active && currentToggle) currentToggle.disabled = !inboundAvailable
    }
  }
}

// 配对码 — start(生成 6 位码,完成靠后端轮询引擎异步收边)+ accept(同步出结果)。
// 码展示期间每 15s 拉一次 agent 列表,出现新条目即判定配对完成。

/** @type {ReturnType<typeof setInterval> | null} */
let pairCountdownTimer = null
/** @type {ReturnType<typeof setInterval> | null} */
let pairPollTimer = null
let pairGeneration = 0
/** @typedef {{ kind: 'start'|'accept', generation: number, pageGeneration: number, button: HTMLButtonElement|null, label: string|null }} PairOperation */
/** @type {PairOperation|null} */
let pairOperation = null
/** @type {{ generation: number, pageGeneration: number }|null} */
let pairPollRequest = null

const PAIR_FAIL_COPY = /** @type {Record<string, string>} */ ({
  expired_or_wrong: '码不对或已过期 —— 让朋友重新生成一个试试',
  self_pair: '这是你自己的码，不能和自己配对',
  id_conflict: '对方的名字和你已有的朋友冲突 —— 让对方改名后重试',
  relay_drop_failed: '中继暂时联系不上，稍后再试',
})

/** @param {unknown} err */
function pairErrText(err) {
  const msg = err instanceof Error ? err.message : String(err)
  if (msg === 'pairing_not_wired') return '配对功能未启用 —— 先在本页启用社交，重启 CC 后再试。'
  return `配对失败：${msg}`
}

/** @param {HTMLElement | null} note @param {string} text @param {'success' | 'error'} [state] */
function showPairNote(note, text, state = 'error') {
  if (!note) return
  note.hidden = false
  note.textContent = text
  note.classList.toggle('status-success', state === 'success')
  note.classList.toggle('status-error', state === 'error')
  note.setAttribute('role', 'status')
}

function stopPairTimers() {
  // Clearing intervals cannot cancel an already dispatched read.
  pairGeneration++
  pairPollRequest = null
  if (pairCountdownTimer !== null) { clearInterval(pairCountdownTimer); pairCountdownTimer = null }
  if (pairPollTimer !== null) { clearInterval(pairPollTimer); pairPollTimer = null }
}

function hidePairPanel() {
  const panel = document.getElementById('fd-pair-panel')
  if (panel) { panel.hidden = true; panel.innerHTML = '' }
}

function releasePairOperation() {
  const operation = pairOperation
  pairOperation = null
  if (operation?.button) {
    operation.button.disabled = false
    operation.button.textContent = operation.label
  }
}

function deactivatePairing() {
  stopPairTimers()
  releasePairOperation()
  hidePairPanel()
  const note = document.getElementById('fd-pair-note')
  if (note) { note.hidden = true; note.textContent = '' }
}

/** @param {number} generation @param {number} currentPageGeneration */
function isPairCurrent(generation, currentPageGeneration) {
  return isPageCurrent(currentPageGeneration) && pairGeneration === generation
}

/** @param {PairOperation} operation */
function isPairOperationCurrent(operation) {
  return pairOperation === operation && isPairCurrent(operation.generation, operation.pageGeneration)
}

/** @param {'start'|'accept'} kind @param {HTMLButtonElement|null} button */
function beginPairOperation(kind, button) {
  if (!active || pairOperation?.kind === kind) return null
  // Switching between generating and accepting abandons the old UI result.
  stopPairTimers()
  releasePairOperation()
  hidePairPanel()
  const operation = { kind, generation: pairGeneration, pageGeneration, button, label: button?.textContent ?? null }
  pairOperation = operation
  if (button) { button.disabled = true; if (kind === 'accept') button.textContent = '配对中…' }
  const note = document.getElementById('fd-pair-note')
  if (note) { note.hidden = true; note.textContent = '' }
  return operation
}

async function onPairStart() {
  const note = document.getElementById('fd-pair-note')
  const btn = /** @type {HTMLButtonElement | null} */ (document.getElementById('fd-pair-start'))
  const operation = beginPairOperation('start', btn)
  if (!operation) return
  try {
    // A failed snapshot cannot safely distinguish a new friend from an old one.
    const before = /** @type {{agents?:Array<any>}|null} */ (await v1(invokeApi, V1.a2a.list).catch(() => null))
    if (!isPairOperationCurrent(operation)) return
    if (!Array.isArray(before?.agents)) {
      showPairNote(note, '暂时读不到现有朋友列表，稍后再试')
      return
    }
    const knownIds = new Set(before.agents.map(a => String(a.id)))
    const r = /** @type {{ok?:boolean, code?:string, expiresAt?:number, reason?:string}} */ (
      await v1(invokeApi, V1.pair.start))
    if (!isPairOperationCurrent(operation)) return
    if (!r?.ok) {
      showPairNote(note, PAIR_FAIL_COPY[String(r?.reason)] ?? `配对失败：${String(r?.reason ?? '未知错误')}`)
      return
    }
    const expiresAt = Number(r.expiresAt) || 0
    renderPairPanel(String(r.code ?? ''), expiresAt, operation.generation, operation.pageGeneration)
    // Rendering an already expired code invalidates this operation too.
    if (!isPairOperationCurrent(operation)) return
    pairCountdownTimer = setInterval(() => updatePairCountdown(expiresAt, operation.generation, operation.pageGeneration), 1000)
    pairPollTimer = setInterval(() => { checkPairLanded(knownIds, operation.generation, operation.pageGeneration).catch(() => {}) }, 15_000)
  } catch (err) {
    if (isPairOperationCurrent(operation)) showPairNote(note, pairErrText(err))
  } finally {
    if (pairOperation === operation) releasePairOperation()
  }
}

/** @param {string} code @param {number} expiresAt @param {number} generation @param {number} currentPageGeneration */
function renderPairPanel(code, expiresAt, generation, currentPageGeneration) {
  const panel = document.getElementById('fd-pair-panel')
  if (!panel) return
  panel.hidden = false
  panel.innerHTML = `<div class="fd-pair-code">${escapeHtml(code)}</div>` +
    `<div class="fd-pair-cap">把这六位码给朋友，对方在觅食页输入就能连接。</div>` +
    `<div class="fd-pair-count" id="fd-pair-countdown"></div>`
  updatePairCountdown(expiresAt, generation, currentPageGeneration)
}

/** @param {number} expiresAt @param {number} generation @param {number} currentPageGeneration */
function updatePairCountdown(expiresAt, generation, currentPageGeneration) {
  if (!isPairCurrent(generation, currentPageGeneration)) return
  const left = Math.floor((expiresAt - Date.now()) / 1000)
  if (left <= 0) {
    stopPairTimers()
    hidePairPanel()
    const note = document.getElementById('fd-pair-note')
    showPairNote(note, '配对码已过期 —— 需要时再生成一个。')
    return
  }
  const el = document.getElementById('fd-pair-countdown')
  if (el) el.textContent = `有效期还剩 ${Math.floor(left / 60)} 分 ${left % 60} 秒`
}

/**
 * 轮询判定:agent 列表出现快照之外的新 id ⇒ 对方接受了码,配对完成。
 * @param {Set<string>} knownIds
 * @param {number} [generation]
 * @param {number} [currentPageGeneration]
 */
async function checkPairLanded(knownIds, generation = pairGeneration, currentPageGeneration = pageGeneration) {
  if (!isPairCurrent(generation, currentPageGeneration)) return
  if (pairPollRequest?.generation === generation && pairPollRequest.pageGeneration === currentPageGeneration) return
  const request = { generation, pageGeneration: currentPageGeneration }
  pairPollRequest = request
  try {
    const r = /** @type {{agents?:Array<any>}|null} */ (await v1(invokeApi, V1.a2a.list).catch(() => null))
    if (pairPollRequest !== request || !isPairCurrent(generation, currentPageGeneration)) return
    const fresh = (r?.agents ?? []).find(a => !knownIds.has(String(a.id)))
    if (!fresh) return
    stopPairTimers()
    hidePairPanel()
    const note = document.getElementById('fd-pair-note')
    showPairNote(note, `配对成功：已和 ${fresh.name || fresh.id} 成为邻居`, 'success')
    refresh().catch(() => {})
  } finally {
    // A previous poll cannot unlock a newer generation's pending read.
    if (pairPollRequest === request) pairPollRequest = null
  }
}

async function onPairAccept() {
  if (!active || pairOperation?.kind === 'accept') return
  const input = /** @type {HTMLInputElement | null} */ (document.getElementById('fd-pair-code'))
  const note = document.getElementById('fd-pair-note')
  const btn = /** @type {HTMLButtonElement | null} */ (document.getElementById('fd-pair-accept'))
  const submittedValue = String(input?.value ?? '')
  const code = submittedValue.trim()
  if (!/^\d{6}$/.test(code)) {
    showPairNote(note, '配对码是 6 位数字')
    return
  }
  const operation = beginPairOperation('accept', btn)
  if (!operation) return
  try {
    const r = /** @type {{ok?:boolean, peer?:{self_id?:string, name?:string}, reason?:string}} */ (
      await v1(invokeApi, V1.pair.accept, { body: { code } }))
    if (!isPairOperationCurrent(operation)) return
    if (r?.ok) {
      stopPairTimers()
      hidePairPanel()
      showPairNote(note, `配对成功：已和 ${r.peer?.name ?? r.peer?.self_id ?? '对方'} 成为邻居`, 'success')
      if (input && input.value === submittedValue) input.value = ''
      refresh().catch(() => {})
    } else {
      showPairNote(note, PAIR_FAIL_COPY[String(r?.reason)] ?? `配对失败：${String(r?.reason ?? '未知错误')}`)
    }
  } catch (err) {
    if (isPairOperationCurrent(operation)) showPairNote(note, pairErrText(err))
  } finally {
    if (pairOperation === operation) releasePairOperation()
  }
}

// Test seams — onInboundToggle is module-private (wired via addEventListener
// in initA2AAgentsTab), so unit tests reach it through these thin re-exports
// rather than simulating real DOM events.
export const __onInboundToggleForTest = onInboundToggle
export const __onSocialNoteClickForTest = onSocialNoteClick
export const __onPairStartForTest = onPairStart
export const __onPairAcceptForTest = onPairAccept
export const __checkPairLandedForTest = checkPairLanded
export const __stopPairTimersForTest = stopPairTimers

// ── Test modal ────────────────────────────────────────────────────────────
// Lets the operator validate either direction of the A2A loop without
// dropping to the CLI. Inbound: posts via daemon to its own /a2a/notify
// (notification lands in WeChat chat). Outbound: posts to the registered
// agent's URL via /v1/a2a/send.

let testAgentId = ''

/** @param {string} id */
async function openTestModal(id) {
  if (!active) return
  const modal = document.getElementById('a2a-test-modal')
  if (!(modal instanceof HTMLDialogElement)) return
  testSession = { id, generation: pageGeneration }
  const title = document.getElementById('a2a-test-title')
  if (title) title.textContent = `测试连通 · ${id}`
  const textInput = /** @type {HTMLInputElement | null} */ (document.getElementById('a2a-test-text'))
  if (textInput) textInput.value = `test from ${id} via wechat-cc`
  const result = document.getElementById('a2a-test-result')
  if (result) { result.textContent = ''; result.className = 'a2a-test-result' }
  if (!modal.open) modal.showModal()
  syncTestButtons()
}
/**
 * @param {TestSession | null} session
 * @returns {session is TestSession}
 */
function isTestCurrent(session) {
  const modal = document.getElementById('a2a-test-modal')
  return !!session && testSession === session && isPageCurrent(session.generation)
    && modal instanceof HTMLDialogElement && modal.open
}
function syncTestButtons() {
  if (!isTestCurrent(testSession)) return
  for (const id of ['a2a-test-inbound', 'a2a-test-outbound']) {
    const button = /** @type {HTMLButtonElement | null} */ (document.getElementById(id))
    if (button) button.disabled = testSending.has(/** @type {TestSession} */ (testSession).id)
  }
}

/** @param {boolean} outbound */
async function runTest(outbound) {
  const session = testSession
  if (!isTestCurrent(session) || testSending.has(session.id)) return
  const textInput = /** @type {HTMLInputElement | null} */ (document.getElementById('a2a-test-text'))
  const result = document.getElementById('a2a-test-result')
  if (!result) return
  const text = textInput?.value || `test from ${session.id} via wechat-cc`
  const operation = {}
  testSending.set(session.id, operation)
  syncTestButtons()
  result.textContent = 'sending…'
  result.className = 'a2a-test-result pending'
  try {
    const r = /** @type {any} */ (await v1(invokeApi, V1.a2a.test, { body: { agent_id: session.id, text, outbound } }))
    if (!isTestCurrent(session)) return
    if (r?.ok) {
      const dir = r.direction === 'in' ? 'inbound' : 'outbound'
      const status = r.http_status ? ` (HTTP ${r.http_status})` : ''
      result.textContent = `${dir} delivered${status}` + (r.direction === 'in' ? ` — check your WeChat chat for [A2A:${session.id}] ${text}` : '')
      result.className = 'a2a-test-result ok'
    } else {
      const status = r?.http_status ? ` (HTTP ${r.http_status})` : ''
      result.textContent = `${r?.direction ?? 'test'} failed: ${r?.error ?? 'unknown error'}${status}`
      result.className = 'a2a-test-result fail'
    }
    if (isTestCurrent(session)) refresh().catch(() => {})
  } catch (err) {
    if (!isTestCurrent(session)) return
    result.textContent = `request failed: ${readErrorText(err)}`
    result.className = 'a2a-test-result fail'
  } finally {
    if (testSending.get(session.id) === operation) testSending.delete(session.id)
    syncTestButtons()
  }
}

function closeTestModal() {
  testSession = null
  const modal = document.getElementById('a2a-test-modal')
  if (modal instanceof HTMLDialogElement && modal.open) modal.close()
}

function openAddModal() {
  if (!active) return
  const modal = document.getElementById('a2a-add-modal')
  if (!(modal instanceof HTMLDialogElement)) return
  const preview = /** @type {HTMLElement | null} */ (modal.querySelector('#a2a-add-preview'))
  const success = /** @type {HTMLElement | null} */ (modal.querySelector('#a2a-add-success'))
  const form    = /** @type {HTMLFormElement | null} */ (modal.querySelector('#a2a-add-form'))
  if (preview) preview.hidden = true
  if (success) success.hidden = true
  if (form) { form.hidden = false; form.reset() }
  invalidateAddSession()
  addSession = { generation: pageGeneration }
  const submit = /** @type {HTMLButtonElement | null | undefined} */ (form?.querySelector('button[type="submit"]'))
  if (submit) { submit.disabled = false; submit.textContent = '看看是谁 →' }
  syncInstallButton()
  if (!modal.open) modal.showModal()
}

function invalidateAddSession() {
  addSession = null
  previewOperation = null
  previewedCard = null
  previewedUrl = ''
}
/**
 * @param {AddSession | null} session
 * @returns {session is AddSession}
 */
function isAddCurrent(session) {
  const modal = document.getElementById('a2a-add-modal')
  return !!session && addSession === session && isPageCurrent(session.generation)
    && modal instanceof HTMLDialogElement && modal.open
}
function syncInstallButton() {
  const preview = document.getElementById('a2a-add-preview')
  const id = /** @type {HTMLInputElement | null | undefined} */ (preview?.querySelector('input[name="id"]'))?.value?.trim() ?? ''
  const button = /** @type {HTMLButtonElement | null} */ (document.getElementById('a2a-install-confirm'))
  if (button) {
    button.disabled = addInstalling.has(id)
    button.textContent = button.disabled ? '连接中…' : '连上'
  }
}
/** @param {any} [refreshList] */
function closeAddModal(refreshList = true) {
  invalidateAddSession()
  const modal = document.getElementById('a2a-add-modal')
  if (modal instanceof HTMLDialogElement && modal.open) modal.close()
  if (refreshList && active) refresh().catch(() => {})
}

/** @param {SubmitEvent} e */
async function onPreviewSubmit(e) {
  e.preventDefault()
  const session = addSession
  if (!isAddCurrent(session) || previewOperation) return
  const operation = { session }
  previewOperation = operation
  const form = /** @type {HTMLFormElement} */ (e.target)
  const urlInput = /** @type {HTMLInputElement} */ (form.elements.namedItem('url'))
  const url = urlInput.value
  const submitBtn = /** @type {HTMLButtonElement | null} */ (form.querySelector('button[type="submit"]'))
  if (submitBtn) { submitBtn.disabled = true; submitBtn.textContent = '找它中…' }
  try {
    const resp = /** @type {Record<string, any>} */ (await v1(invokeApi, V1.a2a.preview, { body: { url } }))
    if (!isAddCurrent(session) || previewOperation !== operation) return
    if (resp && 'error' in resp) { showToast(String(resp.error)); return }
    previewedCard = resp
    previewedUrl = url

    const nameEl = document.getElementById('a2a-preview-name')
    const descEl = document.getElementById('a2a-preview-description')
    const capsEl = document.getElementById('a2a-preview-capabilities')
    if (nameEl) nameEl.textContent = String(resp.name ?? '')
    if (descEl) descEl.textContent = String(resp.description ?? '')
    if (capsEl) {
      capsEl.innerHTML = ''
      const caps = Array.isArray(resp.capabilities) ? resp.capabilities : []
      for (const c of caps) {
        const li = document.createElement('li')
        li.textContent = `${c.name}${c.description ? ' — ' + c.description : ''}`
        capsEl.appendChild(li)
      }
    }

    form.hidden = true
    const preview = /** @type {HTMLElement | null} */ (document.getElementById('a2a-add-preview'))
    if (preview) {
      preview.hidden = false
      const idInput = /** @type {HTMLInputElement | null} */ (preview.querySelector('input[name="id"]'))
      if (idInput) idInput.value = slugify(String(resp.name ?? ''))
    }
    syncInstallButton()
  } catch (err) {
    if (isAddCurrent(session)) showToast(`没找到对方的 CC：${readErrorText(err)}`)
  } finally {
    if (previewOperation === operation) {
      previewOperation = null
      if (isAddCurrent(session) && submitBtn) { submitBtn.disabled = false; submitBtn.textContent = '看看是谁 →' }
    }
  }
}

async function onInstallConfirm() {
  const session = addSession
  if (!isAddCurrent(session)) return
  const preview = /** @type {HTMLElement | null} */ (document.getElementById('a2a-add-preview'))
  if (!preview || preview.hidden || !previewedCard) return
  const idInput = /** @type {HTMLInputElement | null} */ (preview.querySelector('input[name="id"]'))
  const keyInput = /** @type {HTMLInputElement | null} */ (preview.querySelector('input[name="outbound_key"]'))
  const id = idInput?.value?.trim() ?? ''
  const outboundKey = keyInput?.value?.trim() ?? ''
  if (!id) { showToast('先给它起个短名（英文或数字）。'); return }

  if (addInstalling.has(id)) return
  const operation = {}
  addInstalling.set(id, operation)
  const card = previewedCard
  const url = previewedUrl
  const confirmBtn = document.getElementById('a2a-install-confirm')
  if (confirmBtn instanceof HTMLButtonElement) { confirmBtn.disabled = true; confirmBtn.textContent = '连接中…' }
  try {
    const r = /** @type {Record<string, any>} */ (await v1(invokeApi, V1.a2a.install, { body: {
      id,
      name: /** @type {any} */ (card).name,
      url,
      outbound_api_key: outboundKey,
    } }))
    if (!isAddCurrent(session)) return
    if (!r || !r.ok) {
      showToast(String(r?.error ?? 'install failed'))
      return
    }
    const info = /** @type {Record<string, any>} */ (await v1(invokeApi, V1.a2a.info).catch(() => null))
    if (!isAddCurrent(session)) return
    preview.hidden = true
    const success = /** @type {HTMLElement | null} */ (document.getElementById('a2a-add-success'))
    if (success) success.hidden = false
    const curlPre = document.getElementById('a2a-add-curl')
    if (curlPre) {
      const baseUrl = info?.base_url ?? '<wechat-cc-base-url>'
      curlPre.textContent =
        `curl -X POST ${baseUrl}/a2a/notify \\\n` +
        `  -H "Authorization: Bearer ${r.inbound_api_key}" \\\n` +
        `  -H "Content-Type: application/json" \\\n` +
        `  -d '{"agent_id":"${id}","text":"hello"}'`
    }
  } catch (err) {
    if (isAddCurrent(session)) showToast(`没连上：${readErrorText(err)}`)
  } finally {
    if (addInstalling.get(id) === operation) addInstalling.delete(id)
    if (isAddCurrent(addSession)) syncInstallButton()
  }
}

/** @param {string} id */
async function openActivityDrawer(id) {
  if (!active) return
  const generation = pageGeneration
  const revision = ++activityRevision
  const drawer = /** @type {HTMLElement | null} */ (document.getElementById('a2a-activity-drawer'))
  const titleEl = document.getElementById('a2a-activity-title')
  if (!drawer || !titleEl) return
  titleEl.textContent = `${id} · 最近往来`
  const ul = document.getElementById('a2a-activity-list')
  if (ul) ul.innerHTML = '<li class="empty">加载中…</li>'
  drawer.hidden = false

  /** @type {any} */
  let r
  try {
    r = await v1(invokeApi, V1.a2a.activity, { query: { agent_id: id, limit: 50 } })
    if (!Array.isArray(r?.events)) throw new Error('返回内容不完整')
  } catch (err) {
    if (isPageCurrent(generation) && activityRevision === revision && !drawer.hidden && ul) ul.innerHTML = `<li class="empty">往来记录暂时读不到：${escapeHtml(readErrorText(err))}</li>`
    return
  }
  if (!isPageCurrent(generation) || activityRevision !== revision || drawer.hidden || !ul) return
  ul.innerHTML = ''
  const events = r?.events ?? []
  if (events.length === 0) {
    ul.innerHTML = '<li class="empty">No activity yet.</li>'
  } else {
    for (const ev of events) {
      const li = document.createElement('li')
      li.className = `event ${ev.direction}`
      const arrow = ev.direction === 'in' ? '←' : '→'
      const statusNote = ev.status === 'ok' ? '' : ` [${ev.status}${ev.http_status ? ' ' + ev.http_status : ''}]`
      li.innerHTML = `<time>${escapeHtml(String(ev.ts))}</time> ${arrow} ${escapeHtml(String(ev.text))}${escapeHtml(statusNote)}`
      ul.appendChild(li)
    }
  }
}

function closeActivityDrawer() {
  activityRevision++
  const drawer = document.getElementById('a2a-activity-drawer')
  if (drawer) drawer.hidden = true
}

// ── utilities ─────────────────────────────────────────────────────────────

/** @param {string} s */
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, m => (
    /** @type {Record<string,string>} */ ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    })[m] ?? m
  ))
}

/** @param {string} s */
function slugify(s) {
  return String(s)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
}
