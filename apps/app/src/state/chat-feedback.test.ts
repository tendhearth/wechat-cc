// @vitest-environment happy-dom
import { act, createElement, type ReactNode } from 'react'
import { createRequire } from 'node:module'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { approvalLookupReply } from '@wechat-cc/protocol'
import { color, componentAppearance, typeScale } from '@wechat-cc/design-tokens'
import { makeDemoBackend } from '../backend/demo'
import { BackendError, type Backend, type ChatPageT } from '../backend/types'
import { clearDrafts, getDraft, putReceipt, setDraft } from './drafts'
import { withLang, withProviders } from './providers.test-support'
import { dropOutgoing, sendOutgoing } from './terminal-outbox'
import Chat from '../ui/ConversationScreen'
import DevE2E from '../app/dev-e2e'
const scrollHost = vi.hoisted(() => ({ offset: vi.fn() }))
const route = vi.hoisted(() => ({ params: {} as { op?: string }, push: vi.fn(), dismissTo: vi.fn(), keychainRead: vi.fn(), keychainWrite: vi.fn(), keychainDelete: vi.fn() }))
const createRoot = createRequire(import.meta.url)('react-dom/client').createRoot
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
vi.mock('expo-router', async () => ({ ...await (await import('../ui/native-motion.test-support')).routerBoundary(), useLocalSearchParams: () => route.params, useRouter: () => ({ canGoBack: () => true, back() {}, replace() {}, push: route.push, dismissTo: route.dismissTo }) }))
vi.mock('react-native', async () => {
  const { createElement, forwardRef, useImperativeHandle } = await import('react')
  const { nativeBoundary } = await import('../ui/native-motion.test-support')
  // 无障碍「激活」= 点一下(发送键是 View + onAccessibilityAction,没有 onPress)
  const View = ({ children, testID, accessibilityLabel, accessibilityRole, onAccessibilityAction, style }: any) => createElement('div', { 'data-testid': testID, 'aria-label': accessibilityLabel, role: accessibilityRole, 'data-style': JSON.stringify(style),
    onClick: onAccessibilityAction ? () => onAccessibilityAction({ nativeEvent: { actionName: 'activate' } }) : undefined }, children)
  const Text = nativeBoundary().Text
  const Pressable = ({ children, testID, accessibilityLabel, disabled, onPress, style }: any) => createElement('button', { 'data-testid': testID, 'aria-label': accessibilityLabel, disabled, onClick: onPress, 'data-style': JSON.stringify(typeof style === 'function' ? style({pressed:false}) : style) }, children)
  const TextInput = forwardRef<any, any>(({ value, onChangeText, testID }: any, ref) => createElement('textarea', { ref, value, 'data-testid': testID, onInput: (e: any) => onChangeText(e.currentTarget.value) }))
  const FlatList = forwardRef<any, any>(({ data, renderItem, ListEmptyComponent, ListFooterComponent, onScroll, testID }: any, ref) => {
    useImperativeHandle(ref, () => ({ scrollToOffset: scrollHost.offset, scrollToIndex() {} }))
    return createElement('article', { 'data-testid': testID, onScroll: (event: any) => onScroll?.({ nativeEvent: { contentOffset: { y: event.currentTarget.scrollTop } } }) }, data.length ? data.map((item: any) => createElement('section', { key: item.key }, renderItem({ item }))) : ListEmptyComponent, ListFooterComponent)
  })
  const Modal = ({ children, visible }: any) => visible ? createElement('section', { role: 'dialog' }, children) : null
  return { ...nativeBoundary(), View, Text, Pressable, TextInput, FlatList, Modal, ScrollView: View, KeyboardAvoidingView: View, ActivityIndicator: View }

})
// 设备边界:系统语言、录音 / 播放、文件系统(真页面、真 Provider、真 TopBar / Markdown / ReplyExtras 都照常渲染)。
vi.mock('expo-localization', () => ({ getLocales: () => [] }))
const updates = vi.hoisted(() => ({ pending: false, reload: vi.fn(async () => {}) }))
vi.mock('expo-notifications', () => ({ clearLastNotificationResponse() {} }))
vi.mock('expo-updates', () => ({ isEnabled: false, useUpdates: () => ({ isUpdatePending: updates.pending }), reloadAsync: updates.reload }))
vi.mock('expo-constants', () => ({ default: { expoConfig: { extra: { e2eBuild: true } } } }))
vi.mock('expo-secure-store', () => ({ AFTER_FIRST_UNLOCK: 'after-first-unlock', getItemAsync: route.keychainRead, setItemAsync: route.keychainWrite, deleteItemAsync: route.keychainDelete }))
vi.mock('expo-audio', () => ({ createAudioPlayer: () => ({}), setAudioModeAsync: async () => {} }))
vi.mock('expo-file-system', () => ({ File: class {}, Paths: {} }))
vi.mock('react-native-safe-area-context', async () => { const { createElement } = await import('react'); return { SafeAreaProvider: ({ children }: any) => children, SafeAreaView: ({ children }: any) => createElement('main', null, children) } })
// 真的 HoldToTalk / SendTalkButton;录音器、系统设置是设备边界(守卫的 BOUNDARY_FILES 里登记过)。
vi.mock('../ui/talk-recorder', () => ({ TALK_MIME: 'audio/mp4', useTalkRecorder: () => ({ permission: async () => 'granted', start: async () => {}, stop: async () => null }) }))
vi.mock('../push/native', () => ({ openSystemSettings() {} }))
let root: { render(node: ReactNode): void; unmount(): void }, container: HTMLDivElement
const empty = (): ChatPageT => ({ matterId: 'owner', title: 'CC', messages: [], pending: null, failed: null, hasMore: false, nextBefore: null })
const byId = (id: string) => container.querySelector<HTMLElement>(`[data-testid="${id}"]`)!
async function flush() { await act(async () => { await new Promise(r => setTimeout(r, 0)) }) }
async function click(id: string) { await act(() => byId(id).click()); await flush() }
async function mount(page: ChatPageT, say: Backend['chatSay'] = vi.fn(), fail = false, lang: 'en' | 'zh-Hans' = 'zh-Hans') {
  const read = vi.fn(async () => { if (fail) throw new BackendError('offline'); return page })
  const backend = { ...makeDemoBackend({ lang }), chat: read, chatSay: say }
  await act(() => root.render(withProviders(createElement(Chat), { backend, lang }))); await flush()
  return { read, say, backend }
}
beforeEach(() => { scrollHost.offset.mockClear(); route.params = {}; route.push.mockClear(); route.dismissTo.mockClear(); route.keychainRead.mockClear(); route.keychainWrite.mockClear(); route.keychainDelete.mockClear(); clearDrafts(); container = document.createElement('div'); document.body.appendChild(container); root = createRoot(container) })
afterEach(async () => { await act(() => root.unmount()); container.remove() })

