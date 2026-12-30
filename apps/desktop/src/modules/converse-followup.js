// @ts-check
/// <reference lib="dom" />
// CC 还在答的时候接着说的话:先收在输入框上方,答完一起当一句发出去;没发之前能拿回来改。
// 几句合成一句:CC 看到的是完整的意思,只回一次。文字留一份在本机,关掉窗口再开会回到输入框里,不自动发。

import { escapeHtml } from '../view.js'

/** @typedef {{ id: number, mime: string, data_b64: string, url: string, name: string }} DraftImage */
/** @typedef {{ text: string, images: DraftImage[] }} Draft */

const KEY = 'cc.converse.followup.v1'
const TYPING = 'cc.converse.draft.v1'

/** @param {string} text @param {string} [key] */
function remember(text, key = KEY) {
  try { localStorage.setItem(key, text) } catch { /* 存不了只影响关窗后找回 */ }
}

let typed = ''
/** 输入框里正在写的:每次变了就存,关窗、装新版、死机都还在。 @param {string} text */
export function rememberTyping(text) {
  if (text === typed) return
  typed = text
  remember(text, TYPING)
}

/** 上次关窗时还没发出去的文字:等着发的在前、正在写的在后;读一次就清掉(放回输入框时会再存)。 */
export function recoverUnsent() {
  try {
    const texts = [KEY, TYPING].map(key => localStorage.getItem(key) ?? '')
    if (texts[0]) remember('')
    if (texts[1]) remember('', TYPING)
    return texts.filter(text => text.trim()).join('\n\n')
  } catch { return '' }
}

export function createFollowup() {
  /** @type {Draft|null} */ let held = null

  function paint() {
    const host = document.getElementById('converse-followup')
    if (!host) return
    host.hidden = !held
    if (!held) { host.innerHTML = ''; return }
    const extra = held.images.length ? `<span class="converse-followup-extra">附件 ${held.images.length} 个</span>` : ''
    host.innerHTML = `<div class="converse-followup-body"><span class="converse-followup-label">CC 答完就发</span><span class="converse-followup-text">${escapeHtml(held.text)}</span>${extra}</div><button type="button" class="desk-text-button" data-take-followup>拿回来改</button>`
  }

  return {
    get held() { return held },
    /** @param {Draft} draft */
    add(draft) {
      held = { text: [held?.text, draft.text].filter(Boolean).join('\n\n'), images: [...held?.images ?? [], ...draft.images] }
      remember(held.text)
      paint()
    },
    /** @returns {Draft|null} */
    take() {
      const draft = held
      held = null
      if (draft) { remember(''); paint() }
      return draft
    },
  }
}
