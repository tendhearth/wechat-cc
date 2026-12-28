import { beforeEach, afterEach, expect, it, vi } from 'vitest'
import {Window} from 'happy-dom'
let dom:Window

class El {
  node=dom.document.createElement('div')
  dataset: Record<string, string> = {}
  value = ''; textContent = ''; hidden = false; disabled = false
  scrollTop = 0; scrollHeight = 0; clientHeight=0
  get innerHTML(){return this.node.innerHTML}
  set innerHTML(value:string){this.node.innerHTML=value}
  get ownerDocument(){return this.node.ownerDocument}
  get firstElementChild(){return this.node.firstElementChild}
  replaceChildren(){this.node.replaceChildren()}
  insertBefore(node:any,before:any){return this.node.insertBefore(node,before)}
  contains(node:any){return this.node.contains(node)}
  classList = { toggle: vi.fn() }
  handlers: Record<string, Function> = {}
  setAttribute() {}
  toggleAttribute(name: string, value: boolean) { if (name === 'disabled') this.disabled = value }
  addEventListener(name: string, fn: Function) { this.handlers[name] = fn }
  focus() {}
  querySelector(selector: string) { return els[selector.slice(1)] }
}
let els: Record<string, El>
let recorder: { mimeType: string; addEventListener: Function; start: Function; stop: Function }
let stopTrack: ReturnType<typeof vi.fn>
let invoke: ReturnType<typeof vi.fn<(cmd: string, args: Record<string, unknown>) => Promise<string>>>
type EntryResult = import('../../../../src/features/workbench/service').EntryResult
const accepted = {receipt:{requestId:'request',taskId:'aabbccdd',matterId:'aabbccdd',runId:'run',acceptedAt:1},task:{id:'aabbccdd',title:'整理说明'}} as EntryResult
let onDelegate: ReturnType<typeof vi.fn<(draft: {text:string;visibleMessages?:{role:'user'|'cc';text:string}[]}) => Promise<EntryResult|null>>>
const settle = async () => { for (let i = 0; i < 15; i++) await Promise.resolve() }

beforeEach(async () => {
  vi.resetModules()
  vi.useFakeTimers()
  dom=new Window()
  els = Object.fromEntries(['root', 'scroll', 'latest', 'offline-note', 'followup', 'input', 'send', 'delegate', 'voice-toggle', 'mic', 'cancel-recording', 'recording', 'recording-label', 'recording-time', 'recording-hint'].map(id => [`converse-${id}`, new El()]))
  vi.stubGlobal('window', {})
  vi.stubGlobal('localStorage', { getItem: () => null, setItem() {} })
  vi.stubGlobal('document', { documentElement: dom.document.documentElement, getElementById: (id: string) => els[id], querySelectorAll: (selector:string) => els['converse-scroll']!.node.querySelectorAll(selector), querySelector: (selector:string) => els['converse-scroll']!.node.querySelector(selector) })
  vi.stubGlobal('CSS', dom.CSS)
  vi.stubGlobal('HTMLElement', El)
  vi.stubGlobal('KeyboardEvent', dom.KeyboardEvent)
  vi.stubGlobal('requestAnimationFrame', (fn: Function) => fn())
  vi.stubGlobal('FileReader', class {
    result = 'data:audio/webm;base64,YQ=='
    onloadend: Function = () => {}
    readAsDataURL() { this.onloadend() }
  })
  const handlers: Record<string, Function> = {}
  recorder = {
    mimeType: 'audio/webm',
    addEventListener: (name: string, fn: Function) => { handlers[name] = fn },
    start() {},
    stop() { handlers.dataavailable!({ data: new Blob(['audio']) }); handlers.stop!() },
  }
  stopTrack = vi.fn()
  invoke = vi.fn(async (cmd: string) => cmd === 'agent_transcribe' ? '识别的文字' : '回复')
  onDelegate = vi.fn(async () => accepted)
  const { initConversePage } = await import('./converse.js')
  initConversePage({ invoke, onDelegate, media: { getUserMedia: async () => ({ getTracks: () => [{ stop: stopTrack }] }) as any, makeRecorder: () => recorder as any } })
})
afterEach(async() => { vi.useRealTimers(); vi.unstubAllGlobals(); await dom.happyDOM.abort() })

