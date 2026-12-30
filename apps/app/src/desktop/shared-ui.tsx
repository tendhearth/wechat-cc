// 桌面 App 里那份手机画面的入口(设计稿 docs/superpowers/specs/2026-12-25-one-interface-memory-first-design.md)。
// scripts/build-desktop-ui.ts 把它打成 apps/desktop/src/generated/shared-ui.js;桌面的 modules/shared-memory.js、shared-thread.js、shared-assignments.js 用到时才加载。
// 桌面只交进来几个取数的函数,这里不认识路由、令牌,也不知道后台在哪台电脑上。
import { flushSync } from 'react-dom'
import { Linking } from 'react-native'
import { render } from 'react-native-web'
import { BackendError, type Backend, type MemoryRetractionT, type MemoryVerdict, type MemoryViewT, type TopicDetailT, type TopicsListT } from '../backend/types'
import type { Lang } from '../i18n'
import { LangOverrideCtx } from '../i18n/useLang'
import { BackendCtx, type BackendContext } from '../state/backend-context'
import { makeStore } from '../state/store'
import type { MemoryPortraitViewT } from '@wechat-cc/protocol/desktop-api'
import type { CliHelperT } from '@wechat-cc/protocol/desktop-api'
import { Assignments, type AssignmentsFocus, type AssignmentsSource } from '../ui/Assignments'
import { Helpers, type HelpersOpen } from '../ui/Helpers'
import { MemoryPage, type OpenTopic } from './MemoryPage'
import { THREAD_CSS, ThreadBoundary, ThreadPage } from './ThreadPage'
import type { DesktopThreadSource, ThreadRow } from './thread-types'

export type DesktopMemorySource = {
  memory(): Promise<MemoryViewT>
  correct(id: string, verdict: MemoryVerdict, text?: string): Promise<{ undo: string | null }>
  retractions(): Promise<MemoryRetractionT[]>
  restore(key: string, o?: { undo?: boolean }): Promise<{ restored: string[]; note: string }>
  portrait(): Promise<MemoryPortraitViewT>
  updatePortrait(): Promise<unknown>
  topics(p: { view?: 'recent' | 'all'; limit?: number; cursor?: string }): Promise<TopicsListT>
  topicDetail(p: { id: string; section?: 'entries' | 'matters' | 'messages'; cursor?: string; limit?: number }): Promise<TopicDetailT>
  topicOpen(id: string, requestId: string): Promise<unknown>
  topicEdit(action: 'rename' | 'merge' | 'delete' | 'wrong' | 'unmerge' | 'moveFolder', body: Record<string, unknown>): Promise<unknown>
  /** 话题有动静就叫一次;回来的函数是不再听。 */
  watchTopics(changed: (snapshot: { revision: string }) => void): () => void
  openMatter(id: string): void
  locateMessage(id: string): void
  /** 失败时后台给的那个码(home_disconnected、not_found……)。 */
  codeOf(error: unknown): string
}

function boxIn(el: HTMLElement, css: string) {
  const shadow = el.shadowRoot ?? el.attachShadow({ mode: 'open' })
  const box = document.createElement('div')
  box.style.cssText = css
  shadow.appendChild(box)
  return { shadow, box }
}
/** react-native-web 一加载就往 <head> 塞一份样式,里面有对整个文档的重置(body 边距、搜索框的清除按钮)。shadow root 里有自己的一份,外面这份停用。 */
const quietDocument = () => { document.getElementById('react-native-stylesheet')?.setAttribute('media', 'not all') }

/**
 * 放进 el(要已经在文档里);refresh:又打开这一页时重读。
 * 画在 shadow root 里:桌面给 h1、按钮、输入框写的全局样式改不到它,它的样式也漏不出去。
 */
export function mountMemory(el: HTMLElement, source: DesktopMemorySource, lang: Lang = 'zh-Hans'): { refresh(): void; openTopic(id: string): void; unmount(): void } {
  const coded = async <T,>(run: () => Promise<T>): Promise<T> => {
    try { return await run() } catch (e) { throw new BackendError(source.codeOf(e)) }
  }
  const online = { state: 'online', lastSyncedAt: null, epoch: 0, topics: 'v1' } as const
  // 只给这一页用到的几样;别的方法没有 ⇒ 用错了当场抛,不会悄悄给假数据
  const backend = {
    mode: 'live',
    connection: () => online,
    onConnection(cb: (c: typeof online) => void) { cb(online); return () => {} },
    memory: () => coded(source.memory),
    correctMemory: (id: string, verdict: MemoryVerdict, text?: string) => coded(() => source.correct(id, verdict, text)),
    memoryRetractions: () => coded(source.retractions),
    restoreMemory: (key: string, o?: { undo?: boolean }) => coded(() => source.restore(key, o)),
    topics: (p: Parameters<Backend['topics']>[0]) => coded(() => source.topics(p)),
    topicDetail: (p: Parameters<Backend['topicDetail']>[0]) => coded(() => source.topicDetail(p)),
    topicOpen: (id: string, requestId: string) => coded(() => source.topicOpen(id, requestId)),
    topicEdit: (action: Parameters<Backend['topicEdit']>[0], input: Parameters<Backend['topicEdit']>[1]) => coded(() => source.topicEdit(action, input)),
    topicUnmerge: (id: number) => coded(() => source.topicEdit('unmerge', { id })),
    topicMoveFolder: (input: Parameters<Backend['topicMoveFolder']>[0]) => coded(() => source.topicEdit('moveFolder', input)),
    subscribe(name: string, cb: (data: unknown) => void) { return name === 'topics' ? source.watchTopics(cb) : () => {} },
  } as unknown as Backend
  const store = makeStore(backend, { lang })
  const portrait = () => coded(source.portrait), updatePortrait = () => coded(source.updatePortrait)
  const context: BackendContext = { inputScope: null, backend, store, resetDemo() {}, boundPairing: null, boundEpoch: 0 }
  const { box } = boxIn(el, 'display:flex;height:100%')
  const page = (openTopic: OpenTopic | null) => (
    <LangOverrideCtx.Provider value={lang}>
      <BackendCtx.Provider value={context}>
        <MemoryPage portrait={portrait} updatePortrait={updatePortrait} openMatter={source.openMatter} locateMessage={source.locateMessage} openTopic={openTopic} />
      </BackendCtx.Provider>
    </LangOverrideCtx.Provider>
  )
  const root = render(page(null), box)
  let seq = 0
  quietDocument()
  return { refresh: () => store.revalidateAll(), openTopic: id => root.render(page({ id, seq: ++seq })), unmount: () => { root.unmount(); box.remove() } }
}

