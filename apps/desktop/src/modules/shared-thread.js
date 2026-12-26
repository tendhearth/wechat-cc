// @ts-check
/// <reference lib="dom" />
/**
 * 对话区的新画面(试用):一条消息的样子和手机 App 同一份(apps/app/src/desktop/ThreadPage.tsx 打成 ../generated/shared-ui.js)。
 * 设计稿 docs/superpowers/specs/2026-12-25-one-interface-memory-first-design.md「聊天,第一步」。
 *
 * 只换「画」:消息、流式、往前往后翻、发送、搜索、地方都还是 converse.js;滚动和「有新回复」还是 converse-reading.js。
 * 缺省是原来的画面;选了新的就记在这台电脑上。新画面打不开或画崩了 ⇒ 回原来的,不改主人选的。
 */
import { deskDate, messageDay } from './desk-page.js'
import { replyAgentName, replyAttribution, replyProvider } from './reply-avatar.js'

const VIEW_KEY = 'cc.chatView'
const SOURCES = /** @type {Record<string, string>} */ ({ wechat: '微信', desktop: '电脑', phone: '手机' })

/** @typedef {import('./converse.js').ConverseMsg} ConverseMsg */
/** @typedef {import('../../../app/src/desktop/thread-types').ThreadRow} ThreadRow */
/** @typedef {import('../../../app/src/desktop/thread-types').ThreadPart} ThreadPart */
/** @typedef {import('../../../app/src/desktop/thread-types').DesktopThreadSource} ThreadSource */
/** @typedef {{ update(rows: readonly ThreadRow[]): void, rows(): HTMLElement[], selecting(): boolean, unmount(): void }} Mounted */
/** @typedef {{ mountThread(el: HTMLElement, source: ThreadSource): Mounted }} SharedUi */

const pad = (/** @type {number} */ n) => String(n).padStart(2, '0')

/**
 * 桌面的消息 → 新画面要画的一行行。纯函数。
 * @param {readonly ConverseMsg[]} messages
 * @param {{ names?: Record<string, string>, placeOf?: (m: ConverseMsg) => { key: string, name: string } | null | undefined }} [with_]
 * @returns {ThreadRow[]}
 */
export function threadRows(messages, { names = {}, placeOf } = {}) {
  let day = ''
  return messages.map(m => {
    const date = messageDay(m.at)
    const newDay = date && date.toDateString() !== day ? { day: deskDate(date) } : {}
    if (date) day = date.toDateString()
    const head = { id: m.id, ...newDay }
    if (m.matterId || m.terminalId) return { ...head, kind: 'slot' }
    if (m.role === 'error' || m.role === 'system') return { ...head, kind: 'line', tone: m.role, text: m.text }
    if (m.pending) return { ...head, kind: 'line', tone: 'pending', text: m.text }
    const parts = messageParts(m, date, placeOf?.(m) ?? undefined)
    const providers = [...new Set(parts.map(p => replyProvider(p.bubble)).filter(Boolean))]
    return {
      ...head, kind: 'message', parts,
      providers: providers.map(id => ({ id, name: replyAgentName(names, id) })),
      images: m.role === 'user' ? m.images ?? [] : [],
      files: m.role === 'user' ? (m.files ?? []).map((name, i) => ({ name, canOpen: !!m.uploadedFiles?.[i] })) : [],
    }
  })
}

/** @param {ConverseMsg} m @param {Date | null} date @param {{ key: string, name: string } | undefined} place @returns {ThreadPart[]} */
function messageParts(m, date, place) {
  const side = m.role === 'user' ? /** @type {const} */ ('me') : /** @type {const} */ ('cc')
  const all = m.attachments ?? [], narration = m.narration ?? []
  /**
   * @param {import('./reply-avatar.js').ReplyAttribution} who @param {string} text @param {number[]} files @param {number[]} steps
   * @param {{ part?: number, place?: { key: string, name: string }, from?: string }} [more] @returns {ThreadPart}
   */
  const make = (who, text, files, steps, { part, place: at, from } = {}) => ({
    bubble: /** @type {ThreadPart['bubble']} */ ({
      key: part === undefined ? String(m.id) : `${m.id}-${part}`, side, text, at: m.at ?? 0, source: 'desktop', state: 'sent', truncated: false, ...who,
      // 没有字的一段(只有附件、图片或过程)不画空气泡:画面看这一格空不空。真正的附件在下面 attachments 里。
      ...(text.trim() ? {} : { attachments: [{ kind: 'file', name: '' }] }),
      ...(m.legacyMedia ? { originalUnavailable: true } : {}),
      ...(steps.length ? { narration: steps.map(i => narration[i] ?? '') } : {}),
    }),
    caption: [from ?? '', date ? `${pad(date.getHours())}:${pad(date.getMinutes())}` : ''].filter(Boolean).join(' · '),
    attachments: files.flatMap(index => {
      const a = all[index]
      if (!a) return []
      return [a.kind === 'voice' ? { index, kind: a.kind, text: a.text }
        : a.kind === 'sticker' ? { index, kind: a.kind, label: a.label, ...(a.image ? { image: a.image } : {}), canOpen: !!(m.messageId && a.file) }
          : { index, kind: a.kind, name: a.name, canOpen: !!m.messageId, ...(a.ref ? { ref: a.ref } : {}) }]
    }),
    speak: side === 'cc' && !!text.trim(),
    ...(part === undefined ? {} : { part }), ...(at ? { place: at } : {}),
  })
  const from = m.projection || (replyProvider(m) ? '' : SOURCES[m.source ?? 'desktop'] ?? '')
  const every = all.map((_, i) => i), steps = narration.map((_, i) => i)
  if (side === 'me' || !m.replyParts?.length) return [make(replyAttribution(m), m.text, every, steps, { from, ...(place ? { place } : {}) })]
  // 一次回复分成几段(CC 和执行者轮着说):每段只带自己的附件和过程,没人认领的放最后。
  const first = m.replyParts.findIndex(p => p.text.trim() || p.truncated)
  /** @type {Set<number>} */ const usedFiles = new Set()
  /** @type {Set<number>} */ const usedSteps = new Set()
  const claim = (/** @type {number[]} */ wanted, /** @type {Set<number>} */ used) => wanted.filter(i => !used.has(i) && !!used.add(i))
  const parts = m.replyParts.map((p, part) => make(replyAttribution(p), p.text + (p.truncated ? '…' : ''), claim(p.attachmentIndexes, usedFiles), claim(p.narrationIndexes, usedSteps),
    { part, ...(place && part === first ? { place } : {}) }))
  const files = every.filter(i => !usedFiles.has(i)), rest = steps.filter(i => !usedSteps.has(i))
  if (files.length || rest.length) parts.push(make(replyAttribution(m), '', files, rest, { part: parts.length }))
  return parts
}

