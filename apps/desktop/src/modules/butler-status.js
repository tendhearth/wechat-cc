// @ts-check
// Local checkup only. Preparing an estimate never starts model requests.
import { V1, v1 } from '../daemon-client.js'

/** @typedef {import('../../../../packages/protocol/src/checkup').CheckupView} CheckupView */
/** @typedef {import('../../../../packages/protocol/src/checkup').CheckupEstimate} Estimate */
/** @param {string} tag @param {string} text @param {string} [cls] */
function el(tag, text, cls) { const n = document.createElement(tag); n.textContent = text; if (cls) n.className = cls; return n }

/** @param {CheckupView} data */
export function butlerSummary(data) {
  const p = data.profile
  return {
    title: p && data.review ? data.review.title.replace('现在用的是 ', '体检模型 ') : '',
    rows:data.review?.rows??[],
    memory: p ? { good: '好', fair: '一般', weak: '弱' }[p.memory] : '还没体检',
    tools: p ? p.tools === 'stable' ? '稳' : '偶尔出错' : '还没体检',
    note: data.review?.care || (p?.memory === 'weak' ? 'CC 会更常跟你确认。' : !p ? '体检后，CC 会更了解自己的记性和用工具的情况。' : ''),
    tested: p ? `上次体检 ${new Date(p.testedAt).toLocaleString('zh-CN')}${p.short ? ' · 短版' : ''}` : '',
    attempt: data.review?.status || (data.attempt?.status === 'running' ? '正在体检，可以随时停下。' : data.attempt?.status === 'failed' ? '这次没测成，已有的体检结果保留。' : data.attempt?.status === 'cancelled' ? '已取消，已有的体检结果保留。' : ''),
  }
}

