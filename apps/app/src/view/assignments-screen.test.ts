// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import AssignmentsScreen from '../app/assignments'
import { makeDemoBackend } from '../backend/demo'
import { BackendError, type Backend } from '../backend/types'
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

const settle = async () => { await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) }) }
async function screen(backend: Backend) {
  const ui = await mount(withProviders(createElement(AssignmentsScreen), { backend, lang: 'zh-Hans' }))
  await settle()
  return { ...ui, click: async (id: string) => { await act(async () => ui.byId(id).click()); await settle() } }
}

it('手机上换一件活:点开就地选,换完那一行和对话的模型一起变', async () => {
  const demo = makeDemoBackend({ lang: 'zh-Hans' })
  const backend = { ...demo, setAssignment: vi.fn(demo.setAssignment), chatModel: vi.fn(demo.chatModel), entryOptions: vi.fn(demo.entryOptions) }
  const ui = await screen(backend)
  expect(ui.byId('assignment-tasks').textContent).toContain('Claude')
  await ui.click('assignment-tasks-open')
  await ui.click('assignment-tasks-codex')
  expect(backend.setAssignment).toHaveBeenLastCalledWith('tasks', 'codex', null)
  expect(ui.byId('assignment-tasks-open').textContent).toContain('Codex')
  expect(ui.byId('assignment-tasks-open').textContent).toContain('你选的')
  // 对话底下的模型名、交办时先选中谁,是另外两份缓存
  expect(backend.chatModel).toHaveBeenCalled(); expect(backend.entryOptions).toHaveBeenCalled()
  await ui.click('assignment-chat-open')
  await ui.click('assignment-chat-codex')
  expect((await demo.chatModel()).provider).toBe('codex')
})

it('家里的 CC 太旧就说要更新;没换成就说没换成,原来的还在', async () => {
  const demo = makeDemoBackend({ lang: 'zh-Hans' })
  const old = await screen({ ...demo, assignments: async () => { throw new BackendError('not_found') } })
  expect(old.byId('assignments-state').textContent).toContain('更新后再来')
  await cleanup()
  const ui = await screen({ ...demo, setAssignment: async () => { throw new BackendError('offline') } })
  await ui.click('assignment-tasks-open')
  await ui.click('assignment-tasks-codex')
  expect(ui.byId('assignments-note').textContent).toContain('没换成')
  expect(ui.byId('assignment-tasks-open').textContent).toContain('Claude')
})