it.each(['composition', 'legacy key code'])('holds the CC draft on IME Enter during %s and sends on the next Enter', async mode => {
  const input = els['converse-input']!
  input.value = '这句还在输入'
  if (mode === 'composition') input.handlers.compositionstart?.()
  const imeEnter = new dom.KeyboardEvent('keydown', { key: 'Enter', cancelable: true })
  if (mode === 'legacy key code') Object.defineProperty(imeEnter, 'keyCode', { value: 229 })
  input.handlers.keydown!(imeEnter)
  await settle()
  expect(imeEnter.defaultPrevented).toBe(false)
  expect(invoke).not.toHaveBeenCalled()
  expect(input.value).toBe('这句还在输入')

  input.handlers.compositionend?.()
  const enter = new dom.KeyboardEvent('keydown', { key: 'Enter', cancelable: true })
  input.handlers.keydown!(enter)
  await settle()
  expect(enter.defaultPrevented).toBe(true)
  expect(invoke).toHaveBeenCalledExactlyOnceWith('agent_converse', { text: '这句还在输入' })
})

it('offers only visible public messages and clears its unchanged source draft after acceptance', async () => {
  els['converse-input']!.value = '私人聊天内容'
  els['converse-send']!.handlers.click!()
  await settle()
  let finish!: (result: EntryResult|null) => void
  onDelegate.mockImplementation(() => new Promise(resolve => { finish = resolve }))
  els['converse-input']!.value = '  整理本项目的说明  '
  els['converse-delegate']!.handlers.click?.()
  await settle()
  expect(onDelegate).toHaveBeenCalledExactlyOnceWith({text:'  整理本项目的说明  ',visibleMessages:[{role:'user',text:'私人聊天内容'},{role:'cc',text:'回复'}]})
  expect(els['converse-input']!.value).toBe('  整理本项目的说明  ')
  expect(els['converse-delegate']!.disabled).toBe(true)
  els['converse-delegate']!.handlers.click?.()
  els['converse-send']!.handlers.click!()
  finish(accepted)
  await settle()
  expect(onDelegate).toHaveBeenCalledOnce()
  expect(invoke.mock.calls.filter(([cmd]) => cmd === 'agent_converse')).toHaveLength(1)
  expect(els['converse-input']!.value).toBe('')
  expect(els['converse-scroll']!.innerHTML).toContain('私人聊天内容')
})

it('renders both sides as Markdown while preserving original user source and discussion payload', async () => {
  const userText = '**原样要求**\n\n    保留缩进'
  const replyText = '## 完成\n\n**已整理**\n\n- 一项\n- 另一项\n\n```js\nconst value = 1\n```\n\n| 项目 | 状态 |\n| --- | --- |\n| 文档 | 好了 |'
  invoke.mockResolvedValue(replyText)
  els['converse-input']!.value = userText
  els['converse-send']!.handlers.click!()
  await settle()
  const html = els['converse-scroll']!.innerHTML
  const document=new Window().document;document.body.innerHTML=html
  const user=document.querySelector('.converse-msg-user')!
  expect(user.querySelector('.cc-readable-markdown strong')?.textContent).toBe('原样要求')
  const source=user.querySelector('details')!;source.open=true
  expect(source.querySelector('pre code')?.textContent).toBe(userText)
  expect(invoke).toHaveBeenCalledWith('agent_converse',{text:userText})
  expect(html).toContain('cc-readable-markdown wb-markdown')
  expect(html).toContain('<h2>完成</h2>')
  expect(html).toContain('<strong>已整理</strong>')
  expect(html).toContain('<ul>')
  expect(html).toContain('<pre><code class="language-js">const value = 1')
  expect(html).toContain('<table>')
  els['converse-input']!.value = '按这段讨论继续'
  els['converse-delegate']!.handlers.click!()
  await settle()
  expect(onDelegate).toHaveBeenCalledWith({text:'按这段讨论继续',visibleMessages:[{role:'user',text:userText},{role:'cc',text:replyText}]})
})