describe('native chat feedback', () => {
  it('新界面下好了:首页一行,点了才换;话写到一半时不出来', async () => {
    updates.pending = true
    try {
      await mount(empty())
      const input = byId('chat-input') as HTMLTextAreaElement, type = (v: string) => act(() => { input.value = v; input.dispatchEvent(new Event('input', { bubbles: true })) })
      expect(byId('update-ready').textContent).toContain('界面有新版')
      await type('写到一半'); expect(byId('update-ready')).toBeNull()
      await type('')
      await act(() => sendOutgoing({ cliSay: async () => { throw new BackendError('offline') } } as never, 's', { text: '', images: [], live: false, prevId: null }))
      expect(byId('update-ready')).toBeNull()
      await act(() => dropOutgoing('s')); expect(byId('update-ready')).not.toBeNull(); expect(updates.reload).not.toHaveBeenCalled()
      await click('update-ready'); expect(updates.reload).toHaveBeenCalledOnce()
    } finally { updates.pending = false }
  })
  it('chat-waiting 验收页:接着说的先等着,拿回来就回到输入框,不碰配对', async () => {
    route.params = { op: 'chat-waiting' }
    vi.stubGlobal('__DEV__', false)
    try {
      await act(() => root.render(withLang('en', createElement(DevE2E)))); await flush()
      expect(byId('chat-thinking')).not.toBeNull()
      const input = byId('chat-input') as HTMLTextAreaElement
      await act(() => { input.value = 'Two people'; input.dispatchEvent(new Event('input', { bubbles: true })) })
      await click('chat-send')
      expect(byId('chat-take-back')).not.toBeNull()
      await click('chat-take-back')
      expect(byId('chat-take-back')).toBeNull()
      expect((byId('chat-input') as HTMLTextAreaElement).value).toBe('Two people')
      expect(route.keychainRead).not.toHaveBeenCalled()
    } finally { vi.unstubAllGlobals() }
  })
  it('opens the reply-speaker E2E conversation without reading or changing pairing in a Release UI-test build', async () => {
    route.params = { op: 'reply-speaker' }
    vi.stubGlobal('__DEV__', false)
    try {
      await act(() => root.render(withLang('en', createElement(DevE2E)))); await flush()
      for (const id of ['owner', 'cc', 'codex', 'notice']) expect(byId(`chat-message-reply-demo-${id}`)).not.toBeNull()
      expect(byId('reply-speaker-codex')).not.toBeNull()
      expect(byId('reply-speaker-claude')).toBeNull()
      expect(byId('reply-speaker-cursor')).toBeNull()
      expect(route.keychainRead).not.toHaveBeenCalled()
      expect(route.keychainWrite).not.toHaveBeenCalled()
      expect(route.keychainDelete).not.toHaveBeenCalled()
    } finally { vi.unstubAllGlobals() }
  })
  it.each([
    ['account-empty', '/settings'],
    ['account-join-waiting', '/settings'],
    ['account-join-single', '/welcome'],
  ])('acknowledges %s before returning from its test deep link to %s', async (op, destination) => {
    route.params = { op }
    vi.stubGlobal('__DEV__', false)
    try {
      await act(() => root.render(withLang('en', createElement(DevE2E)))); await flush()
      expect(route.dismissTo).not.toHaveBeenCalled()
      expect(byId('dev-e2e-account-ready')).not.toBeNull()
      await click('dev-e2e-account-ready')
      expect(route.dismissTo).toHaveBeenCalledExactlyOnceWith(destination)
      expect(route.keychainRead).not.toHaveBeenCalled()
      expect(route.keychainWrite).not.toHaveBeenCalled()
      expect(route.keychainDelete).not.toHaveBeenCalled()
    } finally { vi.unstubAllGlobals() }
  })
  it('shows a stable Codex avatar only on the delegated reply in the offline speaker fixture', async () => {
    const demo = makeDemoBackend({ lang: 'en', chatFixture: 'reply-speaker' })
    try {
      await mount(await demo.chat({}), vi.fn(), false, 'en')
      expect(byId('chat-message-reply-demo-owner')?.textContent).toContain('Who is replying?')
      expect(byId('chat-message-reply-demo-cc')?.textContent).toContain('I’ll ask Codex to check.')
      expect(byId('chat-message-reply-demo-codex')?.textContent).toContain('I checked the changes.')
      expect(byId('chat-message-reply-demo-notice')?.textContent).toContain('Offline demo only.')
      expect([...container.querySelectorAll('[data-testid^="reply-speaker-"]')].map(n => n.getAttribute('data-testid'))).toEqual(['reply-speaker-codex'])
      expect(byId('reply-speaker-codex')?.getAttribute('aria-label')).toBe('Codex')
      expect(byId('reply-speaker-codex')?.querySelector('img')?.getAttribute('src')).toContain('/agents/codex.png')
      for (const id of ['owner', 'cc', 'notice']) expect(byId(`chat-message-reply-demo-${id}`).querySelector('[data-testid^="reply-speaker-"]')).toBeNull()
    } finally { demo.dispose() }
  })
  it('uses a rail bubble and bubble text for the user, transparent body text for CC, and the 44-point header target', async () => {
    const at=Date.now()
    await mount({...empty(),messages:[{id:'me',role:'me',source:'phone',text:'我的消息',at,truncated:false,kind:'text'},{id:'cc',role:'cc',source:'phone',text:'CC 的回复',at:at+1,truncated:false,kind:'text'}]})
    const me=byId('chat-bubble-me'),cc=byId('chat-bubble-cc')
    expect(JSON.parse(me.getAttribute('data-style')!)).toMatchObject({backgroundColor:color.rail,borderRadius:componentAppearance.message.radius,paddingHorizontal:16,paddingVertical:12})
    expect(JSON.parse(cc.getAttribute('data-style')!).backgroundColor).toBe('transparent')
    const textStyle=(node:HTMLElement,text:string)=>JSON.parse([...node.querySelectorAll('span')].find(n=>n.textContent===text)!.getAttribute('data-style')!)
    expect(textStyle(me,'我的消息').fontSize).toBe(typeScale.bubble.phone)
    // CC 的回复用它自己的字;手写字字面小,放大到 18 看起来和正文一样大
    expect(textStyle(cc,'CC 的回复')).toMatchObject({ fontFamily: 'THPenHand-Regular', fontSize: 18 })
    expect(JSON.parse(byId('now-cc').getAttribute('data-style')!)).toMatchObject({minWidth:44,minHeight:44})
  })

  it('announces new changes while reading old messages and moves only after an explicit tap', async () => {
    let page = empty(), ctx!: import('./providers.test-support').TestCtx
    const say = vi.fn(), backend = { ...makeDemoBackend(), chat: async () => page, chatSay: say }
    await act(() => root.render(withProviders(createElement(Chat), { backend, onCtx: c => { ctx = c } }))); await flush()
    const list = byId('chat-list')
    await act(() => { list.scrollTop = 200; list.dispatchEvent(new Event('scroll')) })
    page = { ...page, messages: [{ id: 'fresh', role: 'cc', source: 'phone', text: '新的回复', at: Date.now(), truncated: false, kind: 'text' }] }
    await act(() => ctx.store.revalidateAll()); await flush()
    expect(byId('conversation-new-updates')).not.toBeNull(); expect(scrollHost.offset).not.toHaveBeenCalled()
    await click('conversation-new-updates')
    expect(scrollHost.offset).toHaveBeenCalledWith({ offset: 0, animated: false }); expect(say).not.toHaveBeenCalled()
  })

  it('keeps uncertain explanation behind the affected message and checks only by reading', async () => {
    setDraft('chat', '新的草稿')
    const at = Date.now(); putReceipt({ requestId: 'uncertain', text: '原文', at, localAt: at })
    const h = await mount(empty())
    expect(container.textContent).not.toContain('可能没送到')
    expect(byId('chat-failed-maybeLost')).not.toBeNull()
    await click('chat-failed-maybeLost')
    expect(container.querySelector('[role="dialog"]')?.textContent).toContain('可能没送到')
    await click('chat-check')
    expect(h.read).toHaveBeenCalledTimes(2); expect(h.say).not.toHaveBeenCalled()
    expect(getDraft('chat')).toBe('新的草稿')
    expect(byId('chat-failed-maybeLost')).not.toBeNull()
  })
  it('keeps pending reply as an accessible loader without the old thinking sentence', async () => {
    const page = { ...empty(), pending: { requestId: 'pending', text: '问题', since: Date.now() } } as ChatPageT
    await mount(page)
    expect(byId('chat-thinking')).not.toBeNull()
    expect(container.textContent).not.toContain('在想')
    expect(byId('chat-thinking').getAttribute('aria-label')).toBeTruthy()
  })
  it('exposes an uncertain send result beside the retained draft without fabricating a received message', async () => {
    setDraft('chat', '还没确认的一句')
    const say = vi.fn(async () => { throw new BackendError('timeout') })
    const h = await mount(empty(), say)
    await click('chat-send')
    expect(h.say).toHaveBeenCalledOnce()
    expect(byId('chat-outcome-uncertain')).not.toBeNull()
    expect(container.querySelector('[data-testid="chat-bubble-me"]')).toBeNull()
    expect(getDraft('chat')).toBe('还没确认的一句')
    await click('chat-outcome-uncertain'); await click('chat-check')
    expect(h.say).toHaveBeenCalledOnce(); expect(h.read).toHaveBeenCalledTimes(2)
  })
  it('says so when a successful check still has not seen the message, and not when the read failed', async () => {
    const at = Date.now(); putReceipt({ requestId: 'uncertain', text: '原文', at, localAt: at })
    await mount(empty())
    await click('chat-failed-maybeLost')
    expect(container.querySelector('[data-testid="chat-check-none"]')).toBeNull()
    await click('chat-check')
    expect(byId('chat-check-none')).not.toBeNull()
    expect(container.querySelector('[data-testid="chat-check-failed"]')).toBeNull()
  })
  it('shows a failed check as not refreshed, never as checked', async () => {
    const at = Date.now(); putReceipt({ requestId: 'uncertain', text: '原文', at, localAt: at })
    await mount(empty(), vi.fn(), true)
    await click('chat-failed-maybeLost'); await click('chat-check')
    expect(container.querySelector('[data-testid="chat-check-none"]')).toBeNull()
  })
  it('closes the explanation when retrying so the new result is not hidden behind it', async () => {
    const at = Date.now(); putReceipt({ requestId: 'uncertain', text: '原文', at, localAt: at })
    const say = vi.fn(async () => { throw new BackendError('timeout') })
    await mount(empty(), say)
    await click('chat-failed-maybeLost')
    expect(container.querySelector('[role="dialog"]')).not.toBeNull()
    await click('chat-retry')
    expect(say).toHaveBeenCalledOnce()
    expect(container.querySelector('[role="dialog"]')).toBeNull()
  })
})