/** 终端会话派出去的小助手。update:每次轮询把最新那份给它。 */
export function mountHelpers(el: HTMLElement, open: HelpersOpen, lang: Lang = 'zh-Hans'): { update(rows: readonly CliHelperT[]): void; unmount(): void } {
  const { box } = boxIn(el, 'width:100%')
  const page = (rows: readonly CliHelperT[]) => <LangOverrideCtx.Provider value={lang}><Helpers rows={rows} open={open} surface="desktop" /></LangOverrideCtx.Provider>
  const root = render(page([]), box)
  quietDocument()
  return { update: rows => root.render(page(rows)), unmount: () => { root.unmount(); box.remove() } }
}

/** 设置里的「谁来做」。refresh:又打开这一格时重读,可带上先展开哪一行。here:手上看这台自己。 */
export function mountAssignments(el: HTMLElement, source: AssignmentsSource, o: { lang?: Lang; here?: boolean; focus?: AssignmentsFocus } = {}): { refresh(focus?: AssignmentsFocus): void; unmount(): void } {
  const { box } = boxIn(el, 'width:100%')
  let seq = 0, focus = o.focus ? { row: o.focus } : undefined
  const page = () => <LangOverrideCtx.Provider value={o.lang ?? 'zh-Hans'}><Assignments source={source} surface="desktop" seq={seq} here={o.here ?? false} focus={focus} /></LangOverrideCtx.Provider>
  const root = render(page(), box)
  quietDocument()
  return { refresh: next => { seq++; if (next) focus = { row: next }; root.render(page()) }, unmount: () => { root.unmount(); box.remove() } }
}

/**
 * 对话那一段(只有消息,不管滚动)。update 是同步的:回来时已经画好,桌面接着算滚到哪。
 * rows:每条消息的元素(带 data-converse-message),桌面按它稳住正在读的位置、定位某一条。
 */
export function mountThread(el: HTMLElement, source: DesktopThreadSource, lang: Lang = 'zh-Hans'): {
  update(rows: readonly ThreadRow[]): void; rows(): HTMLElement[]; selecting(): boolean; unmount(): void
} {
  const { shadow, box } = boxIn(el, 'width:100%')
  // 指针悬停只有样式表写得出。用现造的样式表:桌面的 CSP 不许内联样式文本;<style> 在 el 还没进文档时没有 sheet(桌面就是先装好再放进去)。
  // 老系统的 WebKit 没有这个 ⇒ 时间和朗读一直显着,别的照常。
  if ('adoptedStyleSheets' in shadow) {
    const sheet = new CSSStyleSheet()
    THREAD_CSS.forEach((rule, i) => sheet.insertRule(rule, i))
    shadow.adoptedStyleSheets = [sheet]
  }
  Linking.openURL = async url => { source.openLink(url) }
  const page = (rows: readonly ThreadRow[]) => <ThreadBoundary onFail={source.failed}><ThreadPage rows={rows} lang={lang} on={source} /></ThreadBoundary>
  let root: ReturnType<typeof render>
  flushSync(() => { root = render(page([]), box) })
  quietDocument()
  return {
    update: rows => flushSync(() => root.render(page(rows))),
    rows: () => [...box.querySelectorAll<HTMLElement>('[data-converse-message]')],
    selecting: () => selectingIn(shadow),
    unmount: () => { root.unmount(); box.remove() },
  }
}

/** shadow root 里的选区,document.getSelection() 看不准:Chromium 问 shadow root 自己,WebKit 问 getComposedRanges。 */
function selectingIn(shadow: ShadowRoot): boolean {
  const own = (shadow as ShadowRoot & { getSelection?(): Selection | null }).getSelection?.()
  if (own) return !own.isCollapsed
  const all = document.getSelection() as (Selection & { getComposedRanges?(o: { shadowRoots: ShadowRoot[] }): StaticRange[] }) | null
  const range = all?.getComposedRanges?.({ shadowRoots: [shadow] })[0]
  return !!range && !range.collapsed && shadow.contains(range.startContainer)
}
