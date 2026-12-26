// 桌面 App 里那份手机画面的入口(设计稿 docs/superpowers/specs/2026-12-25-one-interface-memory-first-design.md)。
// scripts/build-desktop-ui.ts 把它打成 apps/desktop/src/generated/shared-ui.js;桌面的 modules/shared-memory.js、shared-thread.js 用到时才加载。
// 桌面只交进来几个取数的函数,这里不认识路由、令牌,也不知道后台在哪台电脑上。
import { flushSync } from 'react-dom'
import { Linking } from 'react-native'
import { render } from 'react-native-web'
import { BackendError, type Backend, type MemoryRetractionT, type MemoryVerdict, type MemoryViewT } from '../backend/types'
import type { Lang } from '../i18n'
import { LangOverrideCtx } from '../i18n/useLang'
import { BackendCtx, type BackendContext } from '../state/backend-context'
import { makeStore } from '../state/store'
import { MemoryPage } from './MemoryPage'
import { ThreadBoundary, ThreadPage } from './ThreadPage'
import type { DesktopThreadSource, ThreadRow } from './thread-types'

export type DesktopMemorySource = {
  memory(): Promise<MemoryViewT>
  correct(id: string, verdict: MemoryVerdict, text?: string): Promise<{ undo: string | null }>
  retractions(): Promise<MemoryRetractionT[]>
  restore(key: string, o?: { undo?: boolean }): Promise<{ restored: string[]; note: string }>
  portrait(): Promise<string | null>
  /** 失败时后台给的那个码(home_disconnected、not_found……)。 */
  codeOf(error: unknown): string
  openOldPage(): void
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
export function mountMemory(el: HTMLElement, source: DesktopMemorySource, lang: Lang = 'zh-Hans'): { refresh(): void; unmount(): void } {
  const coded = async <T,>(run: () => Promise<T>): Promise<T> => {
    try { return await run() } catch (e) { throw new BackendError(source.codeOf(e)) }
  }
  const online = { state: 'online', lastSyncedAt: null, epoch: 0 } as const
  // 只给这一页用到的几样;别的方法没有 ⇒ 用错了当场抛,不会悄悄给假数据
  const backend = {
    mode: 'live',
    connection: () => online,
    onConnection(cb: (c: typeof online) => void) { cb(online); return () => {} },
    memory: () => coded(source.memory),
    correctMemory: (id: string, verdict: MemoryVerdict, text?: string) => coded(() => source.correct(id, verdict, text)),
    memoryRetractions: () => coded(source.retractions),
    restoreMemory: (key: string, o?: { undo?: boolean }) => coded(() => source.restore(key, o)),
  } as Partial<Backend> as Backend
  const store = makeStore(backend, { lang })
  const context: BackendContext = { inputScope: null, backend, store, resetDemo() {}, boundPairing: null, boundEpoch: 0 }
  const { box } = boxIn(el, 'display:flex;height:100%')
  const root = render(
    <LangOverrideCtx.Provider value={lang}>
      <BackendCtx.Provider value={context}>
        <MemoryPage portrait={() => coded(source.portrait)} onOldPage={source.openOldPage} />
      </BackendCtx.Provider>
    </LangOverrideCtx.Provider>,
    box,
  )
  quietDocument()
  return { refresh: () => store.revalidateAll(), unmount: () => { root.unmount(); box.remove() } }
}

/**
 * 对话那一段(只有消息,不管滚动)。update 是同步的:回来时已经画好,桌面接着算滚到哪。
 * rows:每条消息的元素(带 data-converse-message),桌面按它稳住正在读的位置、定位某一条。
 */
export function mountThread(el: HTMLElement, source: DesktopThreadSource, lang: Lang = 'zh-Hans'): {
  update(rows: readonly ThreadRow[]): void; rows(): HTMLElement[]; selecting(): boolean; unmount(): void
} {
  const { shadow, box } = boxIn(el, 'width:100%')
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
