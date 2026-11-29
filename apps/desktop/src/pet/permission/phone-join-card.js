// @ts-check
const POLL_MS = 2000
const RECEIPT_MS = 4000

const COPY = {
  zh: {
    title: '连接新手机', code: '核对码', remaining: '剩余', allow: '允许', deny: '拒绝',
    reminder: '请打开 CC 的桌面陪伴，核对手机上的码。',
    approved: '已允许连接。', denied: '已拒绝连接。', expired: '连接请求已过期。',
    already_resolved: '连接请求已处理。', not_found: '这条连接请求已找不到。',
    device_limit: '配对设备已满，请移除一台后重新发起请求。',
    device_storage_failed: '没能保存连接，请在手机上重新发起请求。',
    failed: '没能送出决定，请再试一次。',
  },
  en: {
    title: 'Connect a new phone', code: 'Check code', remaining: 'left', allow: 'Allow', deny: 'Deny',
    reminder: 'Open the CC companion window and check the code shown on your phone.',
    approved: 'Connection allowed.', denied: 'Connection denied.', expired: 'The connection request expired.',
    already_resolved: 'This request has already been handled.', not_found: 'This request is no longer available.',
    device_limit: 'Paired devices are full. Remove a device and try connecting again.',
    device_storage_failed: 'Could not save the connection. Start a new request on your phone.',
    failed: 'Could not send your decision. Please try again.',
  },
}

/** @typedef {{requestId:string, phoneName:string, code:string, expiresAt:number}} JoinItem */
/** @param {{
 *  host: HTMLElement, language: string,
 *  read: () => Promise<unknown>,
 *  resolve: (requestId:string, decision:'allow'|'deny') => Promise<unknown>,
 *  notify: (message:{title:string, body:string}) => Promise<unknown>
 * }} deps */
export function mountPhoneJoinCard({ host, language, read, resolve, notify }) {
  const lang = /^en\b/i.test(language) ? 'en' : 'zh'
  const copy = COPY[lang]
  host.lang = lang
  const doc = host.ownerDocument
  /** @param {string} tag @param {string} className @param {string} [text] */
  function node(tag, className, text = '') {
    const element = doc.createElement(tag)
    element.className = className
    element.textContent = text
    return element
  }

  const card = node('div', 'pet-card')
  card.setAttribute('role', 'group')
  card.setAttribute('aria-label', copy.title)
  const name = node('bdi', 'pet-phone-join-name')
  const check = node('div', 'pet-phone-join-check')
  const code = node('strong', 'pet-phone-join-code')
  const time = node('span', 'pet-card-note')
  check.append(code, time)
  const actions = node('div', 'pet-card-actions')
  const deny = /** @type {HTMLButtonElement} */ (node('button', 'pet-card-deny', copy.deny))
  const allow = /** @type {HTMLButtonElement} */ (node('button', 'pet-card-allow', copy.allow))
  deny.type = allow.type = 'button'
  actions.append(deny, allow)
  card.append(node('p', 'pet-card-title', copy.title), name, check, actions)
  const status = node('p', 'pet-card-note')
  status.setAttribute('role', 'status')
  host.replaceChildren(card, status)

  /** @type {JoinItem[]} */ let items = []
  /** @type {JoinItem | undefined} */ let shown
  /** @type {string | undefined} */ let deciding
  const notified = new Map()
  /** @type {ReturnType<typeof setInterval> | undefined} */ let ticker
  let reading = false, revision = 0, receiptUntil = 0

  /** @param {string} text @param {boolean} [receipt] */
  function note(text, receipt = true) {
    status.textContent = text
    receiptUntil = receipt ? Date.now() + RECEIPT_MS : 0
  }

  function draw() {
    if (receiptUntil && Date.now() >= receiptUntil) {
      receiptUntil = 0
      status.textContent = ''
    }
    const at = Date.now() / 1000
    if (shown && shown.expiresAt <= at && deciding !== shown.requestId) note(copy.expired)
    items = items.filter(item => item.expiresAt > at)
    const item = receiptUntil ? undefined : items[0]
    card.hidden = !item
    status.hidden = !status.textContent
    host.hidden = card.hidden && status.hidden
    shown = item
    if (!item) return
    name.textContent = item.phoneName
    code.textContent = item.code
    code.setAttribute('aria-label', copy.code + ' ' + item.code)
    const seconds = Math.max(0, Math.ceil(item.expiresAt - Date.now() / 1000))
    const clock = Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0')
    time.textContent = lang === 'zh' ? copy.remaining + ' ' + clock : clock + ' ' + copy.remaining
    deny.disabled = allow.disabled = deciding !== undefined || seconds === 0
  }

  async function refresh() {
    if (ticker === undefined) return
    draw()
    if (reading) return
    reading = true
    const current = revision
    try {
      const data = /** @type {{items?: JoinItem[]}} */ (await read())
      if (current !== revision || ticker === undefined) return
      const at = Date.now() / 1000
      items = (Array.isArray(data?.items) ? data.items : []).filter(item => item.expiresAt > at)
      if (shown && !items.some(item => item.requestId === shown?.requestId) && deciding !== shown.requestId) {
        note(shown.expiresAt <= at ? copy.expired : copy.already_resolved)
      }
      for (const [id, expiry] of notified) if (expiry <= at) notified.delete(id)
      const fresh = items.filter(item => !notified.has(item.requestId))
      for (const item of fresh) notified.set(item.requestId, item.expiresAt)
      if (fresh.length) void notify({ title: copy.title, body: copy.reminder }).catch(() => {})
    } catch (error) {
      if (current !== revision || ticker === undefined) return
      items = []
      if (String(error instanceof Error ? error.message : error) === 'join_unavailable') note('', false)
    } finally {
      reading = false
      if (ticker !== undefined) draw()
    }
  }

  /** @param {'allow'|'deny'} decision */
  async function decide(decision) {
    if (!shown || deciding) return
    const target = shown
    if (target.expiresAt <= Date.now() / 1000) {
      items = items.filter(item => item.requestId !== target.requestId)
      note(copy.expired)
      draw()
      return
    }
    deciding = target.requestId
    const current = revision
    note('', false)
    draw()
    let outcome
    try {
      const response = /** @type {{state?: string, error?: string}} */ (await resolve(target.requestId, decision))
      outcome = response?.error ?? response?.state
    } catch (error) {
      outcome = error instanceof Error ? error.message : String(error)
    }
    deciding = undefined
    if (ticker === undefined || current !== revision) return
    revision++ // Ignore any in-flight snapshot taken before the decision.
    switch (outcome) {
      case 'approved': case 'denied': case 'expired': case 'already_resolved':
      case 'not_found': case 'device_limit': case 'device_storage_failed':
        items = items.filter(item => item.requestId !== target.requestId)
        note(copy[outcome])
        break
      case 'join_unavailable':
        items = []
        break
      default:
        note(copy.failed, false)
    }
    draw()
    void refresh()
  }
  deny.addEventListener('click', () => void decide('deny'))
  allow.addEventListener('click', () => void decide('allow'))

  return {
    start() {
      if (ticker !== undefined) return
      ticker = setInterval(() => void refresh(), POLL_MS)
      void refresh()
    },
    stop() {
      clearInterval(ticker)
      ticker = undefined
      revision++
      items = []
      note('', false)
      draw()
    },
  }
}
