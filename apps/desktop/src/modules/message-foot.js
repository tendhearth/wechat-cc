// @ts-check
// 每条消息底下的「时间 · 复制」:任务和会话共用;对话画面(ThreadPage.tsx)自己画,规矩一样。
import { escapeWorkbenchHtml as esc } from './workbench-markdown.js'
import { showToast } from '../view.js'

/** @param {string} time @param {string} copy 复制按钮上的属性;空 = 没有可复制的字 */
export const messageFootHtml = (time, copy) => `<footer class="message-foot">${time ? `<time>${esc(time)}</time>` : ''}${copy ? `<button type="button" ${copy}>复制</button>` : ''}</footer>`

/** @param {HTMLElement} button @param {string} text */
export async function copyMessage(button, text) {
  try { await navigator.clipboard.writeText(text) } catch { showToast('复制不了，请手动选中这段文字。'); return }
  button.textContent = '已复制'
  setTimeout(() => { if (button.isConnected) button.textContent = '复制' }, 1600)
}

/** 用鼠标点「复制」不把焦点留在消息里:留着的话,对话会当你还在那儿操作,新消息来了不再跟到最新。键盘照常走得到。 @param {EventTarget} root */
export function footKeepsNoFocus(root) {
  root.addEventListener('mousedown', event => {
    // 对话画面画在 shadow root 里,从外面看 target 只是它的外壳:按整条路径找。
    if (event.composedPath().some(node => node instanceof Element && node.matches('.message-foot, [data-message-foot]'))) event.preventDefault()
  })
}
