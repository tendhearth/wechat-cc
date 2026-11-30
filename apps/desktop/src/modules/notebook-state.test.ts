import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import type { NotebookEntryT } from '@wechat-cc/protocol'
import { callNotebook } from '../daemon-client.js'
import {
  createNotebookQueue, NOTEBOOK_CACHE_KEY, NOTEBOOK_DELETIONS_KEY, NOTEBOOK_QUEUE_KEY, notebookDeletionJournal, notebookDay, notebookDateLabel, notebookPenStyle, notebookPeriod, notebookSignaturePeriod,
} from './notebook-state.js'

describe('桌面本子', () => {
  it('本机日期可作离线初值，日期标签按传入的今天显示', () => {
    const today = notebookDay(new Date(2026, 10, 4, 23, 30))
    expect(today).toBe('2026-11-04')
    expect(notebookDateLabel(today, today)).toBe('今天')
    expect(notebookDateLabel('2026-10-28', today)).toBe('10 月 28 日')
  })

  it.each([
    [0, '夜里'], [4, '夜里'], [5, '清晨'], [8, '上午'], [12, '下午'], [17, '傍晚'], [20, '夜里'],
  ])('本地 %s 点落款为 %s', (hour, label) => {
    expect(notebookPeriod(new Date(2026, 10, 4, hour).getTime())).toBe(label)
  })

  it('按本子时区决定落款和合并，旧回应沿用本地时间', () => {
    const first = { author: 'cc', day: '2026-11-04', createdAt: Date.parse('2026-11-04T19:00:00Z') } as NotebookEntryT
    const next = { ...first, createdAt: Date.parse('2026-11-04T20:00:00Z') }
    const zone = notebookPeriod(first.createdAt) === notebookPeriod(next.createdAt) ? 'UTC' : 'Pacific/Honolulu'
    expect(notebookSignaturePeriod(first, next, zone)).toBe(zone === 'UTC' ? '傍晚' : undefined)
    expect(notebookSignaturePeriod(first, undefined, zone)).toBe(zone === 'UTC' ? '傍晚' : '上午')
    const localFirst = { ...first, createdAt: new Date(2026, 10, 4, 11).getTime() }
    const localNext = { ...first, createdAt: new Date(2026, 10, 4, 12).getTime() }
    expect(notebookSignaturePeriod(localFirst, localNext)).toBe('上午')
  })

  it.each([
    ['kai', 'blueBlack', '"TH Pen Kai", ', 'normal', 'blue-black'],
    ['fangsong', 'darkGreen', '"TH Pen Fangsong", ', 'normal', 'dark-green'],
    ['hand', 'ochre', '"TH Pen Hand", ', 'normal', 'ochre'],
    ['songItalic', 'greyPurple', '', 'italic', 'grey-purple'],
  ] as const)('把 %s 和 %s 映射到随包字和墨色 token', (font, ink, stack, fontStyle, token) => {
    expect(notebookPenStyle({ font, ink }, true)).toEqual({
      fontFamily: stack + 'var(--th-font-serif)', fontStyle, color: `var(--th-notebook-${token})`,
    })
  })

  it('已存字体不可用时退到宋体斜，保留墨色', () => {
    expect(notebookPenStyle({ font: 'kai', ink: 'ochre' }, false)).toEqual({
      fontFamily: 'var(--th-font-serif)', fontStyle: 'italic', color: 'var(--th-notebook-ochre)',
    })
  })

  it('从生成的调用表传日期和可用字体', async () => {
    const transport = vi.fn().mockResolvedValue({})
    await callNotebook(transport, { day: '2026-11-04', fonts: 'kai,songItalic' })
    await callNotebook(transport, { action: 'strike', body: { id: 'sample', struck: true } })
    await callNotebook(transport, { action: 'delete', body: { id: 'sample' } })
    expect(transport.mock.calls).toEqual([
      ['GET', '/v1/notebook?day=2026-11-04&fonts=kai%2CsongItalic'],
      ['POST', '/v1/notebook/strike', { id: 'sample', struck: true }],
      ['POST', '/v1/notebook/delete', { id: 'sample' }],
    ])
  })

  it('失败留队，重开后用同一个 clientId 重发，成功才出队', async () => {
    const items = new Map<string, string>()
    const storage: Storage = {
      get length() { return items.size },
      key: index => [...items.keys()][index] ?? null,
      clear: () => items.clear(),
      getItem: key => items.get(key) ?? null,
      setItem: (key, value) => { items.set(key, value) },
      removeItem: key => { items.delete(key) },
    }
    const pending = { clientId: 'local-1', body: '一行字', day: '2026-11-04', createdAt: 1 }
    const receipt: NotebookEntryT = {
      id: '682261b1-e8b7-4a6b-9edd-11a51bb6eeae', clientId: pending.clientId, body: pending.body,
      createdAt: 2, day: '2026-11-05', refId: null, struckAt: null, origin: 'desktop', author: 'owner',
    }
    const send = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(receipt)
    const acknowledge = vi.fn()
    const queue = createNotebookQueue(storage, send, acknowledge)
    queue.add(pending)
    await queue.flush()
    expect(queue.entries()).toEqual([pending])
    expect(acknowledge).not.toHaveBeenCalled()

    const reopened = createNotebookQueue(storage, send, acknowledge)
    await Promise.all([reopened.flush(), reopened.flush()])
    expect(send.mock.calls).toEqual(Array.from({ length: 2 }, () => [{ body: pending.body, clientId: pending.clientId }]))
    expect(acknowledge).toHaveBeenCalledExactlyOnceWith(pending, receipt)
    expect(reopened.entries()).toEqual([])
    expect(storage.getItem(NOTEBOOK_QUEUE_KEY)).toBe('[]')
  })

  it('服务端确认旧写入已被删除时出队，不把那行重新画回来', async () => {
    const send = vi.fn(async () => null)
    const acknowledge = vi.fn()
    const queue = createNotebookQueue(null, send, acknowledge)
    queue.add({ clientId: 'deleted', body: '旧字', day: '2026-11-04', createdAt: 1 })
    await queue.flush()
    await queue.flush()
    expect(queue.entries()).toEqual([])
    expect(send).toHaveBeenCalledTimes(1)
    expect(acknowledge).not.toHaveBeenCalled()
  })
})