it('keeps validated inbound file metadata discoverable with the original message/index and truthful failed-open feedback', async () => {
  const page = empty()
  const text = '原始输入 [文件×1]'
  page.messages = [{ id: 'incoming-1', role: 'me', kind: 'text', text, at: 1, source: 'phone', truncated: false, attachments: [{ kind: 'file', name: 'source.txt' }] }]
  const h = await mount(page)
  expect(byId('chat-att-file')?.textContent).toContain('source.txt')
  expect(byId('chat-bubble-me')?.textContent).toContain(text)
  const load = vi.fn(async () => { throw new BackendError('not_found') }); h.backend.chatFileChunk = load
  await click('chat-att-file')
  expect(load).toHaveBeenCalledWith({ messageId: 'incoming-1', index: 0, offset: 0 })
  expect(byId('chat-att-file-note')?.textContent).toContain('没打开，稍后再试。')
  expect(byId('chat-bubble-me')?.textContent).toContain(text)
})

it('never fabricates an attachment for legacy inbound text whose original metadata is absent', async () => {
  const page = empty()
  page.messages = [{ id: 'legacy', role: 'me', kind: 'text', text: '以前的图片 [图片×2]', at: 1, source: 'wechat', truncated: false }]
  await mount(page)
  expect(byId('chat-bubble-me')?.textContent).toContain('以前的图片 [图片×2]')
  expect(byId('chat-att-file')).toBeNull()
  expect(byId('chat-att-image')).toBeNull()
})

