// @ts-check
import { V1, v1 } from '../daemon-client.js'
import { executorSettingsLabel } from './executor-names.js'

/** @typedef {{ id:string, displayName:string, description?:string }} Model */
/** @typedef {{ provider:string, model:string|null, cliLabel?:string, canClear?:false, catalog?:{ models:Model[] } }} ModelSettings */

/** @param {{select:HTMLSelectElement, description:HTMLElement, status:HTMLElement, call:(method:'GET'|'POST', path:string, body?:Record<string,unknown>)=>Promise<unknown>}} o */
export function mountModelSetting({ select, description, status, call }) {
  /** @type {ModelSettings|null} */ let saved = null
  let revision = 0
  let saving = false
  let refreshAfterSave = false

  function render() {
    if (!saved) return
    const label = saved.cliLabel ?? executorSettingsLabel(saved.provider)
    const native = saved.catalog?.models ?? []
    const models = native.filter(model => model.id && model.id !== 'default')
    if (saved.model && !models.some(model => model.id === saved?.model)) {
      models.push({ id: saved.model, displayName: saved.model })
    }
    select.replaceChildren()
    for (const model of [{id: '', displayName: `默认（跟随 ${label}）`}, ...models]) {
      const option = document.createElement('option')
      option.value = model.id
      option.textContent = 'description' in model && model.description
        ? `${model.displayName} · ${model.description}`
        : model.displayName
      option.disabled = model.id === '' && saved.canClear === false
      select.append(option)
    }
    select.value = saved.model ?? ''
    description.textContent = native.find(model => model.id === (select.value || 'default'))?.description ?? ''
    description.hidden = !description.textContent
    select.disabled = saving
  }

  async function refresh() {
    if (saving) { refreshAfterSave = true; return }
    const mine = ++revision
    select.disabled = true
    status.textContent = '正在读取模型…'
    try {
      const next = /** @type {ModelSettings} */ (await v1(call, V1.model.get, { query: { catalog: '1' } }))
      if (mine !== revision) return
      if (!next?.provider || (next.model !== null && typeof next.model !== 'string')) throw new Error('invalid_model_settings')
      saved = next
      status.textContent = ''
      render()
    } catch {
      if (mine !== revision) return
      saved = null
      select.replaceChildren(new Option('默认', ''))
      description.hidden = true
      status.textContent = '暂时读不到模型设置'
    }
  }

  select.addEventListener('change', async () => {
    if (!saved || saving || select.disabled) return
    const provider = saved.provider, model = select.value || null
    if (model === saved.model) return
    saving = true
    select.disabled = true
    status.textContent = '正在保存…'
    try {
      const result = /** @type {{ok?:boolean, provider?:string, model?:string|null}} */ (await v1(call, V1.model.set, { query: { settings: '1' }, body: { provider, model } }))
      if (result?.ok !== true || result?.provider !== provider || result?.model !== model) throw new Error('model_not_saved')
      saved = { ...saved, model }
      status.textContent = '已保存'
    } catch {
      status.textContent = '没能保存模型'
    } finally {
      saving = false
      render()
      if (refreshAfterSave) { refreshAfterSave = false; void refresh() }
    }
  })

  return {
    refresh,
    /** @param {string} provider @param {string} id */
    modelName: (provider, id) => saved?.provider === provider ? saved.catalog?.models.find(model => model.id === id)?.displayName ?? id : id,
  }
}
