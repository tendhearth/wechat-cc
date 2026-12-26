// @ts-check
import { V1, v1 } from '../daemon-client.js'
import { executorSettingsLabel } from './executor-names.js'

/** @typedef {{ id:string, displayName:string, description?:string }} Model */
/** @typedef {{ provider:string, model:string|null, cliLabel?:string, canClear?:false, providers?:string[], manual?:true, catalog?:{ models:Model[] }, scope?:'conversation'|'owner-provider', chatId?:string, providerModel?:string|null, defaultSource?:'CODEX_MODEL', defaultModel?:string, change?:{ pending?:true, error?:string } }} ModelSettings */
/** @param {string} id @param {string} [name] */
function agyModelName(id, name) {
  if (name) return name.replace(/ \((Low|Medium|High|XHigh)\)$/i, ' · $1')
  const match = /^gemini-4-(hydrogen|carbon|neon)-(low|medium|high|xhigh)$/.exec(id)
  if (!match) return id
  const title = (/** @type {string} */ word) => word.charAt(0).toUpperCase() + word.slice(1)
  const [, model = '', effort = ''] = match
  return `Gemini 4 ${title(model)} · ${effort === 'xhigh' ? 'XHigh' : title(effort)}`
}

const resumeError = '没能清除旧会话的续接记录，请再试一次。'

