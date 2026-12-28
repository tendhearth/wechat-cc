// @ts-check
/**
 * 聊天框里的模型菜单:写着这条对话现在由哪个服务、哪个模型在答,点开就能换(下一句开始)。
 * 读写的是主人那条对话 —— 这台只是手的时候整条走家里,读不到就直说,**绝不拿本机的默认模型顶上**。
 * 各服务有哪些模型跟手机问同一份;列不出来(家里版本旧、网关不通)也能照旧写模型 ID。
 */
import { V1, v1 } from '../daemon-client.js'

/** @typedef {{ mode:string, provider:string, model:string|null, globalModel:string|null, providers:Array<{id:string,name:string}> }} View */
/** @typedef {{ models:Array<{id:string,displayName?:string,description?:string}>, defaultModel?:string }} Catalog */
/** @typedef {(method:'GET'|'POST', path:string, body?:Record<string,unknown>)=>Promise<unknown>} Call */

/** 同 daemon 那边收的写法(routes-owner-chat-model.ts)。 */
const MODEL_ID = /^[A-Za-z0-9._/:[\]-]{1,120}$/
const RETRY_MS = 15_000
const FOCUS_REFRESH_MS = 15_000
/** 这几种就是「这里没有主人对话可换」,整个收起来。 */
const ABSENT = new Set(['not_found', 'no_owner_chat', 'invalid_model_view'])
/** @type {Record<string,string>} */
const UNREACHABLE = { home_disconnected: '没连上家里', home_unsupported: '家里的 CC 版本较旧', not_own_computer: '这台还没设为你用的电脑' }
/** `<html data-desk-home-unavailable>` 的三种 ⇒ 上面的码。 @type {Record<string,string>} */
const HOME_CODE = { disconnected: 'home_disconnected', unsupported: 'home_unsupported', not_own: 'not_own_computer' }

const codeOf = (/** @type {unknown} */ error) => error instanceof Error ? error.message : String(error)

/** @param {unknown} raw @returns {View} */
function viewOf(raw) {
  const v = /** @type {Partial<View>|null} */ (raw && typeof raw === 'object' ? raw : null)
  if (typeof v?.provider !== 'string' || !Array.isArray(v.providers)) throw new Error('invalid_model_view')
  return {
    mode: typeof v.mode === 'string' ? v.mode : 'solo', provider: v.provider,
    model: typeof v.model === 'string' ? v.model : null, globalModel: typeof v.globalModel === 'string' ? v.globalModel : null,
    providers: v.providers.filter(p => typeof p?.id === 'string' && typeof p?.name === 'string'),
  }
}

/** @param {string} tag @param {string} cls @param {string} [text] */
function el(tag, cls, text) {
  const node = document.createElement(tag)
  node.className = cls
  if (text !== undefined) node.textContent = text
  if (node instanceof HTMLButtonElement) node.type = 'button'
  return node
}

