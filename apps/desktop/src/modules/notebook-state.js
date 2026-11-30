// @ts-check
/** @typedef {{ clientId: string, body: string, day: string, createdAt: number }} NotebookPending */
/** @typedef {import('@wechat-cc/protocol').NotebookEntryT} NotebookEntry */
/** @typedef {import('@wechat-cc/protocol').NotebookPenT} NotebookPen */

/** @param {readonly import('@wechat-cc/protocol').NotebookDeletionT[]} deleted */
export function notebookDeletionEffects(deleted) {
  const ids = new Set(deleted.map(row => row.id))
  const clients = new Set(deleted.flatMap(row => row.clientId == null ? [] : [row.clientId]))
  return {
    clients,
    /** @param {NotebookEntry} entry */
    keep: entry => !ids.has(entry.id) && (entry.clientId == null || !clients.has(entry.clientId)),
    clearsPenReason: deleted.some(row => row.clearsPenReason),
  }
}

export const NOTEBOOK_QUEUE_KEY = 'tendhearth.notebook.queue.v1'
export const NOTEBOOK_CACHE_KEY = 'tendhearth.notebook.page.v1'
export const NOTEBOOK_DELETIONS_KEY = 'tendhearth.notebook.deletions.v1'

/** @param {Storage | null} storage */
export function notebookDeletionJournal(storage) {
  const saved = readNotebookStorage(storage, NOTEBOOK_DELETIONS_KEY)
  /** @type {import('@wechat-cc/protocol').NotebookDeletionT[]} */
  let pending = Array.isArray(saved) ? saved : []
  return {
    /** @param {readonly import('@wechat-cc/protocol').NotebookDeletionT[]} deleted */
    add(deleted) { pending.push(...deleted) },
    effects: () => notebookDeletionEffects(pending),
    flush() {
      if (!pending.length || !storage) return
      try {
        storage.setItem(NOTEBOOK_DELETIONS_KEY, JSON.stringify(pending))
        const { keep, clients, clearsPenReason } = notebookDeletionEffects(pending)
        const page = readNotebookStorage(storage, NOTEBOOK_CACHE_KEY)
        if (Array.isArray(page?.entries)) {
          page.entries = page.entries.filter(keep)
          if (clearsPenReason && page.pen) page.pen.reason = ''
          storage.setItem(NOTEBOOK_CACHE_KEY, JSON.stringify(page))
        }
        const queue = readNotebookStorage(storage, NOTEBOOK_QUEUE_KEY)
        if (Array.isArray(queue)) {
          storage.setItem(NOTEBOOK_QUEUE_KEY, JSON.stringify(queue.filter(row => !clients.has(row.clientId))))
        }
        storage.removeItem(NOTEBOOK_DELETIONS_KEY)
        pending = []
      } catch { /* Keep the journal available on storage failure. */ }
    },
  }
}

/** @param {Storage | null} storage @param {string} key */
export function readNotebookStorage(storage, key) {
  try { return JSON.parse(storage?.getItem(key) ?? 'null') } catch { return null }
}

/** @param {Storage | null} storage @param {string} key @param {unknown} value */
export function writeNotebookStorage(storage, key, value) {
  try { storage?.setItem(key, JSON.stringify(value)) } catch { /* Keep writing in memory. */ }
}

/** @param {Date} [date] */
export function notebookDay(date = new Date()) {
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${date.getFullYear()}-${month}-${day}`
}

/** @param {string} day @param {string} [today] */
export function notebookDateLabel(day, today) {
  if (day === today) return '今天'
  const [, month, date] = day.split('-')
  return `${Number(month)} 月 ${Number(date)} 日`
}

/** @param {number} timestamp @param {string} [timeZone] */
export function notebookPeriod(timestamp, timeZone) {
  const hour = timeZone === undefined ? new Date(timestamp).getHours()
    : Number(new Intl.DateTimeFormat('en', { timeZone, hour: 'numeric', hourCycle: 'h23' }).format(timestamp))
  if (hour < 5 || hour >= 20) return '夜里'
  if (hour < 8) return '清晨'
  if (hour < 12) return '上午'
  if (hour < 17) return '下午'
  return '傍晚'
}

/** @param {NotebookEntry} entry @param {NotebookEntry | undefined} next @param {string} [timeZone] */
export function notebookSignaturePeriod(entry, next, timeZone) {
  if (entry.author !== 'cc') return
  const period = notebookPeriod(entry.createdAt, timeZone)
  if (next?.author === 'cc' && next.day === entry.day && notebookPeriod(next.createdAt, timeZone) === period) return
  return period
}

const fonts = {
  kai: '"TH Pen Kai"',
  hand: '"TH Pen Hand"',
  fangsong: '"TH Pen Fangsong"',
}

export const NOTEBOOK_FONT_KEYS = [...Object.keys(fonts), 'songItalic'].join(',')

/** @param {NotebookPen['font'] | 'xingkai'} font */
export function notebookPenFamily(font) {
  const key = font === 'xingkai' ? 'hand' : font
  return key !== 'songItalic' && Object.hasOwn(fonts, key) ? fonts[key] : undefined
}

const inks = {
  blueBlack: 'var(--th-notebook-blue-black)',
  darkGreen: 'var(--th-notebook-dark-green)',
  ochre: 'var(--th-notebook-ochre)',
  greyPurple: 'var(--th-notebook-grey-purple)',
}

/** @param {Pick<NotebookPen, 'font' | 'ink'>} pen @param {boolean} loaded */
export function notebookPenStyle(pen, loaded) {
  const family = loaded ? notebookPenFamily(pen.font) : undefined
  return {
    fontFamily: family ? `${family}, var(--th-font-serif)` : 'var(--th-font-serif)',
    fontStyle: family ? 'normal' : 'italic',
    color: inks[pen.ink] ?? inks.blueBlack,
  }
}

/**
 * @param {Storage | null} storage
 * @param {(body: {body: string, clientId: string}) => Promise<NotebookEntry | null>} send
 * @param {(pending: NotebookPending, entry: NotebookEntry) => void} acknowledge
 */
export function createNotebookQueue(storage, send, acknowledge) {
  const cached = readNotebookStorage(storage, NOTEBOOK_QUEUE_KEY)
  /** @type {NotebookPending[]} */
  const pending = Array.isArray(cached) ? cached : []
  const persist = () => writeNotebookStorage(storage, NOTEBOOK_QUEUE_KEY, pending)
  let running = false

  /** @param {string} clientId */
  function discard(clientId) {
    const index = pending.findIndex(row => row.clientId === clientId)
    if (index === -1) return
    pending.splice(index, 1)
    persist()
  }

  return {
    discard,
    entries: () => pending.slice(),
    /** @param {NotebookPending} entry */
    add(entry) {
      pending.push(entry)
      persist()
    },
    async flush() {
      if (running) return
      running = true
      const attempted = new Set()
      try {
        // Failed rows stay in the queue while later rows get their own attempt.
        let row
        while ((row = pending.find(item => !attempted.has(item.clientId)))) {
          attempted.add(row.clientId)
          try {
            const entry = await send({ body: row.body, clientId: row.clientId })
            if (!pending.includes(row)) continue
            if (entry !== null) {
              if (entry?.clientId !== row.clientId || !entry.day) continue
              acknowledge(row, entry)
            }
            discard(row.clientId)
          } catch { /* Retry with the same clientId. */ }
        }
      } finally {
        running = false
      }
    },
  }
}
