// @ts-check
import { workbenchWindowStorage } from './workbench-window-state.js'

/** @typedef {{input:HTMLTextAreaElement,reflect:()=>void,failed:(error?:unknown)=>void}} Editor */
/** @typedef {{text:string,unconfirmed:string,sending:boolean,editors:Set<Editor>,owner?:Editor}} Draft */
/** @type {Map<string,Draft>} */ const drafts = new Map()

// These daemon replies reject the POST before accepting the message. A transport
// cancellation (including navigation), timeout, or broken response has no such receipt.
const refusals = new Set(['cli_session_busy','cli_session_ended','cli_session_remote','cli_computer_offline','cli_session_gone','cli_folder_gone','not_found','invalid',
  'method_not_allowed','cli_actions_not_wired','unauthorized','forbidden','pick_upload','pick_too_long','invalid_attachment','images_not_wired'])

/** Multiple views of one session share its draft and its single pending POST.
 * @param {string} id @param {HTMLTextAreaElement} input @param {()=>void} reflect @param {(error?:unknown)=>void} failed */
export function bindTerminalDraft(id, input, reflect, failed) {
  const storage = workbenchWindowStorage(), key = 'cc.terminal.draft.v1:' + id
  const pendingKey = 'cc.terminal.sending.v1:' + id
  let existing = drafts.get(id)
  if (!existing) {
    let text = '', unconfirmed = ''
    try {
      text = storage?.getItem(key) ?? ''
      unconfirmed = storage?.getItem(pendingKey) ?? ''
    } catch { /* Memory is still available. */ }
    existing = {text, unconfirmed, sending:false, editors:new Set()}
    drafts.set(id, existing)
  }
  const state = existing
  const recovery = document.createElement('details')
  recovery.className = 'terminal-draft-recovery'
  recovery.hidden = true
  recovery.innerHTML = '<summary>上次发送结果待确认</summary><p></p><button type="button" data-restore-draft>放回草稿</button><button type="button" data-confirm-sent>已送达</button>'
  const original = /** @type {HTMLElement} */ (recovery.querySelector('p'))
  const editor = {input, failed, reflect() {
    if (original.textContent !== state.unconfirmed) original.textContent = state.unconfirmed
    reflect()
  }}
  original.textContent = state.unconfirmed
  state.editors.add(editor)
  state.owner = editor
  input.value = state.text

  /** @param {string} text */
  function save(text) {
    state.text = text
    try {
      if (text) storage?.setItem(key, text)
      else storage?.removeItem(key)
    } catch {
      try { storage?.removeItem(key) } catch { /* Keep this window's memory copy. */ }
    }
    for (const view of state.editors) {
      if (view.input.value !== text) view.input.value = text
      view.reflect()
    }
  }
  /** @param {string} text @param {unknown} [error] */
  function restore(text, error) {
    for (const view of state.editors) view.failed(error)
    save(state.text ? text + '\n' + state.text : text)
  }
  function forgetPending() {
    try { storage?.removeItem(pendingKey) } catch { /* Optional reload recovery. */ }
  }
  recovery.addEventListener('click', event => {
    const button = event.target
    if (!(button instanceof HTMLButtonElement) || !state.unconfirmed) return
    const prior = state.unconfirmed
    state.unconfirmed = ''
    forgetPending()
    save(button.hasAttribute('data-restore-draft') ? prior + (state.text ? '\n' + state.text : '') : state.text)
    input.focus({preventScroll:true})
  })
  function onInput() { state.owner = editor; save(input.value) }
  input.addEventListener('input', onInput)
  return {
    recovery,
    get unconfirmed() { return !!state.unconfirmed },
    get sending() { return state.sending },
    /** @param {string} text */
    begin(text) {
      if (state.sending || state.unconfirmed) return false
      try { storage?.setItem(pendingKey, text) } catch { /* Keep the request in memory. */ }
      state.sending = true
      save('')
      return true
    },
    finish() {
      state.sending = false
      if (!state.unconfirmed) forgetPending()
      for (const view of state.editors) view.reflect()
    },
    restore,
    /** @param {string} text @param {unknown} error */
    reject(text, error) {
      const code = error instanceof Error ? error.message : String(error)
      if (refusals.has(code) || /^HTTP (400|401|403|404|405|409)\b/.test(code)) restore(text, error)
      else state.unconfirmed = text
    },
    dispose() {
      input.removeEventListener('input', onInput)
      state.editors.delete(editor)
      if (state.owner === editor) {
        state.owner = undefined
        if (input.value !== state.text) save(input.value)
      }
    },
  }
}