it('keeps unsafe assistant content inert and leaves error and system lines as plain text', async () => {
  invoke.mockResolvedValue('<script>alert(1)</script>\n\n[坏链接](javascript:alert(1))\n\n![外部图片](https://example.test/image.png)\n\n[本地文档](/Users/private/doc.md)')
  els['converse-input']!.value = '检查这段回复'
  els['converse-send']!.handlers.click!()
  await settle()
  const html = els['converse-scroll']!.innerHTML
  expect(html).toContain('&lt;script&gt;')
  expect(html).not.toContain('<script>')
  expect(html).not.toContain('href="javascript:')
  expect(html).toContain('href="https://example.test/image.png"')
  expect(html).not.toContain('src="https://example.test/image.png"')
  expect(html).toContain('rel="noopener noreferrer"')
  expect(html).toContain('<code>/Users/private/doc.md</code>')
  expect(html).not.toContain('href="/Users/private/doc.md"')
  invoke.mockRejectedValue(Error('**原样错误** <script>'))
  els['converse-input']!.value = '再次检查'
  els['converse-send']!.handlers.click!()
  await settle()
  const error=els['converse-scroll']!.node.querySelector('.converse-error-line')!
  expect(error.textContent).toBe('**原样错误** <script>')
  expect(error.querySelector('strong,script')).toBeNull()
})

it.each(['cancel', 'failure'])('keeps the chat draft when delegation ends with %s', async result => {
  onDelegate.mockImplementation(async () => { if (result === 'failure') throw new Error('offline'); return null })
  els['converse-input']!.value = '不能丢的要求'
  els['converse-delegate']!.handlers.click?.()
  await settle()
  expect(onDelegate).toHaveBeenCalledOnce()
  expect(els['converse-input']!.value).toBe('不能丢的要求')
  expect(els['converse-input']!.disabled).toBe(false)
  expect(els['converse-delegate']!.disabled).toBe(false)
  if (result === 'failure') expect(els['converse-scroll']!.innerHTML).toContain('暂时无法交给 CC 做')
  expect(invoke).not.toHaveBeenCalled()
})

it('does not hand off an empty draft or a draft during recording or sending', async () => {
  els['converse-delegate']!.handlers.click?.()
  expect(els['converse-delegate']!.disabled).toBe(true)
  els['converse-input']!.value = '先保留'
  els['converse-input']!.handlers.input?.()
  expect(els['converse-delegate']!.disabled).toBe(false)
  els['converse-mic']!.handlers.click!()
  expect(els['converse-delegate']!.disabled).toBe(true)
  els['converse-delegate']!.handlers.click?.()
  await settle()
  els['converse-delegate']!.handlers.click?.()
  els['converse-cancel-recording']!.handlers.click!()
  await settle()
  let finish!: (text: string) => void
  invoke.mockImplementation(() => new Promise(resolve => { finish = resolve }))
  els['converse-send']!.handlers.click!()
  expect(els['converse-delegate']!.disabled).toBe(true)
  els['converse-delegate']!.handlers.click?.()
  finish('回复')
  await settle()
  expect(onDelegate).not.toHaveBeenCalled()
})

it('uses frozen CC and labelled SVG controls in a single composer', () => {
  expect(els['converse-scroll']!.innerHTML).toContain('canonical/lit/front.png')
  expect(els['converse-root']!.innerHTML).toContain('朗读回复')
  expect(els['converse-root']!.innerHTML).toContain('<svg')
  expect(els['converse-root']!.innerHTML).not.toContain('🎤')
})

it('recording transcribes to an editable draft, preserving existing text without sending', async () => {
  els['converse-input']!.value = '原有草稿'
  els['converse-mic']!.handlers.click!()
  await settle()
  vi.advanceTimersByTime(12000)
  expect(els['converse-recording-time']!.textContent).toBe('00:12')
  expect(els['converse-input']!.hidden).toBe(true)
  els['converse-mic']!.handlers.click!()
  await settle()
  expect(stopTrack).toHaveBeenCalledOnce()
  expect(els['converse-input']!.value).toBe('原有草稿\n识别的文字')
  expect(els['converse-input']!.hidden).toBe(false)
  expect(invoke).toHaveBeenCalledWith('agent_transcribe', expect.anything())
  expect(invoke).not.toHaveBeenCalledWith('agent_converse', expect.anything())
  expect(vi.getTimerCount()).toBe(0)
})

it('enables delegation after voice transcription fills an initially empty draft', async () => {
  els['converse-mic']!.handlers.click!()
  await settle()
  els['converse-mic']!.handlers.click!()
  await settle()
  expect(els['converse-input']!.value).toBe('识别的文字')
  expect(els['converse-delegate']!.disabled).toBe(false)
})

