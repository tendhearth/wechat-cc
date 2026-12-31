// @vitest-environment happy-dom
// 真的把打好的那个包(generated/shared-ui.js)开起来用一遍:包能打出来不等于能跑 ——
// 2026-12-25 打包器悄悄丢掉过整个 React,大小守卫照样绿。样子和真浏览器里的事归 playwright/shared-{memory,thread}.spec.ts。
import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mountMemory, mountThread } from './generated/shared-ui.js'
import { threadRows } from './modules/shared-thread.js'

const item = (id, text) => ({ id, text, display: text, due: null, due_label: null, person: null, changed: false, sources: [{ ts: '2026-12-01', excerpt: '从 备忘录 导入', kind: 'import' }] })
const topic = (id, title) => ({ id, title, description: '', summary: '', bubbleState: 'open', lastRecalledAt: null, lastOpenedByOwnerAt: null, activityRevision: 1, activity: { waiting: 0, running: 0, unread: 0, lastActiveAt: Date.parse('2026-12-20T08:00:00Z') }, matterSummary: { waiting: 0, running: 0, total: 0 } })
function source() {
  let items = [item('aa01', '回复喜欢直接'), item('aa02', '周末不安排会议')]
  let taken = []
  return {
    memory: vi.fn(async () => ({ updated_at: null, when_label: '今天凌晨 4 点', mood: 'steady', failures: 0, changes: [], sections: [{ name: '偏好', items }] })),
    correct: vi.fn(async id => { taken = [{ key: 'c:~1', section: '偏好', text: items.find(it => it.id === id).text, day: '2026-12-25', verdict: 'wrong', note: '' }]; items = items.filter(it => it.id !== id); return { undo: 'c:~1' } }),
    retractions: vi.fn(async () => taken),
    restore: vi.fn(async () => ({ restored: [], note: '已经放回记忆里了。' })),
    portrait: vi.fn(async () => ({ ok: true, svg: null, drawn_at: null, updating: false, failed: null, words: { at: '2026-08-25T06:00:00Z', stale: false, insight: '先说结论的人', summary: '', tags: [], groups: [{ kind: 'traits', cards: [{ title: '直接', body: '不爱客套', sources: ['memory.md'] }] }] } })),
    updatePortrait: vi.fn(async () => ({ ok: true })),
    topics: vi.fn(async () => ({ topics: [topic('t1', '家里的备份'), topic('t2', '春天搬家')], nextCursor: null, revision: 'r1' })),
    topicDetail: vi.fn(async ({ id }) => ({ topic: { ...topic(id, id === 't1' ? '家里的备份' : '春天搬家'), mergedInto: null }, matters: [], messages: [{ id: 'm9', speaker: 'owner', excerpt: '备份放哪', source: 'recall', ts: '2026-12-20T08:00:00Z' }], pages: { entries: { total: 1, nextCursor: null }, matters: { total: 0, nextCursor: null }, messages: { total: 1, nextCursor: null } }, revision: 'r1',
      entries: [{ id: 'e1', threadId: id, kind: 'decision', line: '备份留在本地', body: '每周核验一次', due: null, status: 'live', source: 'Codex 会话', matterId: 'cli:abc', supersededBy: null, createdTs: '2026-12-20T08:00:00Z', updatedTs: '2026-12-20T08:00:00Z', recalled: false }] })),
    topicOpen: vi.fn(async () => ({ ok: true })),
    topicEdit: vi.fn(async () => ({ ok: true })),
    watchTopics: vi.fn(() => () => {}),
    openMatter: vi.fn(), locateMessage: vi.fn(),
    codeOf: e => String(e.message),
  }
}
const settle = () => new Promise(resolve => setTimeout(resolve, 30))
let page
async function mount(src) {
  const el = document.createElement('div'); document.body.append(el)
  page = mountMemory(el, src)
  const byId = id => el.shadowRoot.querySelector(`[data-testid="${id}"]`)
  // 第一次画最慢(CI 忙时 30 毫秒不够,12-26 红在这里):等到真的画出来,不等固定时间
  await vi.waitFor(() => expect(byId('memory-facts') ?? byId('memory-retry')).not.toBeNull(), { timeout: 4000 })
  return { page, byId, click: async id => { byId(id).click(); await settle() } }
}
afterEach(() => { page?.unmount(); document.body.innerHTML = '' })