/** @param {{host:HTMLElement,call:(method:'GET'|'POST',path:string,body?:Record<string,unknown>)=>Promise<unknown>}} o */
export function mountButlerStatus({ host, call }) {
  /** @type {CheckupView|null} */ let data = null
  /** @type {Estimate|null} */ let estimate = null
  let busy = false, failed = false, alive = true
  let target = '', ticket = 0, actionError = ''
  /** @type {ReturnType<typeof setTimeout>|undefined} */ let timer
  const button = (/** @type {string} */ label, /** @type {string} */ id, /** @type {()=>void} */ action) => {
    const b = /** @type {HTMLButtonElement} */ (el('button', label, 'nc-action')); b.setAttribute('type', 'button'); b.dataset.checkup = id; b.disabled = busy || (failed && !['retry', 'cancel', 'dismiss'].includes(id)); b.addEventListener('click', action); return b
  }
  const line = (/** @type {string} */ name, /** @type {string} */ detail) => {
    const li = el('li', '', 'nc-row'); li.append(el('span', name, 'nc-name'), el('span', detail, 'nc-detail')); return li
  }
  function render() {
    host.className = 'nc-section nc-butler'
    /** @type {HTMLElement[]} */ const nodes = []
    if (!data) {
      nodes.push(el('p', failed ? '暂时读不到 CC 状态。' : '正在查看 CC 状态。', 'nc-detail'))
      if (failed) nodes.push(button('再试一次', 'retry', () => { void refresh() }))
      host.replaceChildren(...nodes); return
    }
    const s = butlerSummary(data), running = data.attempt?.status === 'running'
    if (s.title) nodes.push(el('h3', s.title, 'nc-section-title'))
    const list = el('ul', '', 'nc-list'); if(s.rows.length)for(const row of s.rows)list.append(line(row.label,`${row.detail}  ${row.grade}`));else list.append(line('记性', s.memory), line('用工具', s.tools)); nodes.push(list)
    for (const text of [actionError, s.note, s.tested, s.attempt, data.suspectedChanged ? '可能被换了，建议重新体检。' : '', failed ? '暂时读不到最新状态，下面是上次所知。' : '']) if (text) nodes.push(el('p', text, 'nc-detail'))
    if (failed) nodes.push(button('再试一次', 'retry', () => { void refresh() }))
    if (running) nodes.push(button('取消体检', 'cancel', () => { void perform(async () => { data = /** @type {CheckupView} */ (await v1(call, V1.checkup.cancel, { body: {} })); estimate = null }) }))
    else if (estimate) {
      const quote = el('p', `${estimate.summary}${estimate.windowKnown ? '' : '窗口未知，按保守大小估算。'}`, 'nc-detail')
      quote.dataset.checkup = 'estimate'; nodes.push(quote)
      nodes.push(button('开始体检', 'start', () => { void perform(async () => { data = /** @type {CheckupView} */ (await v1(call, V1.checkup.run, { body: { full: false, expectedTargetKey: estimate?.targetKey } })); estimate = null }) }))
      nodes.push(button('先不测', 'dismiss', () => { estimate = null; render() }))
    } else nodes.push(button(data.profile ? '重新体检' : '体检', 'prepare', () => { void perform(async () => { estimate = /** @type {Estimate} */ (await v1(call, V1.checkup.estimate, { body: { full: false } })) }) }))
    const label = el('label', '', 'nc-detail'), toggle = document.createElement('input'); toggle.type = 'checkbox'; toggle.checked = data.periodicProbe; toggle.disabled = busy || running || failed; toggle.dataset.checkup = 'periodic'
    toggle.addEventListener('change', () => { const enabled = toggle.checked; void perform(async () => { data = /** @type {CheckupView} */ (await v1(call, V1.checkup.settings, { body: { periodicProbe: enabled } })) }) })
    label.append(toggle, document.createTextNode(' 定期复查（少量额度）')); nodes.push(label)
    const active = document.activeElement
    const focusKey = active instanceof HTMLElement && host.contains(active) ? active.dataset.checkup : undefined
    host.replaceChildren(...nodes)
    const replacement = focusKey && host.querySelector(`[data-checkup="${focusKey}"]`)
    if (replacement instanceof HTMLElement) replacement.focus({ preventScroll: true })
  }
  async function perform(/** @type {()=>Promise<void>} */ action) {
    if (busy) return
    ++ticket; busy = true; actionError = ''; render()
    try { await action(); failed = false } catch (e) {
      estimate = null; failed = true
      const code = e instanceof Error ? e.message : typeof e === 'string' ? e : ''
      actionError = code.includes('checkup_rate_limited') ? '这个模型的每日体检次数已用完，请稍后再试。'
        : code.includes('checkup_target_changed') || code === 'stale' ? '体检设置或用量上限变了，请重新确认体检用量。'
        : code.includes('checkup_busy') || code === 'busy' ? '体检已经在做了，请稍等，或先取消这一轮。'
        : code.includes('checkup_invalid_request') ? '这次体检没能开始，请重新打开体检再试。'
        : '这次体检操作没做成，请再试一次。'
    }
    finally { busy = false; if (alive) { render(); schedule(); if (failed) void refresh() } }
  }
  function schedule() {
    clearTimeout(timer)
    if (alive && data?.attempt?.status === 'running') timer = setTimeout(() => { void refresh() }, 2_000)
  }
  async function refresh() {
    if (!alive || busy) return
    const mine = ++ticket
    try {
      const next = /** @type {CheckupView} */ (await v1(call, V1.checkup.get))
      if (!alive || mine !== ticket) return
      if (!next || typeof next.periodicProbe !== 'boolean') throw new Error('invalid_checkup')
      const nextTarget = JSON.stringify(next.target) ?? ''
      if (target !== nextTarget) estimate = null
      target = nextTarget; data = next; failed = false
    } catch { if (!alive || mine !== ticket) return; failed = true }
    render(); schedule()
  }
  render()
  return { refresh, destroy() { alive = false; ++ticket; clearTimeout(timer) } }
}
