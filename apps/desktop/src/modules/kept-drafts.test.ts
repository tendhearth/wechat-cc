// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from 'vitest'

const noop = () => {}
/** 关窗再开:页面、模块、窗口里存的都是新的,只有本机那份还在。 */
async function open() {
  vi.resetModules()
  sessionStorage.clear()
  const { bindTerminalDraft } = await import('./terminal-draft.js')
  const { createWorkbenchDraftStore, workbenchWindowStorage, loadWorkbenchView, saveWorkbenchView } = await import('./workbench-window-state.js')
  const { createWorkbenchInteractions } = await import('./workbench-interaction.js')
  const storage = workbenchWindowStorage()
  const invokeWorkbenchApi = vi.fn(async () => { throw Error('offline') })
  return {
    storage, tasks: createWorkbenchDraftStore(storage), loadWorkbenchView, saveWorkbenchView,
    interactions: createWorkbenchInteractions({ storage, invokeWorkbenchApi }),
    session(id: string) {
      const input = document.createElement('textarea')
      const draft = bindTerminalDraft(id, input, noop, noop)
      return { input, draft, type(text: string) { input.value = text; input.dispatchEvent(new Event('input')) } }
    },
  }
}
const task = { path: '', text: '', title: '', providerId: '', followup: '' }
beforeEach(() => { localStorage.clear(); vi.useRealTimers() })

it('会话里写到一半的话,关窗再开还在,各会话不串;清空了就不再回来', async () => {
  let page = await open()
  page.session('s1').type('先别合并'); page.session('s2').type('写一半又删了'); page.session('s2').type('')
  page = await open()
  expect(page.session('s1').input.value).toBe('先别合并')
  expect(page.session('s2').input.value).toBe('')
})

it('发出去没等到回音就关了窗 ⇒ 再开时说清楚待确认,不当成没发过', async () => {
  let page = await open()
  expect(page.session('s1').draft.begin('重启服务')).toBe(true)
  page = await open()
  const { input, draft } = page.session('s1')
  expect(draft.unconfirmed).toBe(true)
  expect(draft.recovery.textContent).toContain('重启服务')
  expect(input.value).toBe('')
})

it('任务的补充、新任务和回答关窗再开都在;发掉的不回来', async () => {
  let page = await open()
  page.tasks.set('task:aaaaaaaa', { ...task, followup: '再加一个测试' })
  page.tasks.set('new:/work', { ...task, path: '/work', text: '整理文档', providerId: 'codex' })
  page.tasks.set('task:bbbbbbbb', { ...task, followup: '发掉的' }); page.tasks.set('task:bbbbbbbb', task)
  page.interactions.setDraft('aaaaaaaa', 'q1', { color: { selected: [], other: '蓝色' } })
  page = await open()
  expect(page.tasks.get('task:aaaaaaaa').followup).toBe('再加一个测试')
  expect(page.tasks.get('new:/work')).toMatchObject({ text: '整理文档', providerId: 'codex' })
  expect(page.tasks.get('task:bbbbbbbb').followup).toBe('')
  expect(page.interactions.getDraft('aaaaaaaa', 'q1')).toEqual({ color: { selected: [], other: '蓝色' } })
})

it('没写字的不留:上次选过的执行者、停在哪一页,重开不跟着回来', async () => {
  let page = await open()
  page.tasks.set('new:/work', { ...task, path: '/work', providerId: 'codex' })
  page.saveWorkbenchView(page.storage, { scope: 'task:aaaaaaaa', query: { q: '旧搜索', archived: 'all' }, search: '旧搜索' })
  page = await open()
  expect(page.tasks.has('new:/work')).toBe(false)
  expect(page.loadWorkbenchView(page.storage)).toMatchObject({ scope: null, search: '' })
  expect(localStorage).toHaveLength(0)
})

it('30 天没动的不再回来,本机那份也清掉', async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: 0 })
  let page = await open()
  page.session('old').type('很久以前'); vi.setSystemTime(20 * 86400_000); page.session('new').type('不久以前')
  vi.setSystemTime(31 * 86400_000)
  page = await open()
  expect(page.session('old').input.value).toBe('')
  expect(page.session('new').input.value).toBe('不久以前')
  expect(localStorage).toHaveLength(1)
})

it('本机存不下新的 ⇒ 旧的也不留,免得重开时回来一份过时的;这个窗口里照旧', async () => {
  const { keepDrafts } = await import('./kept-drafts.js')
  const kept = new Map<string, string>()
  let full = false
  const local = { get length() { return kept.size }, key: (i: number) => [...kept.keys()][i] ?? null, getItem: (k: string) => kept.get(k) ?? null,
    removeItem: (k: string) => { kept.delete(k) }, setItem: (k: string, v: string) => { if (full) throw Error('quota'); kept.set(k, v) } } as Storage
  sessionStorage.clear()
  const storage = keepDrafts(sessionStorage, local), key = 'cc.terminal.draft.v1:s1'
  storage.setItem(key, '旧的')
  expect(kept.size).toBe(1)
  full = true; storage.setItem(key, '新的')
  expect(kept.size).toBe(0)
  expect(storage.getItem(key)).toBe('新的')
})
