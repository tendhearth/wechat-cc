// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { makeDemoBackend } from '../backend/demo'
import { BackendError, type Backend } from '../backend/types'
import Memory from '../app/memory'
import { withProviders, type TestCtx } from '../state/providers.test-support'
import { componentAppearance, typeScale } from '@wechat-cc/design-tokens'
import { cleanup, mount } from '../ui/native-motion.test-support'

vi.mock('react-native', async () => {
  const { createElement: h } = await import('react')
  return {
    ...(await import('../ui/native-motion.test-support')).nativeBoundary(),
    ActivityIndicator: () => null,
    TextInput: ({ testID, value, onChangeText, editable }: { testID?: string; value?: string; onChangeText?(text: string): void; editable?: boolean }) =>
      h('textarea', { 'data-testid': testID, value, readOnly: editable === false, onChange: (event: { currentTarget: { value: string } }) => onChangeText?.(event.currentTarget.value) }),
  }
})
vi.mock('react-native-safe-area-context', async () => ({ SafeAreaView: (await import('../ui/native-motion.test-support')).View }))
vi.mock('expo-router', () => ({ useRouter: () => ({ canGoBack: () => true, back: vi.fn(), replace: vi.fn() }) }))
vi.mock('expo-localization', () => ({ getLocales: () => [] }))
afterEach(cleanup)

const flush = async () => { await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) }) }
async function screen(backend: Backend) {
  const ui = await mount(withProviders(createElement(Memory), { backend }))
  await flush()
  const click = async (id: string) => { await act(() => ui.byId(id).click()); await flush() }
  const type = async (id: string, text: string) => {
    const field = ui.byId(id) as HTMLTextAreaElement
    await act(() => {
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value')!.set!.call(field, text)
      field.dispatchEvent(new Event('input', { bubbles: true }))
    }); await flush()
  }
  return { ...ui, click, type }
}

