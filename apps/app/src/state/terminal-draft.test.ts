// @vitest-environment happy-dom
import { act, createElement, type ReactNode } from 'react'
import { createRequire } from 'node:module'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import '../ui/native-motion.test-support'
import { makeDemoBackend } from '../backend/demo'
import { BackendError, type Backend, type CliSessionRowT } from '../backend/types'
import TerminalSession from '../app/terminal/[id]'
import { mapPhoneError } from '../net/errors'
import { clearOutgoing } from './terminal-outbox'
import { TERMINAL_POLL_MS } from './useTerminal'
import { clearDrafts, setPairingScope } from './drafts'
import { withProviders } from './providers.test-support'

const host = vi.hoisted(() => ({ id: 'terminal-a' }))
const picker = vi.hoisted(() => ({ pick: vi.fn() }))
vi.mock('expo-image-picker', () => ({ launchImageLibraryAsync: picker.pick, UIImagePickerPreferredAssetRepresentationMode: { Compatible: 'compatible' } }))
vi.mock('expo-crypto', () => ({ CryptoDigestAlgorithm: { SHA256: 'SHA-256' }, digest: async () => new ArrayBuffer(32), randomUUID: () => crypto.randomUUID(), getRandomBytes: (n: number) => crypto.getRandomValues(new Uint8Array(n)) }))
const createRoot = createRequire(import.meta.url)('react-dom/client').createRoot as (container: Element) => { render(node: ReactNode): void; unmount(): void }

vi.mock('react-native', async () => {
  const { createElement, forwardRef } = await import('react')
  const native = (await import('../ui/native-motion.test-support')).nativeBoundary()
  const View = ({ children, testID, accessibilityLabel }: any) => createElement('div', { 'data-testid': testID, 'aria-label': accessibilityLabel }, children)
  const TextInput = forwardRef<any, any>(({ value, onChangeText, editable, testID }: any, ref) => createElement('textarea', {
    ref, value, readOnly: editable === false, 'data-testid': testID, onInput: (event: any) => onChangeText(event.currentTarget.value),
  }))
  return { ...native, View, TextInput, ScrollView: View, KeyboardAvoidingView: View, ActivityIndicator: View }
})
vi.mock('react-native-safe-area-context', () => ({ SafeAreaView: ({ children }: any) => createElement('main', null, children) }))
vi.mock('expo-localization', () => ({ getLocales: () => [] }))
vi.mock('expo-router', async () => ({
  ...(await (await import('../ui/native-motion.test-support')).routerBoundary()),
  useLocalSearchParams: () => ({ id: host.id }),
  Redirect: ({ href }: { href: string }) => createElement('a', { 'data-testid': 'redirect', href }),
  useRouter: () => ({ canGoBack: () => true, back() {}, replace() {}, push() {} }),
}))

