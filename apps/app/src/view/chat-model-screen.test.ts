// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import ChatModel from '../app/chat-model'
import { makeDemoBackend } from '../backend/demo'
import { withProviders } from '../state/providers.test-support'
import { cleanup, mount } from '../ui/native-motion.test-support'

vi.mock('react-native', async () => {
  const { forwardRef } = await import('react')
  const native = (await import('../ui/native-motion.test-support')).nativeBoundary()
  const TextInput = forwardRef<HTMLInputElement, {
    value: string; onChangeText: (value: string) => void; testID: string; editable?: boolean
  }>(({ value, onChangeText, testID, editable }, ref) => createElement('input', {
    ref, value, disabled: editable === false, 'data-testid': testID,
    onInput: event => onChangeText(event.currentTarget.value),
  }))
  return { ...native, TextInput, ActivityIndicator: () => null }
})
vi.mock('react-native-safe-area-context', async () => ({
  SafeAreaProvider: ({ children }: { children: import('react').ReactNode }) => children,
  SafeAreaView: (await import('../ui/native-motion.test-support')).View,
}))
vi.mock('expo-router', () => ({ useRouter: () => ({ canGoBack: () => true, back: vi.fn(), replace: vi.fn() }) }))
vi.mock('expo-localization', () => ({ getLocales: () => [] }))

afterEach(cleanup)

it('keeps the saved custom model selected after the input clears and when the screen is reopened', async () => {
  const demo = makeDemoBackend({ lang: 'en' })
  const backend = { ...demo, setChatModel: vi.fn(demo.setChatModel) }
  const screen = (key: string) => withProviders(createElement(ChatModel, { key }), { backend, lang: 'en' })
  const ui = await mount(screen('open'))
  const model = 'demo-conversation-medium'
  const input = ui.byId('chat-model-custom') as HTMLInputElement
  const save = () => ui.byId('chat-model-save') as HTMLButtonElement

  await act(async () => {
    input.value = model
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  expect(save().disabled).toBe(false)
  await act(async () => save().click())
  expect(backend.setChatModel).toHaveBeenCalledExactlyOnceWith('claude', model)
  expect(save().disabled).toBe(true)
  expect(ui.byId(`chat-model-${model}`).getAttribute('aria-selected')).toBe('true')

  await ui.render(screen('reopened'))
  expect(ui.byId(`chat-model-${model}`).getAttribute('aria-selected')).toBe('true')
  expect(save().disabled).toBe(true)
})

it.each(['clean', 'draft'] as const)('reconciles a %s model form with a newer selection from the computer', async state => {
  const demo = makeDemoBackend({ lang: 'en' })
  const initial = { ...await demo.chatModel(), model: 'phone-cache-medium' }
  const fromComputer = { ...initial, provider: 'codex', model: 'computer-medium' }
  const latest = Promise.withResolvers<typeof initial>()
  const backend = { ...demo, chatModel: vi.fn(demo.chatModel).mockResolvedValueOnce(initial).mockReturnValueOnce(latest.promise) }
  const screen = (key: string) => withProviders(createElement(ChatModel, { key }), { backend, lang: 'en' })
  const ui = await mount(screen('first-open'))
  await ui.render(screen('reopened'))
  const input = ui.byId('chat-model-custom') as HTMLInputElement
  const save = ui.byId('chat-model-save') as HTMLButtonElement
  expect(ui.byId('chat-model-phone-cache-medium').getAttribute('aria-selected')).toBe('true')
  expect(save.disabled).toBe(true)

  if (state === 'draft') {
    await act(async () => {
      input.value = 'my-draft'
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
  }
  await act(async () => latest.resolve(fromComputer))

  if (state === 'clean') {
    expect(ui.byId('chat-model-provider-codex').getAttribute('aria-selected')).toBe('true')
    expect(ui.byId('chat-model-computer-medium').getAttribute('aria-selected')).toBe('true')
    expect(save.disabled).toBe(true)
  } else {
    expect(ui.byId('chat-model-provider-claude').getAttribute('aria-selected')).toBe('true')
    expect(input.value).toBe('my-draft')
    expect(save.disabled).toBe(false)
  }
})