it('cancelling discards audio, stops tracks and keeps the draft', async () => {
  els['converse-input']!.value = '保留我'
  els['converse-mic']!.handlers.click!()
  await settle()
  els['converse-cancel-recording']!.handlers.click!()
  await settle()
  expect(invoke).not.toHaveBeenCalled()
  expect(stopTrack).toHaveBeenCalledOnce()
  expect(els['converse-input']!.value).toBe('保留我')
  expect(els['converse-recording']!.hidden).toBe(true)
  expect(vi.getTimerCount()).toBe(0)
})

it('loads the shared owner-chat stream on first open so WeChat / phone turns show on the desktop', async () => {
  vi.resetModules()
  els['converse-root'] = new El()
  const invokeWorkbenchApi = vi.fn(async () => ({ events: [
    { kind: 'user', text: '在吗', createdAt: 1 }, { kind: 'text', text: '在呢', createdAt: 2 }, { kind: 'system', text: '忽略', createdAt: 3 },
    { kind: 'text', text: '任务完成', createdAt: 4, source: 'workbench' },
  ] }))
  const { initConversePage, subscribeConverse } = await import('./converse.js')
  initConversePage({ invoke, invokeWorkbenchApi })
  await settle()
  expect(invokeWorkbenchApi).toHaveBeenCalledWith('GET', '/v1/matter/owner-chat')
  const html = els['converse-scroll']!.innerHTML
  expect(html).toContain('在吗'); expect(html).toContain('在呢'); expect(html).not.toContain('忽略')
  expect(html.indexOf('在吗')).toBeLessThan(html.indexOf('在呢'))
  expect(html).toContain('任务完成')
  const received = vi.fn(); const unsubscribe = subscribeConverse(received)
  expect(received.mock.calls[0]![0]).toEqual(expect.arrayContaining([expect.objectContaining({ text: '任务完成', source: 'workbench' })]))
  unsubscribe()
})

it('麦克风被系统拒绝时说清楚去哪儿开,而不是「点了没反应」', async () => {
  vi.resetModules()
  els['converse-root'] = new El()
  const { initConversePage } = await import('./converse.js')
  const denied = Object.assign(new Error('denied'), { name: 'NotAllowedError' })
  initConversePage({ invoke, media: { getUserMedia: async () => { throw denied }, makeRecorder: () => recorder as any } })
  els['converse-mic']!.handlers.click!()
  await settle()
  const html = els['converse-scroll']!.innerHTML
  expect(html).toContain('麦克风权限没开')
  expect(html).toContain('隐私与安全性 › 麦克风')
  expect(els['converse-recording']!.hidden).toBe(true)
  expect(els['converse-input']!.hidden).toBe(false)
  expect(vi.getTimerCount()).toBe(0)
})

it('系统迟迟不回应麦克风请求 ⇒ 超时后给出指引,不无限转圈;迟到的流会被关掉', async () => {
  vi.resetModules()
  els['converse-root'] = new El()
  const { initConversePage } = await import('./converse.js')
  let grant!: (s: unknown) => void
  const lateStop = vi.fn()
  initConversePage({ invoke, media: { getUserMedia: () => new Promise(r => { grant = r }) as any, makeRecorder: () => recorder as any } })
  els['converse-mic']!.handlers.click!()
  await settle()
  expect(els['converse-recording-label']!.textContent).toBe('等待麦克风权限…')
  vi.advanceTimersByTime(30_000)
  await settle()
  expect(els['converse-scroll']!.innerHTML).toContain('一直没拿到麦克风')
  expect(els['converse-recording']!.hidden).toBe(true)
  grant({ getTracks: () => [{ stop: lateStop }] })
  await settle()
  expect(lateStop).toHaveBeenCalledOnce()
})

it('micFailureText 按错误名给出能照做的话', async () => {
  const { micFailureText } = await import('./converse.js')
  expect(micFailureText({ name: 'NotFoundError' })).toContain('没找到可用的麦克风')
  expect(micFailureText({ name: 'NotReadableError' })).toContain('占着')
  expect(micFailureText({ name: 'MicUnsupported' })).toContain('更新到最新版')
  expect(micFailureText(new Error('x'))).toContain('隐私与安全性 › 麦克风')
})