it('replays interrupted localStorage cleanup for a deleted owner, reply and queued write', () => {
  const items = new Map<string, string>()
  let interrupted = true
  const storage: Storage = {
    get length() { return items.size },
    key: index => [...items.keys()][index] ?? null,
    clear: () => items.clear(),
    getItem: key => items.get(key) ?? null,
    setItem: (key, value) => {
      if (interrupted && key === NOTEBOOK_CACHE_KEY) throw new Error('interrupted')
      items.set(key, value)
    },
    removeItem: key => { items.delete(key) },
  }
  const reply = { id: 'reply', clientId: null, body: 'private reply' }
  const retained = { id: 'other', clientId: null, body: 'other note' }
  const queue = [{ clientId: 'deleted-write', body: 'private note' }, { clientId: 'offline', body: 'keep' }]
  items.set(NOTEBOOK_CACHE_KEY, JSON.stringify({ entries: [reply, retained] }))
  items.set(NOTEBOOK_QUEUE_KEY, JSON.stringify(queue))
  const journal = notebookDeletionJournal(storage)
  journal.add([
    { id: 'owner', clientId: 'deleted-write', clearsPenReason: false },
    { id: 'reply', clientId: null, clearsPenReason: false },
  ])
  journal.flush()
  expect(items.has(NOTEBOOK_DELETIONS_KEY)).toBe(true)
  interrupted = false
  notebookDeletionJournal(storage).flush()
  expect(items.has(NOTEBOOK_DELETIONS_KEY)).toBe(false)
  expect(JSON.parse(items.get(NOTEBOOK_CACHE_KEY)!)).toEqual({ entries: [retained] })
  expect(JSON.parse(items.get(NOTEBOOK_QUEUE_KEY)!)).toEqual([queue[1]])
})

it('shows the future-read wording and sets a separate delete style and explicit ruled line spacing', () => {
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8')
  const css = readFileSync(new URL('../styles/notebook.css', import.meta.url), 'utf8')
  expect(html).toContain('划掉的，CC 以后不会再读。')
  expect(html).toContain('删掉后 CC 以后也读不到了。')
  expect(css).toMatch(/button\[data-confirm\][^{]*\{[^}]*color: var\(--th-bad\);[^}]*font-weight: 500;/)
  expect(css).toMatch(/\.notebook-text\s*\{[^}]*line-height: var\(--notebook-line\);/)
  expect(css).toContain('--notebook-rule-offset: calc(var(--notebook-line) - 4px)')
})