let root: ReturnType<typeof createRoot>, container: HTMLElement
const session = (id: string): CliSessionRowT => ({
  session_id: id, code: id, source: 'claude', displayName: 'Claude', status: 'idle', stale: false, project: id, machine: null,
  last_summary: 'Ready', last_event_at: Date.now(), last_prompt_at: null, created_at: 1, pending: null,
})
function gate<T>() {
  let resolve!: (value: T) => void, reject!: (reason: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}
function delayedBackend() {
  const reply = gate<{ sayId: string | null }>()
  const say = vi.fn((_id: string, _text: string) => reply.promise)
  const backend: Backend = { ...makeDemoBackend({ lang: 'en' }), cliSessions: async () => [session('terminal-a'), session('terminal-b')], cliActivity: async () => [], cliSay: say }
  return { backend, say, reply }
}
const input = () => container.querySelector<HTMLTextAreaElement>('[data-testid="terminal-say-input"]')!
const sendButton = () => container.querySelector<HTMLButtonElement>('[data-testid="terminal-say-send"]')!
async function flush() { await act(async () => { await new Promise(r => setTimeout(r, 0)) }) }
async function show(backend: Backend) {
  await act(() => root.render(withProviders(createElement(TerminalSession), { backend, lang: 'en' })))
  await flush()
}
async function type(value: string) {
  await act(() => { input().value = value; input().dispatchEvent(new Event('input', { bubbles: true })) })
}
async function send() { await act(() => sendButton().click()); await flush() }

beforeEach(() => {
  clearDrafts(); clearOutgoing(); host.id = 'terminal-a'
  container = document.createElement('div'); document.body.appendChild(container); root = createRoot(container)
})
afterEach(async () => { await act(() => root.unmount()); container.remove(); clearDrafts() })

describe('terminal async send draft ownership', () => {
  it('keeps a newer draft editable while sending and clears only an unchanged submitted snapshot', async () => {
    const h = delayedBackend(); await show(h.backend); await type('  first message  '); await send()
    expect(h.say).toHaveBeenCalledExactlyOnceWith('terminal-a', 'first message')
    expect(sendButton().disabled).toBe(true)
    expect(input().readOnly).toBe(false)
    await type('a newer draft')
    await act(() => h.reply.resolve({ sayId: null })); await flush()
    expect(input().value).toBe('a newer draft')
    expect(sendButton().disabled).toBe(false)
  })

  it('clears the submitted text on success when it has not been edited', async () => {
    const h = delayedBackend(); await show(h.backend); await type('first message'); await send()
    await act(() => h.reply.resolve({ sayId: null })); await flush()
    expect(input().value).toBe('')
    expect(h.say).toHaveBeenCalledOnce()
  })

  it('treats editing and restoring the same text as a new draft', async () => {
    const h = delayedBackend(); await show(h.backend); await type('same words'); await send()
    await type('different draft'); await type('same words')
    await act(() => h.reply.resolve({ sayId: null })); await flush()
    expect(input().value).toBe('same words')
  })

  it('retains the submitted draft after an unsuccessful response', async () => {
    const h = delayedBackend(); await show(h.backend); await type('keep after failure'); await send()
    await act(() => h.reply.reject(new BackendError('timeout'))); await flush()
    expect(input().value).toBe('keep after failure')
  })

  it('does not apply an earlier terminal response after navigation to another session', async () => {
    const h = delayedBackend(); await show(h.backend); await type('first session'); await send()
    host.id = 'terminal-b'; await show(h.backend); await type('second session draft')
    await act(() => h.reply.resolve({ sayId: null })); await flush()
    expect(input().value).toBe('second session draft')
    expect(container.querySelector('[data-testid="terminal-detail-note"]')).toBeNull()
  })

  it('does not apply an earlier response after the connected backend changes', async () => {
    const previous = delayedBackend(); await show(previous.backend); await type('first computer'); await send()
    const current = delayedBackend(); await show(current.backend); await type('second computer draft')
    await act(() => previous.reply.resolve({ sayId: null })); await flush()
    expect(input().value).toBe('second computer draft')
    expect(container.querySelector('[data-testid="terminal-detail-note"]')).toBeNull()
  })

  it('ignores a completion invalidated before the new pairing is rendered', async () => {
    const h = delayedBackend(); await show(h.backend); await type('old scope'); await send()
    await type('new pairing draft'); setPairingScope('another-computer')
    await act(() => h.reply.resolve({ sayId: null })); await flush()
    expect(input().value).toBe('new pairing draft')
    expect(container.querySelector('[data-testid="terminal-detail-note"]')).toBeNull()
  })
})

describe('连图一起说(2027-01-02)', () => {
  const click = async (id: string) => { await act(async () => { container.querySelector<HTMLElement>(`[data-testid="${id}"]`)!.click() }); await flush(); await flush() }
  /** 选图模块第一次用到才加载,机器忙时不止两拍:等图真的出来。 */
  const addPhoto = async () => { await click('terminal-say-add'); await vi.waitFor(async () => { await flush(); expect(has('terminal-say-images')).toBe(true) }, 10_000) }
  const has = (id: string) => container.querySelector(`[data-testid="${id}"]`) !== null
  const photo = { canceled: false, assets: [{ base64: 'AQID', mimeType: 'image/png', fileName: 'a.png', uri: 'file:///a.png' }] }
  function pictures() {
    const h = delayedBackend(), uploadChunk = vi.fn(async (p: { id: string; draftId: string }) => ({ id: p.id, draftId: p.draftId, size: 3, nextOffset: 3, status: 'ready' as const }))
    h.backend.cliSessions = async () => [{ ...session('terminal-a'), say_images: true }]
    h.backend.uploadStatus = async () => { throw new BackendError(mapPhoneError(404, { ok: false, error: 'upload_not_found' })!) }
    h.backend.uploadChunk = uploadChunk as never
    return { ...h, uploadChunk }
  }
  it('电脑说收得了图才有加图;只有图也能发:先传完再说,收下了就清', async () => {
    const plain = delayedBackend(); await show(plain.backend)
    expect(has('terminal-say-add')).toBe(false)
    const h = pictures(); picker.pick.mockResolvedValueOnce(photo); await show(h.backend)
    await addPhoto()
    expect(has('terminal-say-images')).toBe(true)
    await send()
    expect(h.uploadChunk).toHaveBeenCalledOnce()
    expect(h.say).toHaveBeenCalledExactlyOnceWith('terminal-a', '', { draftId: h.uploadChunk.mock.calls[0]![0].draftId, attachmentIds: [h.uploadChunk.mock.calls[0]![0].id] })
    await act(() => h.reply.resolve({ sayId: 'x' })); await flush()
    expect(has('terminal-say-images')).toBe(false)
  })
  const state = () => container.querySelector('[data-testid="terminal-outgoing-state"]')?.textContent
  it('选好图以后电脑收不了图了:图还在、说明白,不会只把字发出去', async () => {
    const every = vi.spyOn(globalThis, 'setInterval')
    const h = pictures(); picker.pick.mockResolvedValueOnce(photo); await show(h.backend)
    const reload = every.mock.calls.filter(c => c[1] === TERMINAL_POLL_MS).map(c => c[0] as () => void); every.mockRestore()
    await addPhoto(); await type('看看这张')
    expect(sendButton().disabled).toBe(false)
    h.backend.cliSessions = async () => [session('terminal-a')]
    await act(async () => { for (const r of reload) r() }); await flush()
    expect([has('terminal-say-images'), has('terminal-say-no-images'), has('terminal-say-add'), sendButton().disabled]).toEqual([true, true, false, true])
    await send()
    expect(h.say).not.toHaveBeenCalled()
  })
  it('没发出去:图和字原样留在那一条里,不混进后写的字;再发一次换了号从头传', async () => {
    const h = pictures(); picker.pick.mockResolvedValueOnce(photo); await show(h.backend)
    await addPhoto(); await type('看看这张'); await send()
    expect([input().value, has('terminal-say-images'), has('terminal-outgoing'), sendButton().disabled]).toEqual(['', false, true, true])
    await type('后一句')
    expect(sendButton().disabled).toBe(true)
    await act(() => h.reply.reject(new BackendError('cli_offline'))); await flush()
    expect([input().value, has('terminal-say-images'), state()]).toEqual(['后一句', false, expect.stringContaining('isn’t connected')])
    await click('terminal-outgoing-retry')
    expect(h.say.mock.calls.map(c => c[1])).toEqual(['看看这张', '看看这张'])
    expect(new Set(h.uploadChunk.mock.calls.map(c => c[0].id)).size).toBe(2)
  })
  it('离开再回来:还在送的看得见、草稿是空的;那台没收下也说得出来', async () => {
    const h = pictures(); picker.pick.mockResolvedValueOnce(photo); await show(h.backend)
    await addPhoto(); await type('看看这张'); await send()
    await act(() => root.unmount()); root = createRoot(container)
    await act(() => h.reply.resolve({ sayId: 'x' })); await flush()
    h.backend.cliSessions = async () => [{ ...session('terminal-a'), say_images: true, last_say: { id: 'x', state: 'failed', error: '没送到那台', at: 1 } }]
    await show(h.backend); await flush()
    expect([input().value, state()]).toEqual(['', '没送到那台'])
    await click('terminal-outgoing-drop')
    expect(has('terminal-outgoing')).toBe(false)
  })
  it('别处又说了一句、或者会话结束了:这句的图和字不会悄悄没了', async () => {
    const h = pictures(); picker.pick.mockResolvedValueOnce(photo); await show(h.backend)
    await addPhoto(); await type('看看这张'); await send()
    h.backend.cliSessions = async () => [{ ...session('terminal-a'), say_images: true, last_say: { id: 'someone-else', state: 'sent', at: 1 } }]
    await act(() => h.reply.resolve({ sayId: 'x' })); await flush(); await flush()
    expect(state()).toContain('Not confirmed')
    h.backend.cliSessions = async () => [{ ...session('terminal-a'), status: 'ended', last_say: { id: 'x', state: 'failed', error: '没送到那台', at: 2 } }]
    await act(() => root.unmount()); root = createRoot(container); await show(h.backend); await flush()
    expect(state()).toBe('没送到那台')
  })
  it('换了电脑:在传的那句不再说出去', async () => {
    const h = pictures(), up = gate<void>(); picker.pick.mockResolvedValueOnce(photo); await show(h.backend)
    h.backend.uploadChunk = (async (p: { id: string; draftId: string }) => { await up.promise; return { id: p.id, draftId: p.draftId, size: 3, nextOffset: 3, status: 'ready' } }) as never
    await addPhoto(); await send(); setPairingScope('yet-another-computer')
    await act(() => up.resolve()); await flush()
    expect(h.say).not.toHaveBeenCalled()
  })
})

describe('旧地址 /terminal/<会话>(M4c)', () => {
  it('这条会话有那件事(行里带 matter_id)⇒ 跳到 /matter/<id>;老 daemon 不带 ⇒ 就地画终端详情', async () => {
    const withMatter: Backend = { ...makeDemoBackend({ lang: 'en' }), cliSessions: async () => [{ ...session('terminal-a'), matter_id: 'deadbeef' }], cliActivity: async () => [] }
    await show(withMatter)
    expect(container.querySelector('[data-testid="redirect"]')?.getAttribute('href')).toBe('/matter/deadbeef')
    expect(container.querySelector('[data-testid="terminal-say-input"]')).toBeNull()
    await show(delayedBackend().backend)
    expect(container.querySelector('[data-testid="redirect"]')).toBeNull()
    expect(input()).not.toBeNull()
  })
})
