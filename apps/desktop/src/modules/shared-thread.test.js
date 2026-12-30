// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest'
import { createSharedThread, threadRows } from './shared-thread.js'

const flush = () => new Promise(resolve => setTimeout(resolve, 0))
const at = new Date(2026, 11, 25, 9, 5).getTime()

describe('消息 → 新画面的行', () => {
  it('同一天只有一条日期线;错误、等待、交办的事各归各的样子', () => {
    const rows = threadRows([
      { id: 1, role: 'user', text: '在吗', at }, { id: 2, role: 'cc', text: '在', at }, { id: 3, role: 'cc', text: '…', pending: true },
      { id: 4, role: 'error', text: '没送到' }, { id: 5, role: 'cc', text: '整理照片', matterId: 'm1' }, { id: 6, role: 'cc', text: '早', at: at + 86_400_000 },
    ])
    expect(rows.map(r => [r.kind, r.tone, !!r.day])).toEqual([['message', undefined, true], ['message', undefined, false], ['line', 'pending', false], ['line', 'error', false], ['slot', undefined, false], ['message', undefined, true]])
    expect(rows[0].parts[0]).toMatchObject({ caption: '电脑 · 09:05', speak: false })
    expect(rows[1].parts[0]).toMatchObject({ caption: '电脑 · 09:05', speak: true })
  })
  it('分段的回复:附件和过程各归各段、只出现一次,没人认领的放最后;地方名只在第一段有字的上面', () => {
    const file = name => ({ kind: 'file', name })
    const [row] = threadRows([{ id: 7, role: 'cc', text: '甲乙', messageId: 'x7', attachments: [file('a'), file('b'), file('c')], narration: ['一', '二'],
      replyParts: [{ text: '', attachmentIndexes: [0], narrationIndexes: [] }, { text: '乙', truncated: true, speaker: 'agent', provider: 'codex', attachmentIndexes: [0, 1], narrationIndexes: [0] }] }],
    { names: { codex: '小码' }, placeOf: () => ({ key: 'k', name: '家' }) })
    expect(row.parts.map(p => [p.bubble.text, p.attachments.map(a => a.index), p.bubble.narration, p.place?.name])).toEqual([['', [0], undefined, undefined], ['乙…', [1], ['一'], '家'], ['', [2], ['二'], undefined]])
    expect(row.providers).toEqual([{ id: 'codex', name: '小码' }])
  })
})

function setup(over = {}) {
  document.body.innerHTML = '<button></button>'
  const ui = { update: vi.fn(), rows: () => [], selecting: () => false, unmount: vi.fn() }
  const deps = { button: document.querySelector('button'), actions: {}, referenceHtml: m => `<div data-matter-id="${m.matterId}">${m.text}</div>`, rowsOf: list => threadRows(list), repaint: vi.fn(),
    load: vi.fn(async () => ({ mountThread: (_el, source) => { ui.source = source; return ui } })), ...over }
  const thread = createSharedThread(deps)
  thread.start()
  return { ...deps, ui, thread }
}

describe('打开和备用', () => {
  it('一开始就加载;没加载好之前先不画,免得先闪一下备用的画法', async () => {
    const s = setup()
    expect(s.thread.loading()).toBe(true); expect(s.thread.surface()).toBeNull(); expect(s.repaint).not.toHaveBeenCalled()
    await flush()
    expect(s.thread.loading()).toBe(false); expect(s.thread.surface()).not.toBeNull()
    expect(s.repaint).toHaveBeenCalledTimes(1); expect(s.button.hidden).toBe(true)
  })
  it('打不开、画崩了 ⇒ 用备用的画法并重画;再试一次能换回来', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    let broken = true
    const ui = { update: vi.fn(), rows: () => [], selecting: () => false, unmount: vi.fn() }
    let source
    const s = setup({ load: vi.fn(async () => { if (broken) throw new Error('boom'); return { mountThread: (_el, given) => { source = given; return ui } } }) }); await flush()
    expect(s.thread.surface()).toBeNull(); expect(s.thread.loading()).toBe(false); expect(s.repaint).toHaveBeenCalledTimes(1)
    expect(s.button.hidden).toBe(false); expect(s.button.textContent).toContain('再试一次')
    broken = false; s.button.click(); await flush()
    expect(s.thread.surface()).not.toBeNull(); expect(s.button.hidden).toBe(true); expect(s.repaint).toHaveBeenCalledTimes(2)
    source.failed(new Error('render')); await flush()
    expect(s.thread.surface()).toBeNull(); expect(ui.unmount).toHaveBeenCalled(); expect(s.button.hidden).toBe(false); expect(s.repaint).toHaveBeenCalledTimes(3)
    error.mockRestore()
  })
  it('交办的事留在外面那层、没变就是同一个节点:别处按 data-matter-id 改它的状态', async () => {
    const s = setup(); await flush()
    const surface = s.thread.surface(), matter = { id: 5, role: 'cc', text: '整理照片', matterId: 'm1' }
    document.body.append(surface.host)
    surface.paint([matter])
    const node = document.querySelector('[data-matter-id="m1"]')
    expect(node.slot).toBe('row-5')
    surface.paint([matter, { id: 6, role: 'cc', text: '好' }])
    expect(document.querySelector('[data-matter-id="m1"]')).toBe(node)
    surface.paint([])
    expect(document.querySelector('[data-matter-id="m1"]')).toBeNull()
  })
})