/** @param {{host:HTMLElement, call:(method:'GET'|'POST', path:string, body?:Record<string,unknown>)=>Promise<unknown>, owner?:boolean, fixedProvider?:string, isOpen?:()=>boolean, onLoaded?:(data:ModelSettings)=>void, onSaved?:(provider:string)=>void}} o */
export function mountModelSetting({ host, call, owner = false, fixedProvider, isOpen = () => true, onLoaded, onSaved }) {
  const trigger = /** @type {HTMLButtonElement} */ (host.querySelector('.provider-switch'))
  const chip = /** @type {HTMLElement} */ (trigger.querySelector('.provider-chip'))
  const label = /** @type {HTMLElement} */ (host.querySelector('[data-model-label]'))
  const menu = /** @type {HTMLElement} */ (host.querySelector('[role="menu"]'))
  const description = /** @type {HTMLElement} */ (host.querySelector('[data-model-description]'))
  const status = /** @type {HTMLElement} */ (host.querySelector('[role="status"]'))
  const retry = /** @type {HTMLButtonElement|null} */ (host.querySelector('[data-model-retry]'))
  const manualForm = /** @type {HTMLFormElement|null} */ (host.querySelector('[data-model-manual]'))
  const manualInput = manualForm?.querySelector('input')
  const manualSave = manualForm?.querySelector('button')
  /** @type {(() => void)|undefined} */ let retryAction
  /** @type {{ provider:string, chatId?:string, option:Model, manual:boolean }|undefined} */ let lastAttempt
  /** @type {ModelSettings|null} */ let saved = null
  /** @type {string|undefined} */ let expectedProvider
  /** @type {ReturnType<typeof setTimeout>|undefined} */ let timer
  let revision = 0
  let saving = false
  let opening = false

  /** @param {string} id */
  const modelName = id => {
    const native = saved?.catalog?.models.find(model => model.id === id)?.displayName
    return saved?.provider === 'agy' ? agyModelName(id, native) : native ?? id
  }

  /** @param {string} text @param {() => void} [action] */
  function feedback(text, action) {
    status.textContent = text
    retryAction = action
    if (retry) {
      if (!action && document.activeElement === retry) {
        if (!trigger.disabled) trigger.focus()
        else host.focus()
      }
      retry.hidden = !action
    }
  }

  /** @param {ModelSettings} data @returns {Model} */
  function defaultOption(data) {
    if (data.scope !== 'conversation' && data.canClear === false && data.defaultModel && !data.defaultSource) {
      return { id: '', displayName: modelName(data.defaultModel), description: '服务的默认模型' }
    }
    const cli = data.cliLabel ?? executorSettingsLabel(data.provider)
    const native = data.catalog?.models.find(model => model.id === 'default')?.description
    const source = data.defaultSource === 'CODEX_MODEL' ? 'CODEX_MODEL' : cli
    const inherited = data.providerModel || data.defaultModel
    return data.scope === 'conversation'
      ? { id: '', displayName: '跟随大脑的默认模型', description: inherited ? `当前默认是 ${modelName(inherited)}` : `跟随 ${source}` }
      : { id: '', displayName: data.canClear === false ? '默认' : `默认（跟随 ${source}）`, description: data.defaultModel ? `环境变量指定 ${modelName(data.defaultModel)}` : native }
  }

  function render() {
    if (!saved) return
    const models = (saved.catalog?.models ?? []).filter(model => model.id && model.id !== 'default')
    if (saved.model && !models.some(model => model.id === saved?.model)) {
      models.push({ id: saved.model, displayName: saved.model })
    }
    const options = [defaultOption(saved), ...models.map(model => ({ ...model, displayName: modelName(model.id) }))]
    const selected = options.find(model => model.id === (saved?.model ?? ''))
    chip.textContent = selected?.displayName ?? ''
    const executor = saved.cliLabel ?? executorSettingsLabel(saved.provider)
    label.textContent = owner ? '对话模型' : fixedProvider ? executorSettingsLabel(fixedProvider) : '默认模型'
    trigger.disabled = saving || !!saved.change?.pending || saved.scope === 'owner-provider'
    if (manualForm && manualInput && manualSave) {
      if (saved.manual) trigger.removeAttribute('aria-haspopup')
      else trigger.setAttribute('aria-haspopup', 'menu')
      trigger.setAttribute('aria-controls', saved.manual ? manualForm.id : menu.id)
      manualInput.disabled = manualSave.disabled = !!saved.change?.pending
    }
    description.textContent = saved.scope === 'conversation'
      ? (saved.model ? `这段对话固定用 ${modelName(saved.model)}` : `这段对话跟随 ${executor} 的默认模型`)
      : selected?.description ?? ''
    description.hidden = !description.textContent
    menu.replaceChildren(...options.map(option => {
      const button = document.createElement('button')
      button.type = 'button'
      button.dataset.model = option.id
      button.tabIndex = -1
      button.setAttribute('role', 'menuitemradio')
      const checked = option === selected
      button.setAttribute('aria-checked', String(checked))
      button.classList.toggle('provider-menu-active', checked)
      button.disabled = option.id === '' && saved?.canClear === false
      button.append(document.createTextNode(option.displayName))
      if (option.description) {
        const detail = document.createElement('small')
        detail.textContent = option.description
        button.append(detail)
      }
      button.addEventListener('click', () => { close(true); void save(option) })
      return button
    }))
  }

  function schedule() {
    clearTimeout(timer)
    if (saved?.change?.pending && isOpen()) timer = setTimeout(() => { void refresh(expectedProvider, true) }, 2_000)
  }

  /** @param {string} [provider] @param {boolean} [polling] @param {boolean} [loadChoices] */
  async function refresh(provider, polling = false, loadChoices = !fixedProvider) {
    if (saving) return
    const mine = ++revision
    expectedProvider = provider
    const wasPending = saved?.change?.pending && isOpen()
    if (!polling) {
      close()
      if (!opening) trigger.disabled = true
      if (manualForm) manualForm.hidden = true
      feedback('正在读取模型…')
      if (owner && provider) host.hidden = false
    }
    const preview = polling || !loadChoices
    try {
      const next = /** @type {ModelSettings} */ (await v1(call, V1.model.get, { query: {
        catalog: '1', ...(owner ? { scope: 'owner' } : fixedProvider ? { provider: fixedProvider } : {}), ...(preview ? { status: '1' } : {}),
      } }))
      if (mine !== revision) return
      if (!next?.provider || (next.model !== null && typeof next.model !== 'string')) throw new Error('invalid_model_settings')
      if (owner && (!next.scope || (provider && provider !== next.provider))) throw new Error('provider_changed')
      if (fixedProvider && fixedProvider !== next.provider) throw new Error('provider_changed')
      saved = polling && saved?.provider === next.provider
        ? { ...next, catalog: saved.catalog, providers: saved.providers, manual: next.manual ?? saved.manual }
        : next
      host.hidden = owner && !provider && !(next.scope === 'conversation' && next.model) && !next.change
      render()
      const attempt = lastAttempt
      if (next.change?.error) {
        feedback(resumeError, attempt?.provider === next.provider && attempt.chatId === next.chatId
          ? () => { void save(attempt.option, attempt.manual) } : undefined)
      } else if (next.change?.pending) {
        feedback(pendingText())
      } else if (owner && next.scope === 'owner-provider') {
        feedback('这段对话使用多个大脑，可以在「各服务的默认模型」里调整。')
      } else {
        feedback(wasPending && polling ? '已保存' : '')
      }
      onLoaded?.(saved)
      if (wasPending && !next.change) onSaved?.(next.provider)
      return true
    } catch {
      if (mine !== revision) return
      if (fixedProvider && opening && loadChoices && !polling && saved) {
        saved = { ...saved, catalog: undefined }
        showCatalogError()
      } else if (!polling) {
        saved = null
        trigger.disabled = true
        chip.textContent = '—'
        description.hidden = true
        host.hidden = owner && !provider
        feedback('暂时读不到模型', () => { void refresh(provider, false, loadChoices) })
      }
    } finally { if (mine === revision) schedule() }
  }

  function pendingText() {
    if (!saved) return ''
    const name = saved.model ? modelName(saved.model) : defaultOption(saved).displayName
    return `这一轮说完后换成 ${name}`
  }

  /** @param {Model} option @param {boolean} [manual] */
  async function save(option, manual = false) {
    if (!saved || saving || (manual ? !saved.manual || saved.change?.pending : trigger.disabled)) return
    const { provider, scope, chatId } = saved
    const model = option.id || null
    if (model === saved.model && !saved.change?.error) return
    saving = true
    lastAttempt = { provider, chatId, option, manual }
    if (manualInput && manualSave) manualInput.disabled = manualSave.disabled = true
    trigger.setAttribute('aria-disabled', 'true')
    feedback('正在保存…')
    try {
      const result = /** @type {{ok?:boolean, provider?:string, model?:string|null, pending?:true, error?:string}} */ (
        await v1(call, V1.model.set, { query: { settings: '1' }, body: { provider, model, ...(scope ? { scope, chatId } : fixedProvider || manual ? { scope: /** @type {const} */ ('provider') } : {}) } }))
      if (result?.error) throw new Error(result.error)
      if (result?.ok !== true || result?.provider !== provider || result?.model !== model) throw new Error('model_not_saved')
      saved = { ...saved, model, change: result.pending ? { pending: true } : undefined }
      if (manual) close(true)
      feedback(result.pending ? pendingText() : '已保存')
      if (!result.pending) onSaved?.(provider)
    } catch (error) {
      const code = error instanceof Error ? error.message : String(error)
      if (code.includes('model_not_in_catalog')) {
        feedback('这个模型已不在列表里', () => {
          trigger.focus()
          void open(true)
        })
      } else if (code.includes('invalid_model_id')) {
        feedback('请输入有效的模型 ID。')
      } else {
        feedback(code.includes('model_resume_clear_failed') ? resumeError
          : code.includes('model_catalog_unavailable') ? '暂时读不到模型列表，请再试一次。'
          : code.includes('model_change_pending') ? '还有模型在等这一轮结束，请稍后再试。'
          : '没能保存模型', () => { void save(option, manual) })
      }
    } finally {
      saving = false
      trigger.removeAttribute('aria-disabled')
      render()
      schedule()
    }
  }

  function close(restore = false) {
    menu.hidden = true
    if (manualForm) manualForm.hidden = true
    trigger.setAttribute('aria-expanded', 'false')
    if (restore) trigger.focus()
  }
  const choices = () => Array.from(menu.getElementsByTagName('button')).filter(button => !button.disabled)

  function showCatalogError() {
    feedback('暂时读不到模型列表', () => {
      trigger.focus()
      void open(true)
    })
  }

  function openManual() {
    if (!saved?.manual || !manualForm || !manualInput) return false
    manualForm.hidden = false
    manualInput.value = saved.model ?? ''
    trigger.setAttribute('aria-expanded', 'true')
    manualInput.focus()
    manualInput.select()
    return true
  }

  /** @param {boolean} [reload] */
  async function open(reload = false) {
    if (!saved || trigger.disabled || saving || opening || !isOpen()) return
    if (openManual()) return
    if (reload || (fixedProvider && !saved.catalog)) {
      const focused = document.activeElement
      opening = true
      trigger.setAttribute('aria-busy', 'true')
      try {
        if (!await refresh(expectedProvider, false, true) || !isOpen() || document.activeElement !== focused) return
      } finally {
        opening = false
        trigger.removeAttribute('aria-busy')
      }
      // 自定义网关列不出模型时,daemon 会让手写。
      if (openManual()) return
      if (!saved?.catalog) {
        showCatalogError()
        return
      }
      if (trigger.disabled) return
    }
    menu.hidden = false
    trigger.setAttribute('aria-expanded', 'true')
    const buttons = choices()
    ;(buttons.find(button => button.getAttribute('aria-checked') === 'true') ?? buttons[0])?.focus()
  }
  retry?.addEventListener('click', () => retryAction?.())
  manualForm?.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return
    event.preventDefault()
    event.stopPropagation()
    close(true)
  })
  manualForm?.addEventListener('submit', event => {
    event.preventDefault()
    const id = manualInput?.value.trim()
    if (id) void save({ id, displayName: id }, true)
  })
  trigger.addEventListener('click', () => { if (trigger.getAttribute('aria-expanded') === 'true') close(); else void open() })
  trigger.addEventListener('keydown', event => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); void open() }
  })
  menu.addEventListener('keydown', event => {
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(true); return }
    if (event.key === 'Tab') { close(true); return }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
    event.preventDefault()
    const buttons = choices()
    const i = buttons.indexOf(/** @type {HTMLButtonElement} */ (document.activeElement))
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1
      : (i + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length
    buttons[next]?.focus()
  })
  host.addEventListener('focusout', event => {
    if (!(event.relatedTarget instanceof Node) || !host.contains(event.relatedTarget)) close()
  })
  return { refresh, open, modelName: (/** @type {string} */ provider, /** @type {string} */ id) => saved?.provider === provider ? modelName(id) : id }
}
