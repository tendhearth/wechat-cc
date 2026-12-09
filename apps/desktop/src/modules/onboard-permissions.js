// @ts-check
// onboard-permissions.js —— 引导页最后一步(#screen-service)的「系统权限」一块(2026-12-08,
// 设计稿 docs/superpowers/specs/2026-12-07-hub-watchdog-and-screen-design.md §3.1)。
//
// 权限只在设置时要一次,用的时候绝不再弹框。点「允许」⇒ 经宿主(operator 凭据,渲染进程拿不到)调
// POST /v1/permissions/request,由后台的 Tendhearth CC 自己弹系统授权框 —— 权限记在 Tendhearth CC 名下,
// 不是记在这个窗口上。只在 macOS 的 Tendhearth CC 上出现(GET /v1/permissions 的 runtime === 'app')。
import { V1, v1 } from '../daemon-client.js'

/** @typedef {(method: 'GET' | 'POST', path: string, body?: Record<string, unknown>) => Promise<unknown>} Call */
/** @typedef {'granted' | 'denied' | 'pending' | 'unsupported'} PermState */
/** @typedef {{ ok: true, runtime: 'app' | 'source' | 'unsupported', items: Record<'screen' | 'documents' | 'desktop' | 'downloads', { state: PermState }>, settingsUrls: { screen: string, folders: string } }} PermView */

const READ_TRIES = 3
export const ROWS = /** @type {const} */ ([
  {
    id: 'folders',
    items: ['documents', 'desktop', 'downloads'],
    title: '允许读文件夹（文稿、桌面、下载）',
    note: '你让 CC 找文件、读文件时才会去读。',
  },
  {
    id: 'screen',
    items: ['screen'],
    title: '允许看屏幕（出问题时给你截图）',
    note: '只在你让它截屏、或者它卡住需要给你看现场时才截。',
  },
])
export const ASKING = '请在弹出的框里点「允许」…'
export const PENDING_TEXT = '还没点。框不见了的话，点「打开系统设置」，在列表里打开 Tendhearth CC。'
export const DENIED_TEXT = '没有允许。要用的话，点「打开系统设置」，在列表里打开 Tendhearth CC。'

/** @param {string} tag @param {string} [cls] @param {string} [text] */
function el(tag, cls, text) {
  const n = document.createElement(tag)
  if (cls) n.className = cls
  if (text !== undefined) n.textContent = text
  return n
}
/** @param {string} cls @param {string} text @param {() => void} onClick */
function btn(cls, text, onClick) {
  const b = /** @type {HTMLButtonElement} */ (el('button', cls, text))
  b.type = 'button'
  b.addEventListener('click', onClick)
  return b
}

/** 一行的合并状态:全部允许 / 用不上 ⇒ granted;有被拒的 ⇒ denied;否则 pending。 @param {PermView} v @param {readonly string[]} items @returns {PermState} */
export function rowState(v, items) {
  const states = items.map(i => v.items[/** @type {keyof PermView['items']} */ (i)]?.state ?? 'pending')
  if (states.every(s => s === 'granted' || s === 'unsupported')) return 'granted'
  if (states.includes('denied')) return 'denied'
  return 'pending'
}

/** @param {unknown} x @returns {x is PermView} */
function isView(x) {
  return !!x && typeof x === 'object' && /** @type {{ ok?: unknown }} */ (x).ok === true && typeof /** @type {{ items?: unknown }} */ (x).items === 'object'
}

/**
 * @param {{ host: HTMLElement, call: Call, openUrl?: (url: string) => void }} deps
 */
export function mountOnboardPermissions(deps) {
  const { host } = deps
  host.hidden = true
  let started = false
  let seq = 0
  let failures = 0
  /** @type {PermView | null} */ let view = null
  /** @type {Record<string, { phase: 'idle' | 'busy' | 'error', asked?: boolean }>} */
  const ui = { folders: { phase: 'idle' }, screen: { phase: 'idle' } }

  function render() {
    if (!started || !view || view.runtime !== 'app') { host.hidden = true; return }
    const v = view
    /** @type {HTMLElement[]} */
    const parts = [el('h3', 'onboard-permissions-title', '系统权限'), el('p', 'onboard-permissions-note', '在这台电脑屏幕前点一次「允许」就好，之后不会再问。')]
    for (const row of ROWS) {
      const box = el('div', 'onboard-permissions-row')
      box.dataset.row = row.id
      const state = rowState(v, row.items)
      box.dataset.state = state
      const text = el('div', 'onboard-permissions-text')
      text.append(el('div', 'lab', row.title), el('div', 'sub', row.note))
      box.append(text)
      const u = ui[row.id]
      if (state === 'granted') box.append(el('span', 'onboard-permissions-ok', '已允许'))
      else if (u?.phase === 'busy') box.append(el('span', 'onboard-permissions-status', ASKING))
      else {
        const actions = el('div', 'onboard-permissions-actions')
        if (u?.phase === 'error') actions.append(el('p', 'onboard-permissions-status', '没能请求，请稍后再试。'))
        else if (u?.asked) actions.append(el('p', 'onboard-permissions-status', state === 'denied' ? DENIED_TEXT : PENDING_TEXT))
        actions.append(btn('btn primary', u?.asked ? '再试一次' : '允许', () => { void ask(row) }))
        if (u?.asked && deps.openUrl) {
          const url = row.id === 'screen' ? v.settingsUrls.screen : v.settingsUrls.folders
          actions.append(btn('btn ghost', '打开系统设置', () => deps.openUrl?.(url)))
        }
        box.append(actions)
      }
      parts.push(box)
    }
    host.replaceChildren(...parts)
    host.hidden = false
  }

  /** @param {(typeof ROWS)[number]} row */
  async function ask(row) {
    const u = ui[row.id]
    if (!u || u.phase === 'busy') return
    u.phase = 'busy'
    render()
    try {
      const r = await v1(deps.call, V1.permissions.request, { body: { items: [...row.items] } })
      if (isView(r)) view = r
      ui[row.id] = { phase: 'idle', asked: true }
    } catch {
      ui[row.id] = { phase: 'error', asked: u.asked ?? false }
    }
    render()
  }

  async function load() {
    const mine = ++seq
    try {
      const r = await v1(deps.call, V1.permissions.setup)
      if (mine !== seq || !started) return
      view = isView(r) ? r : null
    } catch {
      if (mine !== seq) return
      view = null
      // 后台刚起来时可能还读不到:下一次 sync(doctor 轮询)再问,最多 READ_TRIES 次。
      if (++failures < READ_TRIES) { started = false; host.hidden = true; return }
    }
    render()
  }

  return {
    /** @param {{ active: boolean, alive: boolean }} s */
    sync(s) {
      if (!s.active) { if (started) { started = false; seq++ } host.hidden = true; return }
      if (s.alive && !started) { started = true; void load() }
    },
  }
}