describe('memory correction and withdrawal recovery', () => {
  it('B3 keeps the selected record above two plain choices, fix it or forget it, without submitting on cancel', async () => {
    const backend = makeDemoBackend({ lang: 'zh-Hans' })
    const correct = vi.spyOn(backend, 'correctMemory')
    const ui = await screen(backend)
    expect(ui.style('memory-item-a1b2c3')).toMatchObject({ minHeight: componentAppearance.matterRow.minHeight.phone, paddingVertical: componentAppearance.matterRow.paddingY })
    const text = ui.byId('memory-item-a1b2c3').querySelector('span')!
    expect(JSON.parse(text.getAttribute('data-style')!).fontSize).toBe(typeScale.body.phone)
    await ui.click('memory-item-a1b2c3')
    const choices = () => [...ui.byId('memory-fix').querySelectorAll('button')].map(node => node.dataset.testid)
    expect(choices()).toEqual(['memory-edit', 'memory-forget'])
    expect(ui.style('memory-forget').minHeight).toBeGreaterThanOrEqual(44)
    await ui.click('memory-edit')
    // 原话已经填好;没改字之前不能存
    expect((ui.byId('memory-draft') as HTMLTextAreaElement).value).toBe('回复喜欢直接，先说结论')
    expect(choices()).toEqual(['memory-save', 'memory-edit-cancel'])
    expect((ui.byId('memory-save') as HTMLButtonElement).disabled).toBe(true)
    await ui.click('memory-edit-cancel')
    expect(choices()).toEqual(['memory-edit', 'memory-forget'])
    await ui.click('memory-item-a1b2c3')
    expect(correct).not.toHaveBeenCalled()
    expect(ui.byId('memory-fix')).toBeNull()
    expect(ui.byId('memory-item-a1b2c3')).not.toBeNull()
  })

  it('waits for correction success, then exposes the new withdrawn record and restores it without remounting', async () => {
    const backend = makeDemoBackend({ lang: 'zh-Hans' })
    const correct = backend.correctMemory
    let release!: () => void
    const pending = new Promise<void>(resolve => { release = resolve })
    backend.correctMemory = async (id, verdict) => { await pending; return correct(id, verdict) }
    const ui = await screen(backend)
    expect(ui.byId('memory-retractions-toggle')).toBeNull()
    await ui.click('memory-item-a1b2c3')
    await ui.click('memory-forget')
    expect(ui.byId('memory-item-a1b2c3').textContent).toContain('回复喜欢直接')
    expect(ui.byId('memory-retractions-toggle')).toBeNull()
    expect((ui.byId('memory-forget') as HTMLButtonElement).disabled).toBe(true)
    await act(async () => { release(); await pending }); await flush()
    expect(ui.byId('memory-item-a1b2c3')).toBeNull()
    expect(ui.byId('memory-retractions-toggle')).not.toBeNull()
    expect(ui.byId('memory-note').textContent).toContain('忘掉了')
    await ui.click('memory-retractions-toggle')
    expect(ui.byId('memory-retraction-c:~1').textContent).toContain('回复喜欢直接')
    const restore = backend.restoreMemory
    let releaseRestore!: () => void
    const restoring = new Promise<void>(resolve => { releaseRestore = resolve })
    backend.restoreMemory = async key => { await restoring; return restore(key) }
    await ui.click('memory-restore-c:~1')
    expect(ui.byId('memory-note')).toBeNull()
    expect(ui.byId('memory-restore-note')).toBeNull()
    expect((ui.byId('memory-restore-c:~1') as HTMLButtonElement).disabled).toBe(true)
    await act(async () => { releaseRestore(); await restoring }); await flush()
    expect(ui.byId('memory-item-a1b2c3').textContent).toContain('回复喜欢直接')
    expect(ui.byId('memory-restore-note').textContent).toContain('已经放回记忆')
    expect(ui.byId('memory-note')).toBeNull()
  })

  it('改成对的:换成新的那句、注明是你自己说的;撤销就换回原话,只剩一句', async () => {
    const backend = makeDemoBackend({ lang: 'zh-Hans' })
    const correct = vi.spyOn(backend, 'correctMemory'), restore = vi.spyOn(backend, 'restoreMemory')
    const ui = await screen(backend)
    await ui.click('memory-item-a1b2c3')
    await ui.click('memory-edit')
    await ui.type('memory-draft', ' 回复先说结论，细节我会再问 ')
    await ui.click('memory-save')
    expect(correct).toHaveBeenCalledWith('a1b2c3', 'wrong', '回复先说结论，细节我会再问')
    expect(ui.byId('memory-facts').textContent).toContain('细节我会再问')
    expect(ui.byId('memory-item-a1b2c3')).toBeNull()
    expect(ui.byId('memory-note').textContent).toContain('照你说的记')
    await ui.click('memory-item-o:demo1')
    expect(ui.byId('memory-source').textContent).toBe('你自己说的')
    expect(ui.byId('memory-undo')).toBeNull()          // 看别的去了,那句话就收起
    await ui.click('memory-edit')
    await ui.type('memory-draft', '回复要短')
    await ui.click('memory-save')
    await ui.click('memory-undo')
    expect(restore).toHaveBeenCalledWith('c:~2', { undo: true })
    expect(ui.byId('memory-item-o:demo1').textContent).toContain('细节我会再问')
    expect(ui.byId('memory-facts').textContent).not.toContain('回复要短')
    expect(ui.byId('memory-undo')).toBeNull()
  })

  it('忘掉之后,撤销就在那一条原来的位置;老电脑不给编号 ⇒ 没有撤销', async () => {
    const backend = makeDemoBackend({ lang: 'zh-Hans' })
    const ui = await screen(backend)
    await ui.click('memory-item-a1b2c3')
    await ui.click('memory-forget')
    expect(ui.byId('memory-note').compareDocumentPosition(ui.byId('memory-item-d4e5f6')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    await ui.click('memory-undo')
    expect(ui.byId('memory-item-a1b2c3').textContent).toContain('回复喜欢直接')
    const correct = backend.correctMemory
    backend.correctMemory = async (id, verdict) => { await correct(id, verdict); return { undo: null } }
    await ui.click('memory-item-a1b2c3')
    await ui.click('memory-forget')
    expect(ui.byId('memory-note').textContent).toContain('忘掉了')
    expect(ui.byId('memory-undo')).toBeNull()
  })

  it('电脑还是老版本、不认得改写 ⇒ 说清楚,草稿不丢', async () => {
    const backend = makeDemoBackend({ lang: 'zh-Hans' })
    backend.correctMemory = async () => { throw new BackendError('invalid') }
    const ui = await screen(backend)
    await ui.click('memory-item-a1b2c3')
    await ui.click('memory-edit')
    await ui.type('memory-draft', '回复要短')
    await ui.click('memory-save')
    expect(ui.byId('memory-note').textContent).toContain('还没更新')
    expect((ui.byId('memory-draft') as HTMLTextAreaElement).value).toBe('回复要短')
  })

  it('keeps the original factual record and failure feedback when correction is rejected', async () => {
    const backend = makeDemoBackend({ lang: 'zh-Hans' })
    backend.correctMemory = async () => { throw new BackendError('offline') }
    const ui = await screen(backend)
    await ui.click('memory-item-a1b2c3')
    await ui.click('memory-forget')
    expect(ui.byId('memory-item-a1b2c3').textContent).toContain('回复喜欢直接')
    expect(ui.byId('memory-retractions-toggle')).toBeNull()
    expect(ui.byId('memory-note').textContent).toContain('没改成')
    expect((ui.byId('memory-forget') as HTMLButtonElement).disabled).toBe(false)
  })

  it('revalidates both lists after success even when earlier factual and initial withdrawn reads are still in flight', async () => {
    const backend = makeDemoBackend({ lang: 'zh-Hans' })
    const memory = backend.memory, retractions = backend.memoryRetractions
    const oldFacts = await memory(), oldWithdrawn = await retractions()
    let releaseFacts!: (value: typeof oldFacts) => void, releaseWithdrawn!: (value: typeof oldWithdrawn) => void
    const pendingFacts = new Promise<typeof oldFacts>(resolve => { releaseFacts = resolve })
    const pendingWithdrawn = new Promise<typeof oldWithdrawn>(resolve => { releaseWithdrawn = resolve })
    let factReads = 0, withdrawnReads = 0, ctx!: TestCtx
    backend.memory = async () => ++factReads === 2 ? pendingFacts : memory()
    backend.memoryRetractions = async () => ++withdrawnReads === 1 ? pendingWithdrawn : retractions()
    const ui = await mount(withProviders(createElement(Memory), { backend, onCtx: value => { ctx = value } })); await flush()
    // The existing factual row remains usable during a background read; the first withdrawn read has not returned yet.
    await act(() => { void ctx.store.query('memory', () => backend.memory()).refresh() }); await flush()
    await act(() => ui.byId('memory-item-a1b2c3').click()); await flush()
    await act(() => ui.byId('memory-forget').click()); await flush()
    await act(async () => {
      releaseFacts(oldFacts); releaseWithdrawn(oldWithdrawn)
      await Promise.all([pendingFacts, pendingWithdrawn])
    }); await flush()
    expect(ui.byId('memory-item-a1b2c3')).toBeNull()
    expect(ui.byId('memory-retractions-toggle')).not.toBeNull()
    await act(() => ui.byId('memory-retractions-toggle').click()); await flush()
    expect(ui.byId('memory-retraction-c:~1').textContent).toContain('回复喜欢直接')
  })

  it('reads restored facts after success instead of reusing an initial pre-restore snapshot', async () => {
    const backend = makeDemoBackend({ lang: 'zh-Hans' })
    await backend.correctMemory('a1b2c3', 'wrong')
    const memory = backend.memory, oldFacts = await memory()
    let release!: (value: typeof oldFacts) => void, reads = 0
    const pending = new Promise<typeof oldFacts>(resolve => { release = resolve })
    backend.memory = async () => ++reads === 1 ? pending : memory()
    const ui = await screen(backend)
    await ui.click('memory-retractions-toggle')
    await ui.click('memory-restore-c:~1')
    expect(ui.byId('memory-restore-note').textContent).toContain('已经放回记忆')
    await act(async () => { release(oldFacts); await pending }); await flush()
    expect(ui.byId('memory-item-a1b2c3').textContent).toContain('回复喜欢直接')
    expect(ui.byId('memory-retractions-toggle')).toBeNull()
  })

  it.each(['success', 'failure'])('clears restored feedback while the next correction is pending and keeps only its %s result', async outcome => {
    const backend = makeDemoBackend({ lang: 'zh-Hans' })
    const correct = backend.correctMemory
    await correct('a1b2c3', 'wrong')
    const ui = await screen(backend)
    await ui.click('memory-retractions-toggle')
    await ui.click('memory-restore-c:~1')
    expect(ui.byId('memory-restore-note').textContent).toContain('已经放回记忆')
    let release!: () => void
    const pending = new Promise<void>(resolve => { release = resolve })
    backend.correctMemory = async (id, verdict) => {
      await pending
      if (outcome === 'failure') throw new BackendError('offline')
      return correct(id, verdict)
    }
    await ui.click('memory-item-a1b2c3')
    await ui.click('memory-forget')
    expect(ui.byId('memory-restore-note')).toBeNull()
    expect(ui.byId('memory-note')).toBeNull()
    expect(ui.byId('memory-item-a1b2c3').textContent).toContain('回复喜欢直接')
    expect((ui.byId('memory-forget') as HTMLButtonElement).disabled).toBe(true)
    await act(async () => { release(); await pending }); await flush()
    expect(ui.byId('memory-restore-note')).toBeNull()
    expect(ui.byId('memory-note').textContent).toContain(outcome === 'success' ? '忘掉了' : '没改成')
    if (outcome === 'success') expect(ui.byId('memory-item-a1b2c3')).toBeNull()
    else expect(ui.byId('memory-item-a1b2c3').textContent).toContain('回复喜欢直接')
  })
})
