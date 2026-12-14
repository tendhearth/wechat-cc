// @ts-check
/** @typedef {import('./thing-thread-model.js').Activity} Activity */

/** Only transcript speech is material for a new task. Limit both the number and the
 * size of excerpts so the editable request leaves room for the owner's instructions.
 * @param {Activity[]} items @param {string} project @param {string} agent */
export function terminalHandoffText(items, project, agent) {
  const excerpts = []
  for (let i = items.length - 1; i >= 0 && excerpts.length < 4; i--) {
    const item = items[i]
    if (!item || (item.kind !== 'you' && item.kind !== 'said')) continue
    const text = (item.full ?? item.text).trim()
    if (!text) continue
    const excerpt = text.length > 1500 ? text.slice(0, 1499).replace(/[\uD800-\uDBFF]$/u, '') + '…' : text
    excerpts.unshift(`${item.kind === 'you' ? '我' : agent}：${excerpt}`)
  }
  return excerpts.length ? `请接着处理「${project}」的事。\n\n会话摘录\n${excerpts.join('\n\n')}` : ''
}

/** The places protocol keys projects by the SHA-256 of their canonical root.
 * With an older catalog or without Web Crypto, the owner can choose a destination.
 * @param {import('../../../../src/adapters/workbench/task-entry').EntryOptions['projects']} projects @param {string} key */
export async function terminalHandoffProject(projects, key) {
  if (!globalThis.crypto?.subtle) return undefined
  const matches = await Promise.all(projects.map(async project => {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(project.path))
    const prefix = Array.from(new Uint8Array(digest, 0, 8), byte => byte.toString(16).padStart(2, '0')).join('')
    return `p:${prefix}` === key ? project : undefined
  }))
  return matches.find(Boolean)
}