it('keeps the empty state when the registry is unavailable', async () => {
  vi.resetModules()
  els['converse-root'] = new El()
  const { initConversePage } = await import('./converse.js')
  initConversePage({ invoke, invokeWorkbenchApi: vi.fn(async () => { throw new Error('offline') }) })
  await settle()
  expect(els['converse-scroll']!.innerHTML).toContain('canonical/lit/front.png')
})

it('keeps a newer source draft when an older preview receives its acceptance', async () => {
  let finish!: (result: EntryResult|null) => void
  onDelegate.mockImplementation(() => new Promise(resolve => {finish = resolve}))
  els['converse-input']!.value = '第一份要求'
  els['converse-delegate']!.handlers.click!(); await settle()
  els['converse-input']!.value = '再补一份要求'
  finish(accepted); await settle()
  expect(els['converse-input']!.value).toBe('再补一份要求')
})

it('excludes errors and system notices from the visible discussion candidates', async () => {
  invoke.mockRejectedValueOnce(new Error('private diagnostic'))
  els['converse-input']!.value = '已发送的公开要求'
  els['converse-send']!.handlers.click!(); await settle()
  onDelegate.mockRejectedValueOnce(new Error('offline'))
  els['converse-input']!.value = '这次交办'
  els['converse-delegate']!.handlers.click!(); await settle()
  els['converse-delegate']!.handlers.click!(); await settle()
  expect(onDelegate.mock.calls[1]?.[0]).toEqual({text:'这次交办',visibleMessages:[{role:'user',text:'已发送的公开要求'}]})
  expect(els['converse-scroll']!.innerHTML).toContain('暂时无法交给 CC 做')
})

// 回复交付(2026-10-04):agent_converse 回整个回复对象 —— 过程(灰、默认收起)在上,附件在下。
const replyObject = {
  reply: '查好了,明天上午有空。',
  narration: ['我先看看日程。', '再对一下提醒。'],
  attachments: [
    { kind: 'voice', text: '明天上午有空' },
    { kind: 'sticker', label: '开心', file: 'happy.png', image: 'data:image/png;base64,AA==' },
    { kind: 'sticker', label: '加油', image: 'https://evil.example/x.png' },
    { kind: 'file', name: 'plan.pdf', ref: 'rf1' },
    { kind: 'video', url: 'x' },
  ],
}

it('renders the reply object: collapsed 过程 above, voice / sticker / file below; unknown kinds and non-data images dropped', async () => {
  invoke.mockResolvedValue(replyObject as never)
  els['converse-input']!.value = '明天有空吗'
  els['converse-send']!.handlers.click!()
  await settle()
  const root = els['converse-scroll']!.node
  const cc = root.querySelector('.converse-msg-cc')!
  const process = cc.querySelector('details.converse-process') as unknown as { open: boolean; compareDocumentPosition(o: unknown): number }
  expect(process.open).toBe(false)
  expect(cc.querySelector('.converse-process summary')!.textContent).toContain('过程 · 2 段')
  expect(cc.querySelector('.converse-process summary')!.getAttribute('title')).toContain('没有发到微信')
  expect([...cc.querySelectorAll('.converse-process-lines li')].map(li => li.textContent)).toEqual(['我先看看日程。', '再对一下提醒。'])
  // 过程在回复之前,附件在回复之后
  const bubble = cc.querySelector('.converse-bubble')!, atts = cc.querySelector('.converse-attachments')!
  expect(process.compareDocumentPosition(bubble) & 4).toBeTruthy()
  expect(bubble.compareDocumentPosition(atts) & 4).toBeTruthy()
  expect(cc.querySelector('.converse-att-voice .converse-att-text')!.textContent).toBe('明天上午有空')
  expect(cc.querySelector('img.converse-att-sticker')!.getAttribute('src')).toBe('data:image/png;base64,AA==')
  expect(cc.querySelector('.converse-att-sticker-label')!.textContent).toContain('表情 · 加油')
  expect(root.innerHTML).not.toContain('evil.example')
  expect(cc.querySelector('.converse-att-file .converse-att-name')!.textContent).toBe('plan.pdf')
  expect(cc.querySelectorAll('.converse-att, img.converse-att-sticker')).toHaveLength(4)

  // 点语音 ⇒ agent_speak 念那一句;点「在访达中显示」⇒ 只把一次性 ref 交给 Rust
  vi.stubGlobal('Element', dom.Element)
  vi.stubGlobal('HTMLElement', dom.HTMLElement)
  invoke.mockResolvedValue({ audio_b64: '', mime: 'audio/wav' } as never)
  els['converse-scroll']!.handlers.click!({ target: cc.querySelector('.converse-att-play') })
  els['converse-scroll']!.handlers.click!({ target: cc.querySelector('.converse-att-reveal') })
  await settle()
  expect(invoke).toHaveBeenCalledWith('agent_speak', { text: '明天上午有空' })
  expect(invoke).toHaveBeenCalledWith('reveal_reply_file', { token: 'rf1' })
})