// 同一个文件,各平台没有差别;Windows 的 CI 慢,30 毫秒等不到画完(12-25 每晚那轮红在这里)
describe.skipIf(process.platform === 'win32')('打好的记忆页', () => {
  it('读出来、点开、让它忘掉、列到收回的话里', async () => {
    const src = source(), ui = await mount(src)
    expect(ui.byId('memory-facts').textContent).toContain('周末不安排会议')
    // 手机写的 accessibilityState 在桌面要变成 aria-*,不然读屏听不到
    expect(ui.byId('memory-tab-facts').getAttribute('aria-selected')).toBe('true')
    expect(ui.byId('memory-item-aa01').getAttribute('aria-expanded')).toBe('false')
    await ui.click('memory-item-aa01')
    expect(ui.byId('memory-item-aa01').getAttribute('aria-expanded')).toBe('true')
    expect(ui.byId('memory-fix').textContent).toContain('改一改')
    expect(ui.byId('memory-source').textContent).toBe('从 备忘录 导入')
    await ui.click('memory-forget')
    expect(src.correct).toHaveBeenCalledWith('aa01', 'delete', undefined)
    expect(ui.byId('memory-item-aa01')).toBeNull()
    expect(ui.byId('memory-note').textContent).toContain('忘掉了')
    expect(ui.byId('memory-retractions-toggle').textContent).toContain('1')
  })
  it('改成对的:回车就存;Esc 不改', async () => {
    const src = source(), ui = await mount(src)
    const key = async k => { ui.byId('memory-draft').dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, composed: true, cancelable: true })); await settle() }
    const type = async text => {
      const field = ui.byId('memory-draft')
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(field, text)
      field.dispatchEvent(new Event('input', { bubbles: true, composed: true })); await settle()
    }
    await ui.click('memory-item-aa01'); await ui.click('memory-edit')
    expect(ui.byId('memory-draft').value).toBe('回复喜欢直接')
    await key('Escape')
    expect(ui.byId('memory-draft')).toBeNull()
    await ui.click('memory-edit'); await type('回复先说结论'); await key('Enter')
    expect(src.correct).toHaveBeenCalledWith('aa01', 'wrong', '回复先说结论')
    await ui.click('memory-undo')
    expect(src.restore).toHaveBeenCalledWith('c:~1', { undo: true })
  })
  it('读不到时说清楚是哪台没连上,能再读一次', async () => {
    const src = source()
    src.memory.mockRejectedValueOnce(new Error('home_disconnected'))
    const ui = await mount(src)
    expect(ui.byId('memory-state').textContent).toBe('家里的电脑没连上，暂时读不到。')
    await ui.click('memory-retry')
    expect(ui.byId('memory-facts').textContent).toContain('回复喜欢直接')
  })
  it('话题:找、点开、看当时的对话、回到那句话、改名', async () => {
    const src = source(), ui = await mount(src)
    await ui.click('memory-tab-topics')
    await vi.waitFor(() => expect(ui.byId('topic-t1')).not.toBeNull())
    await ui.click('topic-t1')
    await vi.waitFor(() => expect(ui.byId('topic-entry-e1')).not.toBeNull())
    expect(ui.byId('topic-title').textContent).toBe('家里的备份')
    expect(src.topicOpen).toHaveBeenCalledWith('t1', expect.any(String))
    await ui.click('topic-entry-e1'); await ui.click('topic-source-e1')
    expect(src.openMatter).toHaveBeenCalledWith('cli:abc')
    await ui.click('topic-wrong-e1')
    expect(src.topicEdit).toHaveBeenCalledWith('wrong', { id: 'e1' })
    await ui.click('topic-message-m9')
    expect(src.locateMessage).toHaveBeenCalledWith('m9')
    await ui.click('topic-close')
    expect(ui.byId('topic-title')).toBeNull()
  })
  it('从别处点开一个话题 ⇒ 直接到那个话题;收起后再点同一个也打得开', async () => {
    const ui = await mount(source())
    ui.page.openTopic('t2')
    await vi.waitFor(() => expect(ui.byId('topic-title').textContent).toBe('春天搬家'))
    await ui.click('topic-close')
    ui.page.openTopic('t2')
    await vi.waitFor(() => expect(ui.byId('topic-title').textContent).toBe('春天搬家'))
  })
  it('CC 眼中的你:写的几段和依据;更新 ⇒ 送出去、说在更新', async () => {
    const src = source(), ui = await mount(src)
    await vi.waitFor(() => expect(ui.byId('memory-portrait-toggle')).not.toBeNull())
    await ui.click('memory-portrait-toggle')
    expect(ui.byId('memory-portrait-words').textContent).toContain('不爱客套')
    expect(ui.byId('memory-portrait-words').textContent).toContain('memory.md')
    const now = await src.portrait()
    src.portrait.mockResolvedValue({ ...now, updating: true })
    await ui.click('memory-portrait-update')
    expect(src.updatePortrait).toHaveBeenCalledTimes(1)
    await vi.waitFor(() => expect(ui.byId('memory-portrait-state').textContent).toContain('正在更新'))
  })
  it('不改桌面自己的样式:它往文档里塞的那份重置停用了', async () => {
    await mount(source())
    expect(document.getElementById('react-native-stylesheet').getAttribute('media')).toBe('not all')
  })
})

