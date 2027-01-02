import { useSyncExternalStore } from 'react'
import { BackendError, type Backend, type CliSessionRowT } from '../backend/types'
import { uuid } from '../net/uuid'
import { nextSayView, type SayView } from '../view/terminal-say'
import { pairingGen } from './drafts'
import { bytesToBase64, uploadImages, type PickedImage } from './image-upload'

/**
 * 带图说的一句(2027-01-02):点了发送就从输入框搬到这里,每条终端会话最多一条,直到确实送到、或主人说不要了。
 * 放模块里不放页面里:传图要好一会儿,人多半会走开;搬走以后输入框是空的,回来也不会把同一句再发一遍,没送到的图也不会混进下一句。
 * 换电脑 / 解除配对(配对代变了)就不认;App 被系统清掉不留(同草稿里的图)。
 */
export type Outgoing = {
  key: string
  text: string
  images: readonly PickedImage[]
  /** 这条会话开在窗口里;发之前列表上那条 last_say */
  live: boolean
  prevId: string | null
  view: SayView
  /** 家里没收(没传上去 / 被拒)的错误码;null ⇒ 看 view。 */
  code: string | null
  sayId: string | null
  sentAt: number
}
type Say = Pick<Backend, 'uploadChunk' | 'uploadStatus' | 'cliSay'>
let all = new Map<string, Outgoing & { gen: number }>()
const listeners = new Set<() => void>()
const put = (sessionId: string, o: (Outgoing & { gen: number }) | null) => {
  if (o) all.set(sessionId, o); else all.delete(sessionId)
  for (const l of [...listeners]) l()
}
export const outgoing = (sessionId: string): Outgoing | null => { const o = all.get(sessionId); return o && o.gen === pairingGen() ? o : null }
export const dropOutgoing = (sessionId: string): void => { if (all.has(sessionId)) put(sessionId, null) }
export const clearOutgoing = (): void => { all = new Map() }
/** 还在路上:这时后一句不许说,免得抢到前面去。 */
export const onTheWay = (o: Outgoing | null): boolean => o?.view.kind === 'sending'

/** 开始送。同一条会话已经有一条 ⇒ 顶掉(重发)。每次都用新的编号从头传:上一次的那份电脑可能已经用掉了。 */
export async function sendOutgoing(backend: Say, sessionId: string, say: { text: string; images: readonly PickedImage[]; live: boolean; prevId: string | null }): Promise<void> {
  const images = say.images.map(i => ({ ...i, id: uuid() })), draftId = uuid(), key = uuid()
  const first = { ...say, key, images, view: { kind: 'sending' } as SayView, code: null, sayId: null, sentAt: Date.now(), gen: pairingGen() }
  put(sessionId, first)
  const change = (next: Partial<Outgoing>) => { const cur = all.get(sessionId); if (cur?.key === key && cur.gen === pairingGen()) put(sessionId, { ...cur, ...next }) }
  try {
    await uploadImages(backend, draftId, images, bytesToBase64)
    // 传图时换了电脑 / 主人不要了:这句就不说了
    if (outgoing(sessionId)?.key !== key) return
    const { sayId } = await backend.cliSay(sessionId, say.text, { draftId, attachmentIds: images.map(i => i.id) })
    change(sayId === null ? { view: nextSayView(null, { sayId, live: say.live, sentAt: 0, prevId: null }, undefined, 0) } : { sayId, sentAt: Date.now() })
  } catch (e) {
    const code = e instanceof BackendError ? e.code : 'unknown'
    // 说出去了没等到回音:可能已经送到(同 store.submit)
    change({ view: { kind: 'failed', error: '' }, code: code === 'timeout' ? 'uncertain' : code })
  }
}

/** 照会话行上的「最近一句」往前走一步。 */
export function advanceOutgoing(sessionId: string, last: CliSessionRowT['last_say'] | undefined, now: number): void {
  const o = all.get(sessionId)
  if (!o || o.gen !== pairingGen()) return
  const next = o.sayId === null ? o.view : nextSayView(o.view, o, last, now)
  // 别处又说了一句、盖掉了这句的结果:送没送到看不到。不当成送到了收走,图和字留着,等主人看过自己收
  const view: SayView = next.kind === 'superseded' ? { kind: 'unconfirmed' } : next
  if (view.kind !== o.view.kind) put(sessionId, { ...o, view })
}

const listen = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l) } }
export const useOutgoing = (sessionId: string): Outgoing | null =>
  useSyncExternalStore(listen, () => outgoing(sessionId), () => outgoing(sessionId))
const anyLeft = (): boolean => [...all.keys()].some(id => outgoing(id) !== null)
/** 还有没收掉的图文:它们只在内存里,这时重载界面就没了。 */
export const useOutgoingLeft = (): boolean => useSyncExternalStore(listen, anyLeft, anyLeft)