it('an attachments-only reply is a CC line (no blank bubble, no "no text" note); narration-only keeps the honest note', async () => {
  invoke.mockResolvedValueOnce({ reply: '', attachments: [{ kind: 'sticker', label: '晚安', image: 'data:image/png;base64,AA==' }], narration: [] } as never)
  els['converse-input']!.value = '晚安'
  els['converse-send']!.handlers.click!()
  await settle()
  let html = els['converse-scroll']!.innerHTML
  expect(html).toContain('converse-att-sticker')
  expect(html).not.toContain('没有用文字回复')
  expect(els['converse-scroll']!.node.querySelector('.converse-msg-cc .converse-bubble')).toBeNull()

  invoke.mockResolvedValueOnce({ reply: '', attachments: [], narration: ['想了想,不用回。'] } as never)
  els['converse-input']!.value = '嗯'
  els['converse-send']!.handlers.click!()
  await settle()
  html = els['converse-scroll']!.innerHTML
  expect(html).toContain('过程 · 1 段')
  expect(html).toContain('没有用文字回复')
})

it('an old string reply normalizes to the same reply object with no extras', async () => {
  const { normalizeConverseReply } = await import('./converse.js')
  expect(normalizeConverseReply('hi')).toEqual({ reply: 'hi', attachments: [], narration: [] })
  expect(normalizeConverseReply(null)).toEqual({ reply: '', attachments: [], narration: [] })
})

it('地方资料比回复晚到时补标签，名称更新或移除时跟着变化', async () => {
  vi.resetModules()
  els['converse-root'] = new El()
  const invokeWorkbenchApi = vi.fn(async () => ({ events: [
    { kind: 'user', text: '主人原话', createdAt: 1, messageId: 'user' },
    { kind: 'text', text: 'CC 的回复', createdAt: 2, messageId: 'reply' },
  ] }))
  const { initConversePage, updateConversationPlaces } = await import('./converse.js')
  initConversePage({ invoke, invokeWorkbenchApi })
  await settle()
  const scroll = els['converse-scroll']!.node
  const labels = () => [...scroll.querySelectorAll('.desk-inline-place')].map(el => el.textContent)
  expect(labels()).toEqual([])
  const place = { key: 'p:rici', name: 'rici', messageIds: ['user', 'reply'], matterIds: [], sessionIds: [] }
  updateConversationPlaces([place])
  expect(labels()).toEqual(['rici'])
  updateConversationPlaces([{ ...place, name: 'rici 菜谱' }])
  expect(labels()).toEqual(['rici 菜谱'])
  updateConversationPlaces([])
  expect(labels()).toEqual([])
})

it('宽窗 CC 停止时不发送草稿，恢复后沿原入口发送', async () => {
  const { reflectConversationAvailability } = await import('./converse.js')
  dom.document.documentElement.setAttribute('data-desk-cc-stopped', '')
  reflectConversationAvailability()
  const input = els['converse-input']!, send = els['converse-send']!
  input.value = '等 CC 回来再发'
  expect(send.disabled).toBe(true)
  send.handlers.click!()
  await settle()
  expect(input.value).toBe('等 CC 回来再发')
  expect(invoke).not.toHaveBeenCalledWith('agent_converse', expect.anything())

  dom.document.documentElement.removeAttribute('data-desk-cc-stopped')
  reflectConversationAvailability()
  expect(send.disabled).toBe(false)
  send.handlers.click!()
  await settle()
  expect(invoke).toHaveBeenCalledWith('agent_converse', { text: '等 CC 回来再发' })
})

