// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest'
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

describe('换画面', () => {
  beforeEach(() => localStorage.clear())
  it('缺省是原来的,那个包不加载;点了换新的并记住,再点换回来也记住', async () => {
    const s = setup(); await flush()
    expect(s.load).not.toHaveBeenCalled(); expect(s.thread.surface()).toBeNull()
    s.button.click(); await flush()
    expect(s.thread.surface()).not.toBeNull(); expect(s.repaint).toHaveBeenCalledTimes(1)
    const again = setup(); await flush()
    expect(again.thread.surface()).not.toBeNull()
    again.button.click()
    expect(again.thread.surface()).toBeNull()
    const last = setup(); await flush()
    expect(last.load).not.toHaveBeenCalled()
  })
  it('打不开、画崩了 ⇒ 回原来的并重画,选的不改', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    localStorage.setItem('cc.chatView', 'new')
    const s = setup({ load: vi.fn(async () => { throw new Error('boom') }) }); await flush()
    expect(s.thread.surface()).toBeNull(); expect(s.repaint).toHaveBeenCalled(); expect(s.button.textContent).toContain('再试一次')
    const t = setup(); await flush()
    t.ui.source.failed(new Error('render')); await flush()
    expect(t.thread.surface()).toBeNull(); expect(t.ui.unmount).toHaveBeenCalled(); expect(t.repaint).toHaveBeenCalledTimes(2)
    expect(localStorage.getItem('cc.chatView')).toBe('new')
    error.mockRestore()
  })
  it('交办的事留在外面那层、没变就是同一个节点:别处按 data-matter-id 改它的状态', async () => {
    localStorage.setItem('cc.chatView', 'new')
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
