// @ts-check
import { executorSettingsLabel } from './executor-names.js'
import { mountModelSetting } from './model-setting.js'

/** @param {{host:HTMLDetailsElement, call:Parameters<typeof mountModelSetting>[0]['call'], isOpen:()=>boolean, onSaved:(provider:string)=>void}} options */
export function mountProviderModelSettings({ host, call, isOpen, onSaved }) {
  const content = /** @type {HTMLElement} */ (host.querySelector('[data-provider-model-rows]'))
  const template = /** @type {HTMLTemplateElement} */ (host.querySelector('template'))
  /** @type {Map<string, {node:HTMLElement, row:ReturnType<typeof mountModelSetting>}>} */
  const rows = new Map()
  const visible = () => host.open && !host.hidden && isOpen()

  /** @param {string} [provider] */
  function refresh(provider) {
    if (!visible()) return
    if (provider) void rows.get(provider)?.row.refresh()
    else for (const { row } of rows.values()) void row.refresh()
  }

  /** @param {string[]} providers */
  function update(providers) {
    const wanted = new Set(providers)
    for (const [provider, { node }] of rows) {
      if (wanted.has(provider)) continue
      node.remove()
      rows.delete(provider)
    }
    host.hidden = wanted.size === 0
    for (const provider of wanted) {
      if (rows.has(provider)) continue
      const node = /** @type {HTMLElement} */ (template.content.firstElementChild?.cloneNode(true))
      const label = /** @type {HTMLElement} */ (node.querySelector('[data-model-label]'))
      const trigger = /** @type {HTMLButtonElement} */ (node.querySelector('.provider-switch'))
      const value = /** @type {HTMLElement} */ (node.querySelector('.provider-chip'))
      const menu = /** @type {HTMLElement} */ (node.querySelector('[role="menu"]'))
      const manual = /** @type {HTMLFormElement} */ (node.querySelector('form'))
      const status = /** @type {HTMLElement} */ (node.querySelector('[role="status"]'))
      const prefix = `provider-model-${provider}`
      label.textContent = executorSettingsLabel(provider)
      label.id = `${prefix}-label`
      value.id = `${prefix}-value`
      menu.id = `${prefix}-menu`
      manual.id = `${prefix}-manual`
      status.id = `${prefix}-status`
      trigger.setAttribute('aria-labelledby', `${label.id} ${value.id}`)
      trigger.setAttribute('aria-describedby', status.id)
      trigger.setAttribute('aria-controls', menu.id)
      menu.setAttribute('aria-labelledby', label.id)
      content.append(node)
      const row = mountModelSetting({ host: node, call, fixedProvider: provider, isOpen: visible, onSaved })
      rows.set(provider, { node, row })
      refresh(provider)
    }
  }

  host.addEventListener('toggle', () => refresh())
  return { update, refresh }
}
