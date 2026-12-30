// @ts-check
/// <reference lib="dom" />
// 会话页、任务页和「交办」里写到一半的话。窗口里那份(sessionStorage)照旧管刷新;这里在本机再留一份,
// 关窗、装新版、死机以后,新开的窗口先放回来 —— 对各页来说,重开就等于刷新了一次。
// 只留写了字(或带附件、发出去没回音)的:光是选过执行者、模型的空草稿不留,免得上次的选择盖过新的缺省。

/** @typedef {Pick<Storage,'getItem'|'setItem'|'removeItem'>} StorageLike */

const KEPT = 'cc.kept-draft.v1:'
const OPENED = 'cc.kept-draft.opened'
const KEEP_MS = 30 * 24 * 60 * 60_000
const text = (/** @type {unknown} */ value) => typeof value === 'string' && !!value.trim()

/** 哪些键是写到一半的话,值不值得留。 @param {string} key @param {string} value */
function worthKeeping(key, value) {
  if (/^cc\.terminal\.(draft|sending)\.v1:/.test(key)) return text(value)
  if (key.startsWith('cc.workbench.interaction.v1:')) return true
  if (!key.startsWith('cc.workbench.window.v1:draft:') && !/^cc\.task-entry\.window\.v1(:|$)/.test(key)) return false
  try {
    const draft = JSON.parse(value)
    return text(draft?.text) || text(draft?.followup) || text(draft?.title) || !!draft?.attachments?.length || !!draft?.pending
  } catch { return false }
}

/** 新开的窗口:把上次留下的放回来,过期的清掉。 @param {Storage} session @param {Storage} local */
function bringBack(session, local) {
  if (session.getItem(OPENED)) return
  session.setItem(OPENED, '1')
  for (const kept of Array.from({ length: local.length }, (_, i) => local.key(i))) {
    if (!kept?.startsWith(KEPT)) continue
    const key = kept.slice(KEPT.length)
    /** @type {{at?:unknown,value?:unknown}|null} */ let saved = null
    try { saved = JSON.parse(local.getItem(kept) ?? 'null') } catch { /* 读不懂的当过期 */ }
    if (typeof saved?.value !== 'string' || typeof saved.at !== 'number' || Date.now() - saved.at > KEEP_MS) local.removeItem(kept)
    else if (session.getItem(key) === null) session.setItem(key, saved.value)
  }
}

/** @param {Storage} session @param {Storage|null|undefined} local @returns {StorageLike} */
export function keepDrafts(session, local) {
  if (!local) return session
  try { bringBack(session, local) } catch { /* 放不回来只是少一份草稿 */ }
  const forget = (/** @type {string} */ key) => { try { local.removeItem(KEPT + key) } catch { /* 本机存不了 */ } }
  return {
    getItem: key => session.getItem(key),
    setItem(key, value) {
      session.setItem(key, value)
      if (!worthKeeping(key, value)) { forget(key); return }
      try { local.setItem(KEPT + key, JSON.stringify({ at: Date.now(), value })) }
      catch { forget(key) }   // 存不下新的,也别让旧的回来
    },
    removeItem(key) { forget(key); session.removeItem(key) },
  }
}