/** @param {HTMLElement} host @param {Call} call */
export function mountChatModelMenu(host, call) {
  host.hidden = true
  host.innerHTML = `
    <button id="converse-model" class="chat-model-trigger" type="button" aria-haspopup="dialog" aria-expanded="false" aria-controls="converse-model-panel"><span class="chat-model-label" aria-live="polite"></span><span class="chat-model-chevron" aria-hidden="true">⌄</span></button>
    <div id="converse-model-panel" class="chat-model-panel" role="dialog" aria-label="这条对话用哪个模型" hidden>
      <p class="chat-model-note" role="status" hidden></p>
      <div class="chat-model-services" role="group" aria-label="服务"></div>
      <div class="chat-model-list" role="radiogroup" aria-label="模型"></div>
      <form class="chat-model-custom"><input aria-label="模型 ID" placeholder="或者直接写模型 ID" maxlength="120" spellcheck="false" autocomplete="off" /><button type="submit">用这个</button></form>
      <p class="chat-model-scope">换了从下一句开始用。微信和手机里的这条对话也一样。</p>
    </div>`
  /** @template {HTMLElement} T @param {string} selector */
  const find = selector => /** @type {T} */ (host.querySelector(selector))
  const trigger = /** @type {HTMLButtonElement} */ (find('.chat-model-trigger'))
  const label = find('.chat-model-label'), panel = find('.chat-model-panel'), note = find('.chat-model-note')
  const services = find('.chat-model-services'), list = find('.chat-model-list')
  const form = /** @type {HTMLFormElement} */ (find('.chat-model-custom'))
  const input = /** @type {HTMLInputElement} */ (form.querySelector('input'))
  const submit = /** @type {HTMLButtonElement} */ (form.querySelector('button'))

  /** @type {View|null} */ let view = null
  /** 读不到时的原因码;'' = 读到了或还没读。 */
  let problem = ''
  /** 菜单里正在看哪个服务(还没换过去)。 */
  let viewing = ''
  /** @type {Map<string, Catalog|'loading'|'failed'>} */ const catalogs = new Map()
  let saving = false
  let message = ''
  let revision = 0
  let readAt = 0
  /** @type {ReturnType<typeof setTimeout>|undefined} */ let retry

  const homeProblem = () => HOME_CODE[document.documentElement.getAttribute('data-desk-home-unavailable') ?? ''] ?? ''
  const stopped = () => document.documentElement.hasAttribute('data-desk-cc-stopped')
  const catalogOf = (/** @type {string} */ provider) => {
    const c = catalogs.get(provider)
    return typeof c === 'object' ? c : undefined
  }
  const modelName = (/** @type {string} */ provider, /** @type {string} */ id) =>
    catalogOf(provider)?.models.find(m => m.id === id)?.displayName || id
  const serviceName = (/** @type {string} */ id) => view?.providers.find(p => p.id === id)?.name ?? id
  /** 「跟随默认」现在指的是谁;说不出来 ⇒ ''。 @param {string} provider */
  const defaultHint = provider => {
    const id = (provider === view?.provider ? view.globalModel : null) ?? catalogOf(provider)?.defaultModel
    return id ? modelName(provider, id) : catalogOf(provider)?.models.find(m => m.id === 'default')?.description ?? ''
  }

  function labelText() {
    const home = homeProblem()
    if (home) return UNREACHABLE[home] ?? ''
    if (saving) return '正在换…'
    if (problem) return UNREACHABLE[problem] ?? '读不到模型'
    if (!view) return ''
    if (view.mode !== 'solo') return '几个一起答'
    const id = view.model ?? view.globalModel
    return `${serviceName(view.provider)} · ${id ? modelName(view.provider, id) : '默认模型'}`
  }

  function noteText() {
    if (message) return message
    if (view && view.mode !== 'solo') return '现在是几个一起答，选一个就改成由它单独答。'
    const c = catalogs.get(viewing)
    return c === 'loading' ? '正在读有哪些模型…' : c === 'failed' ? '列不出这个服务的模型，可以直接写模型 ID。' : ''
  }

  /** @param {string|null} id @param {string} text @param {string} [hint] */
  function option(id, text, hint) {
    const button = /** @type {HTMLButtonElement} */ (el('button', 'chat-model-option', text))
    const checked = view?.mode === 'solo' && viewing === view.provider && id === view.model
    button.dataset.model = id ?? ''
    button.setAttribute('role', 'radio')
    button.setAttribute('aria-checked', String(checked))
    button.disabled = saving
    if (hint) button.append(el('small', '', hint))
    button.addEventListener('click', () => { if (checked) close(true); else void save(viewing, id) })
    return button
  }

  function render() {
    const text = labelText()
    host.hidden = !text || stopped() || (!!problem && ABSENT.has(problem))
    if (label.textContent !== text) label.textContent = text
    trigger.title = problem || homeProblem() ? text : `这条对话现在由 ${text} 来答`
    trigger.toggleAttribute('data-problem', !!problem)
    trigger.disabled = !!homeProblem()
    if (host.hidden || problem || homeProblem() || !view) { close(); return }
    if (panel.hidden) return
    const focused = panel.contains(document.activeElement) ? /** @type {HTMLElement} */ (document.activeElement).dataset : null
    const words = noteText()
    if (note.textContent !== words) note.textContent = words
    note.hidden = !words
    services.hidden = view.providers.length < 2
    services.replaceChildren(...view.providers.map(p => {
      const button = /** @type {HTMLButtonElement} */ (el('button', 'chat-model-service', p.name))
      button.dataset.provider = p.id
      button.setAttribute('aria-pressed', String(p.id === viewing))
      button.disabled = saving
      button.addEventListener('click', () => { message = ''; look(p.id) })
      return button
    }))
    const models = (catalogOf(viewing)?.models ?? []).filter(m => m.id && m.id !== 'default')
    const pinned = viewing === view.provider ? view.model : null
    const top = list.scrollTop
    list.replaceChildren(
      option(null, '跟随默认', defaultHint(viewing)),
      ...(pinned && !models.some(m => m.id === pinned) ? [option(pinned, pinned)] : []),
      ...models.map(m => option(m.id, m.displayName || m.id, m.displayName && m.displayName !== m.id ? m.id : m.description)),
    )
    list.scrollTop = top
    input.disabled = submit.disabled = saving
    if (!focused || panel.contains(document.activeElement)) return
    const same = [...panel.querySelectorAll('button')].find(b => !b.disabled
      && (focused.provider !== undefined ? b.dataset.provider === focused.provider : focused.model !== undefined && b.dataset.model === focused.model))
    if (same) same.focus()
    else panel.focus()
  }

  /** @param {string} provider */
  async function loadCatalog(provider) {
    if (!catalogOf(provider)) catalogs.set(provider, 'loading')
    try {
      const raw = /** @type {{catalog?:Catalog}|null} */ (await v1(call, V1.workbench.models, { query: new URLSearchParams({ providerId: provider }) }))
      const models = raw?.catalog?.models
      if (!raw?.catalog || !Array.isArray(models)) throw new Error('model_catalog_unavailable')
      catalogs.set(provider, { ...raw.catalog, models: models.filter(m => typeof m?.id === 'string') })
    } catch { if (!catalogOf(provider)) catalogs.set(provider, 'failed') }
    render()
  }

  /** @param {string} provider */
  function look(provider) {
    viewing = provider
    input.value = ''
    void loadCatalog(provider)
    render()
  }

  async function refresh() {
    if (saving) return
    const mine = ++revision
    clearTimeout(retry)
    try {
      const next = viewOf(await v1(call, V1.matter.ownerChatModel))
      if (mine !== revision) return
      view = next
      problem = ''
      readAt = Date.now()
    } catch (error) {
      if (mine !== revision) return
      // 读不到就不留着上次的:家里可能已经换过了。
      view = null
      problem = codeOf(error)
      if (!ABSENT.has(problem)) retry = setTimeout(() => { if (!stopped()) void refresh() }, RETRY_MS)
    }
    render()
  }

  /** @param {string} provider @param {string|null} model */
  async function save(provider, model) {
    if (saving) return
    saving = true
    revision++
    clearTimeout(retry)
    message = '正在换…'
    render()
    const applied = (/** @type {View} */ v) => v.mode === 'solo' && v.provider === provider && v.model === model
    let failed = ''
    try {
      const next = viewOf(await v1(call, V1.matter.setOwnerChatModel, { body: { provider, model } }))
      view = next
      if (!applied(next)) failed = 'not_applied'
    } catch (error) {
      failed = codeOf(error)
      // 回话可能只是丢在路上:再读一次,已经换成了就算换成。
      try {
        view = viewOf(await v1(call, V1.matter.ownerChatModel))
        if (applied(view)) failed = ''
      } catch (again) { view = null; problem = codeOf(again) }
    }
    saving = false
    readAt = Date.now()
    message = !failed ? '' : UNREACHABLE[failed] ? `${UNREACHABLE[failed]}，没换成。`
      : failed === 'unknown_provider' ? '这个服务现在没接上，没换成。' : '没换成，稍后再试。'
    if (failed && view) { viewing = provider; panel.hidden = false; trigger.setAttribute('aria-expanded', 'true') }
    if (problem) retry = setTimeout(() => { void refresh() }, RETRY_MS)
    if (!failed) close(panel.contains(document.activeElement) || document.activeElement === document.body)
    render()
  }

  /** @param {boolean} [restore] */
  function close(restore = false) {
    if (!panel.hidden) message = ''
    panel.hidden = true
    trigger.setAttribute('aria-expanded', 'false')
    if (restore && !host.hidden) trigger.focus()
  }

  async function open() {
    if (saving) { panel.hidden = false; trigger.setAttribute('aria-expanded', 'true'); render(); return }
    if (!view) { await refresh(); if (!view) return }
    panel.hidden = false
    trigger.setAttribute('aria-expanded', 'true')
    look(view.provider)
    ;(/** @type {HTMLElement|null} */ (list.querySelector('[aria-checked="true"]')) ?? panel).focus()
    // 先给手头这份,再核一次:手机或微信上可能刚换过。
    await refresh()
    if (view && !panel.hidden && !view.providers.some(p => p.id === viewing)) look(view.provider)
  }

  panel.tabIndex = -1
  trigger.addEventListener('click', () => { if (panel.hidden) void open(); else close() })
  form.addEventListener('submit', event => {
    event.preventDefault()
    const id = input.value.trim()
    if (!id || saving) return
    if (!MODEL_ID.test(id)) { message = '模型 ID 只能有字母、数字和 . _ / : - [ ]，不能有空格。'; render(); return }
    void save(viewing, id)
  })
  host.addEventListener('keydown', event => {
    if (panel.hidden) return
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(true); return }
    if ((event.key !== 'ArrowDown' && event.key !== 'ArrowUp') || !list.contains(document.activeElement)) return
    event.preventDefault()
    const buttons = [...list.querySelectorAll('button')]
    const at = buttons.findIndex(b => b === document.activeElement)
    buttons[(at + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length]?.focus()
  })
  document.addEventListener('pointerdown', event => {
    if (!panel.hidden && event.target instanceof Node && !host.contains(event.target)) close()
  })
  document.addEventListener('desk-cc-availability', () => {
    render()
    if (!stopped()) void refresh()
  })
  document.addEventListener('desk-chat-model-changed', () => { void refresh() })
  window.addEventListener('focus', () => { if (panel.hidden && Date.now() - readAt > FOCUS_REFRESH_MS) void refresh() })
  void refresh()
}