/** 正文里的外部链接:造一个链接点一下,走全站同一条路(external-links.js 转给系统浏览器)。 @param {string} url */
function openLink(url) {
  const a = document.createElement('a')
  a.href = url; a.target = '_blank'; a.rel = 'noopener noreferrer'; a.hidden = true
  document.body.append(a); a.click(); a.remove()
}

/** @returns {boolean} */
function prefersNew() {
  try { return localStorage.getItem(VIEW_KEY) === 'new' } catch { return false }
}

/**
 * @param {{ button: HTMLButtonElement, actions: Omit<ThreadSource, 'openLink' | 'failed'>, referenceHtml: (m: ConverseMsg) => string,
 *   rowsOf: (messages: readonly ConverseMsg[]) => ThreadRow[], repaint: () => void, load?: () => Promise<SharedUi> }} deps
 *   referenceHtml:交办的事 / 终端会话那两种行,照旧由桌面画(状态会从别处改它们),放进新画面的空位里
 *   repaint:换了画面以后重画
 */
export function createSharedThread({ button, actions, referenceHtml, rowsOf, repaint, load = () => /** @type {Promise<any>} */ (import('../generated/shared-ui.js')) }) {
  const host = document.createElement('div')
  host.id = 'converse-thread'
  /** @type {Mounted | null} */ let mounted = null
  /** @type {Promise<void> | null} */ let mounting = null
  let on = false
  /** @type {Map<number, { sig: string, node: Element }>} */ const references = new Map()

  function reflect(note = '') {
    button.textContent = note || (on ? '用原来的画面' : '试试新的对话画面')
  }
  /** @param {unknown} error */
  function fail(error) {
    console.error('shared chat view failed', error)
    const broken = mounted
    mounted = null; on = false
    reflect('新画面没打开，再试一次')
    // 可能正画到一半:等这一次画完再换
    queueMicrotask(() => { try { broken?.unmount() } catch { /* 已经坏了 */ } references.clear(); host.replaceChildren(); repaint() })
  }
  async function open() {
    on = true; reflect()
    try {
      const wait = mounting ??= load().then(ui => { mounted ??= ui.mountThread(host, { ...actions, openLink, failed: fail }) }).finally(() => { mounting = null })
      await wait
    } catch (error) { fail(error); return }
    if (on) repaint()
  }
  button.addEventListener('click', () => {
    const next = !on
    try { localStorage.setItem(VIEW_KEY, next ? 'new' : 'old') } catch { /* 记不住就只管这一次 */ }
    if (next) { void open(); return }
    on = false; reflect(); repaint()
  })

  /** @param {readonly ConverseMsg[]} messages */
  function paintReferences(messages) {
    /** @type {Set<number>} */ const live = new Set()
    for (const m of messages) {
      if (!m.matterId && !m.terminalId) continue
      live.add(m.id)
      const sig = JSON.stringify([m.text, m.matterId, m.terminalId, !!m.historical])
      const old = references.get(m.id)
      if (old?.sig === sig) continue
      const template = document.createElement('template')
      template.innerHTML = referenceHtml(m)
      const node = template.content.firstElementChild
      if (!node) continue
      node.slot = `row-${m.id}`
      old?.node.remove(); host.append(node)
      references.set(m.id, { sig, node })
    }
    for (const [id, { node }] of references) if (!live.has(id)) { node.remove(); references.delete(id) }
  }

  /** converse-reading.js 拿它画和量;同一个对象,换画面才换。 */
  const surface = {
    host,
    /** @param {readonly any[]} messages */
    paint(messages) {
      try { paintReferences(messages); mounted?.update(rowsOf(messages)) } catch (error) { fail(error) }
    },
    rows: () => mounted?.rows() ?? [],
    selecting: () => mounted?.selecting() ?? false,
  }
  reflect()
  return {
    /** 上次选了新的 ⇒ 打开。 */
    start() { if (prefersNew()) void open() },
    /** 现在用新画面 ⇒ 给出来;还没加载好 / 用原来的 ⇒ null。 */
    surface: () => on && mounted ? surface : null,
    /** 某一条消息的元素。 @param {number} id */
    row: id => on ? surface.rows().find(node => node.dataset.converseMessage === String(id)) : undefined,
  }
}