it('uses exact message identity on a legacy daemon and reveals only a loaded hit', async () => {
  const { initConversePage, locateConversationMessage } = await import('./converse.js')
  delete els['converse-root']!.dataset.ready
  initConversePage({
    invoke,
    invokeWorkbenchApi: async (_method, path) => {
      if (path === '/v1/protocol/capabilities') return { routes: 'v1', topics: 'v1' }
      if (path.startsWith('/v1/matter/owner-chat/window')) throw new Error('not_found')
      if (path === '/v1/matter/owner-chat') return { events: [
        { messageId: 'recent-user', kind: 'user', text: '好的', createdAt: 10 },
        { messageId: 'recent-cc', kind: 'text', text: '好的', createdAt: 20 },
      ] }
      return {}
    },
  })
  const reveal = vi.fn(() => true)
  await expect(locateConversationMessage('older-user', reveal)).resolves.toBe(false)
  expect(reveal).not.toHaveBeenCalled()
  const scroll = els['converse-scroll']!.node
  const owner = scroll.querySelector('.converse-msg-user')!.closest('[data-converse-message]')!
  const cc = scroll.querySelector('.converse-msg-cc')!.closest('[data-converse-message]')!
  const scrollOwner = vi.spyOn(owner, 'scrollIntoView')
  const scrollCC = vi.spyOn(cc, 'scrollIntoView')
  await expect(locateConversationMessage('recent-cc', reveal)).resolves.toBe(true)
  expect(reveal).toHaveBeenCalledOnce()
  expect(scrollOwner).not.toHaveBeenCalled()
  expect(scrollCC).toHaveBeenCalledExactlyOnceWith({ block: 'center' })
})

it('手上主入口不可用(not_own / unsupported)时禁用发送且不画叫 CC 起来按钮', async () => {
  const { reflectConversationAvailability } = await import('./converse.js')
  dom.document.documentElement.removeAttribute('data-desk-cc-stopped')
  dom.document.documentElement.setAttribute('data-desk-home-unavailable', 'not_own')
  reflectConversationAvailability()
  const input = els['converse-input']! as unknown as { placeholder?: string }
  const send = els['converse-send']!
  expect(send.disabled).toBe(true)
  expect(input.placeholder).toContain('这是我用的电脑')
  expect(els['converse-scroll']!.innerHTML).not.toContain('data-wake-cc')
  send.handlers.click!()
  await settle()
  expect(invoke).not.toHaveBeenCalledWith('agent_converse', expect.anything())

  dom.document.documentElement.setAttribute('data-desk-home-unavailable', 'unsupported')
  reflectConversationAvailability()
  expect(input.placeholder).toContain('版本还比较旧')
  dom.document.documentElement.removeAttribute('data-desk-home-unavailable')
  reflectConversationAvailability()
  expect(send.disabled).toBe(false)
})

// ── CC 还在答的时候接着说 ──────────────────────────────────────────────
const said = () => invoke.mock.calls.filter(([cmd]) => cmd === 'agent_converse').map(([, args]) => args.text)
const say = (text: string) => { els['converse-input']!.value = text; els['converse-send']!.handlers.click!() }
/** 每次 agent_converse 都挂着,由用例逐个收尾。 */
const holdReplies = () => {
  const turns: { ok: (text: string) => void; fail: (message: string) => void }[] = []
  invoke.mockImplementation(() => new Promise((resolve, reject) => { turns.push({ ok: resolve, fail: message => reject(Error(message)) }) }))
  return turns
}

it('CC 还在答时输入框照样能写;接着说的几句答完合成一句发出去', async () => {
  const turns = holdReplies()
  say('帮我看看周末去哪')
  await settle()
  expect(els['converse-input']!.disabled).toBe(false)
  expect(els['converse-send']!.disabled).toBe(false)
  expect(els['converse-input']!.value).toBe('')
  say('两个人')
  say('别太远')
  await settle()
  expect(said()).toEqual(['帮我看看周末去哪'])
  expect(els['converse-followup']!.hidden).toBe(false)
  expect(els['converse-followup']!.innerHTML).toContain('CC 答完就发')
  turns[0]!.ok('可以去海边')
  await settle()
  expect(said()).toEqual(['帮我看看周末去哪', '两个人\n\n别太远'])
  expect(els['converse-followup']!.hidden).toBe(true)
  turns[1]!.ok('那就近郊')
  await settle()
  expect(said()).toHaveLength(2)
  expect(els['converse-scroll']!.innerHTML).toContain('那就近郊')
})