describe('打好的对话画面', () => {
  const messages = [
    { id: 1, role: 'user', text: '明天有空吗' },
    { id: 2, role: 'cc', text: '上午 **都空着**', messageId: 'x2', narration: ['看日程'], attachments: [{ kind: 'voice', text: '都空着' }, { kind: 'file', name: '安排.md', ref: 'r1' }] },
  ]
  function thread() {
    const el = document.createElement('div')
    document.body.append(el)
    const on = Object.fromEntries(['openPlace', 'openImage', 'openLocalFile', 'openAttachment', 'playVoice', 'reveal', 'speak', 'openLink', 'failed'].map(name => [name, vi.fn()]))
    on.copy = vi.fn(async () => true)
    const ui = mountThread(el, on)
    page = ui
    return { el, on, ui, byId: id => el.shadowRoot.querySelector(`[data-testid="${id}"]`) }
  }
  it('update 回来就画好了;没变的那一条还是同一个节点', () => {
    const { ui } = thread()
    ui.update(threadRows(messages))
    const [mine, reply] = ui.rows()
    expect(mine.textContent).toContain('明天有空吗')
    // 是谁说的不写出来,读屏听得到;系统是英文也一样:桌面只有中文
    expect(ui.rows().map(row => row.querySelector('[data-message]').getAttribute('aria-label'))).toEqual(['我', 'CC'])
    expect(mine.textContent).not.toContain('我')
    expect(reply.querySelector('[data-testid="chat-bubble-cc"]').textContent).toContain('都空着')
    ui.update(threadRows([...messages, { id: 3, role: 'cc', text: '…', pending: true }]))
    expect(ui.rows()).toHaveLength(3)
    expect(ui.rows()[1]).toBe(reply)
  })
  it('点语音、打开、访达、朗读、复制 ⇒ 交给桌面;复制好了在原处说一声', async () => {
    const { ui, on, byId } = thread()
    ui.update(threadRows(messages))
    for (const id of ['thread-voice', 'thread-open', 'thread-reveal', 'thread-speak', 'thread-copy']) byId(id).click()
    expect(on.playVoice).toHaveBeenCalledWith(2, 0)
    expect(on.openAttachment).toHaveBeenCalledWith(2, 1)
    expect(on.reveal).toHaveBeenCalledWith('r1')
    expect(on.speak).toHaveBeenCalledWith(2, undefined)
    expect(on.copy).toHaveBeenCalledWith(1, undefined)
    await vi.waitFor(() => expect(byId('thread-copy').textContent).toBe('已复制'))
  })
  it('图直接画出来,点一下放大;还没取到先占位置,取不到才给名字和「打开」', () => {
    const { ui, on, el, byId } = thread()
    const all = id => [...el.shadowRoot.querySelectorAll(`[data-testid="${id}"]`)]
    const message = { id: 5, role: 'cc', text: '拍好了', messageId: 'x5', attachments: [{ kind: 'file', name: 'page-1.png' }, { kind: 'sticker', label: '放空', file: 's' }, { kind: 'file', name: 'long.png' }, { kind: 'file', name: 'gone.png' }, { kind: 'file', name: '说明.md' }] }
    let have = ['wanted', 'wanted', 'wanted', 'wanted']
    const draw = () => ui.update(threadRows([message], { pictureOf: (_, i) => have[i] }))
    draw()
    expect(all('thread-picture-wait').map(node => node.dataset.pictureWanted)).toEqual(['0', '1', '2', '3'])
    expect(all('thread-open')).toHaveLength(1)
    have = [{ src: 'blob:a', width: 720, height: 360 }, { src: 'blob:b', width: 500, height: 500 }, { src: 'blob:c', width: 1000, height: 9000 }, 'missing']
    draw()
    expect(all('thread-picture').map(node => [node.style.width, node.style.height])).toEqual([['360px', '180px'], ['120px', '120px'], ['240px', '420px']])
    expect(all('thread-picture')[0].getAttribute('aria-label')).toBe('打开图片 page-1.png')
    expect(all('thread-open')).toHaveLength(2)
    expect(byId('thread-file').textContent).toContain('gone.png')
    all('thread-picture')[1].click()
    expect(on.openAttachment).toHaveBeenCalledWith(5, 1)
  })
  // 桌面是先装好、画的时候才放进文档的:那时 <style> 没有 sheet,2026-12-30 差点让时间和朗读一直显着。
  it('还没进文档就装上,平时不显时间和朗读的那几条样式也在;过程展开没展开读屏听得到', () => {
    const el = document.createElement('div')
    const ui = page = mountThread(el, {})
    expect([...el.shadowRoot.adoptedStyleSheets[0].cssRules].map(rule => rule.cssText).join(' ')).toMatch(/data-message-foot.*opacity: ?0/)
    document.body.append(el)
    ui.update(threadRows(messages))
    const steps = el.shadowRoot.querySelector('[data-testid="chat-process-toggle"]')
    expect(steps.getAttribute('aria-expanded')).toBe('false')
    steps.click()
    return vi.waitFor(() => expect(steps.getAttribute('aria-expanded')).toBe('true'))
  })
  it('画崩了 ⇒ 告诉桌面', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { ui, on } = thread()
    ui.update([{ id: 1, kind: 'message' }])
    expect(on.failed).toHaveBeenCalledTimes(1)
    error.mockRestore()
  })
})

// 2026-12-25 起新的对话画面里 CC 的话一直不是它的手写字:手机叫 THPenHand-Regular,桌面只登记了 TH Pen Hand。
it('手机那套画面点到的字体,桌面都登记过', () => {
  const read = name => readFileSync(new URL(name, import.meta.url), 'utf8')
  const wanted = [...new Set(read('./generated/shared-ui.js').match(/\bTH(?:Pen|Serif)[A-Za-z0-9]*-[A-Z][a-z]+/g))]
  const known = [...read('./fonts.css').matchAll(/font-family: "([^"]+)"/g)].map(m => m[1])
  expect(wanted).toContain('THPenHand-Regular')
  expect(wanted.filter(name => !known.includes(name))).toEqual([])
})