for (const lang of ['en', 'zh-Hans'] as const) it(`explains unavailable originals on persisted count-only input without changing its text (${lang})`, async () => {
  const page = empty(), text = '以前的图片\n[图片 ×2]'
  page.messages = [{ id: 'legacy-note', role: 'me', kind: 'text', text, at: 1, source: 'phone', truncated: false }]
  await mount(page, vi.fn(), false, lang)
  expect(byId('chat-bubble-me')?.textContent).toContain(text)
  expect(byId('chat-original-unavailable')?.textContent).toBe(lang === 'en' ? 'This record kept only text. The original attachment is not available to open.' : '这条记录只保留了文字，无法打开原附件。')
  expect(byId('chat-att-file')).toBeNull()
  expect(byId('chat-att-image')).toBeNull()
})

describe('reply attribution avatars', () => {
  const reply = (id: string, metadata: Partial<ChatPageT['messages'][number]> = {}): ChatPageT['messages'][number] => ({ id, role: 'cc', kind: 'text', text: id, at: 1, source: 'phone', truncated: false, ...metadata })
  const row = (text: string) => [...byId('chat-list').querySelectorAll('section')].find(s => s.textContent?.includes(text))!
  const avatar = (text: string) => row(text).querySelector('[data-testid^="reply-speaker-"]')

  async function attributedScreen(messages: ChatPageT['messages'], namesFail = false, extras: Partial<Backend> = {}) {
    const backend = makeDemoBackend({ lang: 'en' })
    const model = await backend.chatModel()
    backend.chat = async () => ({ ...empty(), messages })
    backend.chatModel = vi.fn(async () => {
      if (namesFail) throw new BackendError('offline')
      return { ...model, provider: 'openai', providers: [{ ...model.providers[0]!, id: 'claude', name: 'Claude' }, { ...model.providers[0]!, id: 'codex', name: 'Codex' }, { ...model.providers[0]!, id: 'openai', name: 'My gateway' }] }
    })
    Object.assign(backend, extras)
    await act(() => root.render(withProviders(createElement(Chat), { backend, lang: 'en' }))); await flush()
    return backend
  }

  it('shows exactly one shared monochrome avatar per actual executor, with settings names and a generic compatible-service mark', async () => {
    await attributedScreen([
      reply('first reply', { speaker: 'agent', provider: 'claude' }),
      reply('second reply', { speaker: 'agent', provider: 'codex' }),
      reply('gateway reply', { speaker: 'agent', provider: 'openai', model: 'Claude' }),
      reply('unknown reply', { speaker: 'agent', provider: 'custom' }),
    ])
    for (const [text, name, glyph] of [['first reply', 'Claude', 'claude'], ['second reply', 'Codex', 'codex']] as const) {
      const mark = avatar(text)!
      expect(mark?.getAttribute('role')).toBe('image')
      expect(mark?.getAttribute('aria-label')).toBe(name)
      expect(mark?.querySelectorAll('img')).toHaveLength(1)
      expect(mark?.querySelector('img')?.getAttribute('src')).toContain(`/agents/${glyph}.png`)
      expect(JSON.parse(mark.querySelector('img')!.getAttribute('data-style')!).tintColor).toBe(color.ink)
      expect(row(text).textContent).not.toContain('CC')
      expect(row(text).textContent).not.toContain(name)
      expect(row(text).textContent).toContain('Phone')
    }
    expect(avatar('gateway reply')?.getAttribute('aria-label')).toBe('My gateway')
    expect(avatar('gateway reply')?.querySelector('img')).toBeNull()
    expect(avatar('gateway reply')?.textContent).toBe('A')
    expect(avatar('unknown reply')?.getAttribute('aria-label')).toBe('custom')
    expect(avatar('unknown reply')?.textContent).toBe('A')
  })

  it('preserves CC, notices, owners and old records without inferring attribution from settings, model or reply parts', async () => {
    const messages = [
      reply('CC answer', { speaker: 'cc', provider: 'claude', replyParts: [{ text: 'part', speaker: 'agent', provider: 'codex' }] }),
      reply('notice message', { speaker: 'notice', provider: 'codex' }),
      reply('legacy provider', { provider: 'claude', model: 'Claude' }), reply('legacy message'),
      reply('owner message', { role: 'me', speaker: 'agent', provider: 'codex' }),
      reply('missing provider', { speaker: 'agent' }), reply('blank provider', { speaker: 'agent', provider: '  ' }),
    ]
    await attributedScreen(messages)
    for (const message of messages) expect(avatar(message.text)).toBeNull()
    expect(row('CC answer').textContent).toContain('CC')
    expect(row('legacy message').textContent).toContain('CC')
  })

  it('uses the hand for CC’s reply body (unattributed old replies included), never for a named agent or a notice', async () => {
    await attributedScreen([
      reply('cc', { speaker: 'cc', provider: 'claude', text: '我来看看' }),
      reply('agent', { speaker: 'agent', provider: 'codex', text: '我来看看' }),
      reply('legacy', { text: '我来看看' }),
      reply('notice', { speaker: 'notice', text: '我来看看' }),
    ])
    for (const [id, expected] of [['cc', 'THPenHand-Regular'], ['agent', undefined], ['legacy', 'THPenHand-Regular'], ['notice', undefined]] as const) {
      const body = [...byId(`chat-message-${id}`).querySelectorAll('span[data-style]')].find(node => node.textContent === '我来看看')!
      expect(JSON.parse(body.getAttribute('data-style')!).fontFamily).toBe(expected)
    }
  })

  it('keeps the transcript and readable executor name when model settings cannot load', async () => {
    await attributedScreen([reply('offline reply', { speaker: 'agent', provider: 'claude' })], true)
    expect(avatar('offline reply')?.getAttribute('aria-label')).toBe('Claude')
    expect(row('offline reply').textContent).toContain('offline reply')
  })

  it('retains per-reply attribution for live events, brought-back results and attachment-only replies', async () => {
    await attributedScreen([reply('', { speaker: 'agent', provider: 'codex', attachments: [{ kind: 'file', name: 'output.txt' }] })], false, {
      conversationEvents: async () => ({ running: { turnId: 'turn', runId: 'run' }, events: [{ id: 'event', turnId: 'turn', cursor: 1, kind: 'agent_message', text: 'streamed reply', createdAt: 2, speaker: 'agent', provider: 'claude' }], cursor: 1 }),
      conversationWork: async () => ({ references: [], results: [{ id: 'result', matterId: 'matter', turnId: 'previous', messageId: null, text: 'brought back reply', createdAt: 3, speaker: 'agent', provider: 'codex' }] }),
    })
    expect(avatar('streamed reply')?.getAttribute('aria-label')).toBe('Claude')
    expect(avatar('brought back reply')?.getAttribute('aria-label')).toBe('Codex')
    expect(avatar('output.txt')?.getAttribute('aria-label')).toBe('Codex')
    expect(row('streamed reply').textContent).not.toContain('CC')
    expect(row('brought back reply').textContent).not.toContain('CC')
  })
})

it('opens a history notice directly at its exact approval and performs no write', async () => {
  const id = 'deadbeef', request = '11111111-1111-4111-8111-111111111111'
  const text = approvalLookupReply(id, request)
  const base = { source: 'phone' as const, text, at: Date.now(), truncated: false, kind: 'text' as const }
  const { say } = await mount({ ...empty(), messages: [
    { ...base, id: 'notice', role: 'cc', speaker: 'notice' },
    { ...base, id: 'agent', role: 'cc', speaker: 'agent' },
  ] })
  expect(container.querySelectorAll('[data-testid="chat-open-approval"]')).toHaveLength(1)
  await click('chat-open-approval')
  expect(route.push).toHaveBeenCalledExactlyOnceWith('/matter/' + id + '/decide?request=' + request)
  expect(say).not.toHaveBeenCalled()
})