it('接着说的话没发之前能拿回来改,正在写的接在后面', async () => {
  const turns = holdReplies()
  say('第一句')
  await settle()
  say('写错了')
  els['converse-input']!.value = '还在写'
  els['converse-followup']!.handlers.click!({ target: { closest: () => ({}) } })
  expect(els['converse-input']!.value).toBe('写错了\n\n还在写')
  expect(els['converse-followup']!.hidden).toBe(true)
  turns[0]!.ok('好')
  await settle()
  expect(said()).toEqual(['第一句'])
  expect(els['converse-input']!.value).toBe('写错了\n\n还在写')
})

it('这一句没发成:它和后面接着说的都回到输入框,不自动发', async () => {
  const turns = holdReplies()
  say('第一句')
  await settle()
  say('补一句')
  els['converse-input']!.value = '还在写'
  turns[0]!.fail('network down')
  await settle()
  expect(said()).toEqual(['第一句'])
  expect(els['converse-input']!.value).toBe('第一句\n\n补一句\n\n还在写')
  expect(els['converse-followup']!.hidden).toBe(true)
})

it('正在组字时没发成:等这个词打完再放回去', async () => {
  const turns = holdReplies()
  say('第一句')
  await settle()
  const input = els['converse-input']!
  input.handlers.compositionstart!()
  input.value = 'ni'
  const done = input.handlers.compositionend!
  turns[0]!.fail('network down')
  await settle()
  expect(input.value).toBe('ni')
  input.value = '你'
  done(); input.handlers.compositionend!()
  expect(input.value).toBe('第一句\n\n你')
})

it('CC 停了:收着的话回到输入框,不丢也不硬发', async () => {
  const turns = holdReplies()
  say('第一句')
  await settle()
  say('补一句')
  vi.spyOn(document.documentElement, 'hasAttribute').mockImplementation(name => name === 'data-desk-cc-stopped')
  turns[0]!.ok('好')
  await settle()
  expect(said()).toEqual(['第一句'])
  expect(els['converse-input']!.value).toBe('补一句')
})

it('CC 正在答微信:桌面这句收着,那一轮答完就发', async () => {
  vi.resetModules()
  els['converse-root'] = new El()
  let turn = 'wechat-turn', stream!: (data: unknown) => void
  vi.doMock('./conversation-contracts.js', () => ({ mountOwnerConversation: (_root: unknown, _call: unknown, render: { stream: (data: unknown) => void }) => {
    stream = render.stream
    return { ready: Promise.resolve(true), read: async () => {}, refresh: async () => {}, destroy() {}, turn: () => turn, stop: async () => {} }
  } }))
  try {
    const { initConversePage } = await import('./converse.js')
    initConversePage({ invoke, invokeWorkbenchApi: async () => ({}) })
    await settle()
    stream({ events: [], running: { turnId: turn } })
    invoke.mockRejectedValueOnce(Error('session_busy'))
    say('顺便问一句')
    await settle()
    expect(els['converse-followup']!.innerHTML).toContain('顺便问一句')
    expect(els['converse-scroll']!.innerHTML).not.toContain('CC 正在忙')
    expect(said()).toHaveLength(1)
    stream({ events: [], running: { turnId: turn } })
    await settle()
    expect(said()).toHaveLength(1)
    turn = ''
    stream({ events: [], running: null })
    await settle()
    expect(said()).toEqual(['顺便问一句', '顺便问一句'])
    expect(els['converse-followup']!.hidden).toBe(true)
  } finally { vi.doUnmock('./conversation-contracts.js') }
})

it('还没发出去就关了窗口:再打开时文字在输入框里,不自动发', async () => {
  const stored = new Map<string, string>()
  vi.stubGlobal('localStorage', { getItem: (k: string) => stored.get(k) ?? null, setItem: (k: string, v: string) => { stored.set(k, v) } })
  holdReplies()
  say('第一句')
  await settle()
  say('别忘了这句')
  vi.resetModules()
  els['converse-root'] = new El(); els['converse-input'] = new El()
  invoke.mockClear()
  const { initConversePage } = await import('./converse.js')
  initConversePage({ invoke })
  await settle()
  expect(els['converse-input']!.value).toBe('别忘了这句')
  expect(said()).toEqual([])
  expect([...stored.values()].join('')).not.toContain('别忘了这句')
})
