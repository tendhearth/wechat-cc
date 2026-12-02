// @ts-check
import { V1, v1 } from '../daemon-client.js'
import { executorSettingsLabel } from './executor-names.js'

/** @typedef {{ id:string, displayName:string, description?:string }} Model */
/** @typedef {{ provider:string, model:string|null, cliLabel?:string, canClear?:false, providers?:string[], manual?:true, catalog?:{ models:Model[] }, scope?:'conversation'|'owner-provider', chatId?:string, providerModel?:string|null, defaultSource?:'CODEX_MODEL', defaultModel?:string, change?:{ pending?:true, error?:string } }} ModelSettings */
const resumeError = '没能清除旧会话的续接记录，请再试一次。'

/** @param {{host:HTMLElement, call:(method:'GET'|'POST', path:string, body?:Record<string,unknown>)=>Promise<unknown>, owner?:boolean, isOpen?:()=>boolean, onSaved?:()=>void}} o */
export function mountModelSetting({ host, call, owner = false, isOpen = () => true, onSaved }) {
  const trigger = /** @type {HTMLButtonElement} */ (host.querySelector('.provider-switch'))
  const chip = /** @type {HTMLElement} */ (trigger.querySelector('.provider-chip'))
  const label = /** @type {HTMLElement} */ (host.querySelector('[data-model-label]'))
  const menu = /** @type {HTMLElement} */ (host.querySelector('[role="menu"]'))
  const description = /** @type {HTMLElement} */ (host.querySelector('[data-model-description]'))
  const status = /** @type {HTMLElement} */ (host.querySelector('[role="status"]'))
  const providerPicker = /** @type {HTMLSelectElement|null} */ (host.querySelector('[data-model-provider]'))
  const providerRow = /** @type {HTMLElement|null} */ (host.querySelector('[data-model-provider-row]'))
  const manualForm = /** @type {HTMLFormElement|null} */ (host.querySelector('[data-model-manual]'))
  const manualInput = manualForm?.querySelector('input')
  const manualSave = manualForm?.querySelector('button')
  /** @type {string|undefined} */ let chosenProvider
  /** @type {ModelSettings|null} */ let saved = null
  /** @type {string|undefined} */ let expectedProvider
  /** @type {ReturnType<typeof setTimeout>|undefined} */ let timer
  let revision = 0
  let saving = false

  /** @param {string} id */
  const modelName = id => saved?.catalog?.models.find(model => model.id === id)?.displayName ?? id

  /** @param {ModelSettings} data @returns {Model} */
  function defaultOption(data) {
    const cli = data.cliLabel ?? executorSettingsLabel(data.provider)
    const native = data.catalog?.models.find(model => model.id === 'default')?.description
    const source = data.defaultSource === 'CODEX_MODEL' ? 'CODEX_MODEL' : cli
    const inherited = data.providerModel || data.defaultModel
    return data.scope === 'conversation'
      ? { id: '', displayName: '跟随大脑的默认模型', description: inherited ? `当前默认是 ${modelName(inherited)}` : `跟随 ${source}` }
      : { id: '', displayName: `默认（跟随 ${source}）`, description: data.defaultModel ? `环境变量指定 ${modelName(data.defaultModel)}` : native }
  }

  function render() {
    if (!saved) return
    const models = (saved.catalog?.models ?? []).filter(model => model.id && model.id !== 'default')
    if (saved.model && !models.some(model => model.id === saved?.model)) {
      models.push({ id: saved.model, displayName: saved.model })
    }
    const options = [defaultOption(saved), ...models]
    const selected = options.find(model => model.id === (saved?.model ?? ''))
    chip.textContent = selected?.displayName ?? ''
    const executor = saved.cliLabel ?? executorSettingsLabel(saved.provider)
    label.textContent = saved.scope === 'conversation' ? '对话模型' : saved.scope === 'owner-provider' ? `${executor} 模型` : '模型'
    trigger.disabled = saving || !!saved.change?.pending || !!saved.manual
    if (providerPicker && saved.providers) {
      const providers = [...new Set([...saved.providers, saved.provider])]
      providerPicker.replaceChildren(...providers.map(id => {
        const option = document.createElement('option')
        option.value = id
        option.textContent = executorSettingsLabel(id)
        return option
      }))
      providerPicker.value = saved.provider
      providerPicker.hidden = providers.length < 2
      if (providerRow) providerRow.hidden = providerPicker.hidden
    }
    if (manualForm && manualInput && manualSave) {
      manualForm.hidden = !saved.manual
      manualInput.value = saved.model ?? ''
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

  /** @param {string} [provider] @param {boolean} [polling] */
  async function refresh(provider, polling = false) {
    if (saving) return
    const mine = ++revision
    expectedProvider = provider
    const wasPending = saved?.change?.pending && isOpen()
    if (!polling) {
      close()
      trigger.disabled = true
      if (manualForm) manualForm.hidden = true
      status.textContent = '正在读取模型…'
      if (owner && provider) host.hidden = false
    }
    try {
      const next = /** @type {ModelSettings} */ (await v1(call, V1.model.get, { query: {
        catalog: '1', ...(owner ? { scope: 'owner' } : chosenProvider ? { provider: chosenProvider } : {}), ...(polling ? { status: '1' } : {}),
      } }))
      if (mine !== revision) return
      if (!next?.provider || (next.model !== null && typeof next.model !== 'string')) throw new Error('invalid_model_settings')
      if (owner && (!next.scope || (provider && provider !== next.provider))) throw new Error('provider_changed')
      if (!owner && chosenProvider && chosenProvider !== next.provider) throw new Error('provider_changed')
      saved = polling && saved?.provider === next.provider
        ? { ...next, catalog: saved.catalog, providers: saved.providers }
        : next
      host.hidden = owner && !provider && !(next.scope === 'conversation' && next.model) && !next.change
      status.textContent = next.change?.error ? resumeError : next.change?.pending ? pendingText()
        : wasPending && polling ? '已保存' : ''
      render()
      if (wasPending && !next.change?.pending) onSaved?.()
    } catch {
      if (mine !== revision) return
      if (!polling) {
        saved = null
        chip.textContent = '—'
        if (!owner) label.textContent = '模型'
        description.hidden = true
        host.hidden = owner && !provider
        status.textContent = '暂时读不到模型'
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
    if (!saved || saving || (manual ? manualForm?.hidden || !saved.manual || saved.change?.pending : trigger.disabled)) return
    const { provider, scope, chatId } = saved
    const model = option.id || null
    if (model === saved.model && !saved.change?.error) return
    saving = true
    if (providerPicker) providerPicker.disabled = true
    if (manualInput && manualSave) manualInput.disabled = manualSave.disabled = true
    trigger.setAttribute('aria-disabled', 'true')
    status.textContent = '正在保存…'
    try {
      const result = /** @type {{ok?:boolean, provider?:string, model?:string|null, pending?:true, error?:string}} */ (
        await v1(call, V1.model.set, { query: { settings: '1' }, body: { provider, model, ...(scope ? { scope, chatId } : chosenProvider || manual ? { scope: /** @type {const} */ ('provider') } : {}) } }))
      if (result?.error) throw new Error(result.error)
      if (result?.ok !== true || result?.provider !== provider || result?.model !== model) throw new Error('model_not_saved')
      saved = { ...saved, model, change: result.pending ? { pending: true } : undefined }
      status.textContent = result.pending ? pendingText() : '已保存'
      if (!result.pending) onSaved?.()
    } catch (error) {
      const code = error instanceof Error ? error.message : String(error)
      status.textContent = code.includes('model_resume_clear_failed') ? resumeError
        : code.includes('model_not_in_catalog') ? '这个模型已不在可选列表里，请重新打开设置。'
        : code.includes('model_catalog_unavailable') ? '暂时读不到模型列表，请再试一次。'
        : code.includes('model_change_pending') ? '还有模型在等这一轮结束，请稍后再试。'
        : code.includes('invalid_model_id') ? '请输入有效的模型 ID。'
        : '没能保存模型'
    } finally {
      saving = false
      if (providerPicker) providerPicker.disabled = false
      trigger.removeAttribute('aria-disabled')
      render()
      schedule()
    }
  }

  function close(restore = false) {
    menu.hidden = true
    trigger.setAttribute('aria-expanded', 'false')
    if (restore) trigger.focus()
  }
  const choices = () => Array.from(menu.getElementsByTagName('button')).filter(button => !button.disabled)
  function open() {
    if (trigger.disabled || saving) return
    menu.hidden = false
    trigger.setAttribute('aria-expanded', 'true')
    const buttons = choices()
    ;(buttons.find(button => button.getAttribute('aria-checked') === 'true') ?? buttons[0])?.focus()
  }
  providerPicker?.addEventListener('change', () => {
    chosenProvider = providerPicker.value
    void refresh()
  })
  manualForm?.addEventListener('submit', event => {
    event.preventDefault()
    const id = manualInput?.value.trim()
    if (id) void save({ id, displayName: id }, true)
  })
  trigger.addEventListener('click', () => { if (menu.hidden) open(); else close() })
  trigger.addEventListener('keydown', event => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); open() }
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
  return { refresh, modelName: (/** @type {string} */ provider, /** @type {string} */ id) => saved?.provider === provider ? modelName(id) : id }
}
