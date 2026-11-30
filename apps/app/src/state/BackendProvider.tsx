import { clearReferences } from './conversation-references'
import { appBuild } from '../net/build'
import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, type ReactNode } from 'react'
import { AppState } from 'react-native'
import type { Backend } from '../backend/types'
import type { Lang } from '../i18n'
import type { PairingRecord } from '../net/pairing'
import { rnSocket } from '../net/rn-connect'
import { clearDrafts, pairingScopeKey, setPairingScope } from './drafts'
import { makeStore, type Store } from './store'
import { backendFor, watchConnection, watchLaunch } from './wiring'
import { matterInputState } from './matter-inputs'

type Ctx = { inputScope: string | null; backend: Backend; store: Store; resetDemo(): void; boundPairing: PairingRecord | null; boundEpoch: number; isCurrent?(epoch: number): boolean }
const BackendCtx = createContext<Ctx | null>(null)

/** Offline review only: no pairing scope changes, input journal, storage, or live wiring. */
export function OfflineReviewProvider({ children, backend, lang }: { children: ReactNode; backend: Backend; lang: Lang }) {
  const value = useMemo<Ctx>(() => ({ inputScope: null, backend, store: makeStore(backend, { lang }), boundPairing: null, boundEpoch: 0, resetDemo() {} }), [backend, lang])
  useEffect(() => () => backend.dispose(), [backend])
  return <BackendCtx.Provider value={value}>{children}</BackendCtx.Provider>
}

const devLog = (l: string) => { if (__DEV__) console.log(`[live] ${l}`) } // 只有错误码与路由键,没有令牌

// 有配对记录 ⇒ 真连接后端;没有 ⇒ 演示后端。换配对(配上 / 解除)就整个换掉后端与 store。
// 演示后端不随语言重建(否则已批准的事项会复活);语言由每次读带上,换语言走 store.setLang。
export function BackendProvider({ children, backend: injected, backendFactory, lang, pairing, inputScope, pairingEpoch = 0, pairingTransition = false, onRevoked, onStale, bindStop, isCurrent }: {
  children: ReactNode; backend?: Backend; backendFactory?(record: PairingRecord, lang: Lang): Backend; lang: Lang; pairing: PairingRecord | null; inputScope?: string | null; pairingEpoch?: number; pairingTransition?: boolean; onRevoked(p: PairingRecord | null, epoch: number): void; onStale?(p: PairingRecord | null, epoch: number): void; bindStop?(stop: () => void): () => void; isCurrent?(epoch: number): boolean
}) {
  const stableEpoch = useRef(pairingEpoch)
  if (!pairingTransition) stableEpoch.current = pairingEpoch
  const epoch = stableEpoch.current
  const value = useMemo<Ctx>(() => {
    // 换配对 ⇒ 草稿 / 本机回执 / 已回复集合全清(复评:A 电脑的那句不能带到 B 上重试)。同步做,新后端的第一帧就干净。
    if (!bindStop) setPairingScope(inputScope === undefined ? pairingScopeKey(pairing) : inputScope ?? 'none')
    const supplied = injected ?? (pairing ? backendFactory?.(pairing, lang) : undefined)
    const { backend: b, demo } = backendFor(pairing, { lang, build: appBuild.value, open: rnSocket, log: devLog, deferStart: !!bindStop, ...(supplied ? { injected: supplied } : {}) })
    return { inputScope: inputScope === undefined ? pairingScopeKey(pairing) : inputScope, backend: b, store: makeStore(b, { lang }), boundPairing: pairing, boundEpoch: epoch, isCurrent, resetDemo: () => { clearReferences(b); clearDrafts(); void matterInputState.clear().catch(() => {}); demo?.reset() } }
    // lang 只用于初次创建;之后走 store.setLang
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [injected, backendFactory, pairing, epoch, isCurrent])

  useEffect(() => { value.store.setLang(lang) }, [value, lang])

  // 重连(epoch 前进)⇒ 全部查询重新验证;撤销 ⇒ 让会话清钥匙串(只一次)。
  const bind = useRef(bindStop)
  bind.current = bindStop
  const revoked = useRef(onRevoked)
  revoked.current = onRevoked
  const stale = useRef(onStale)
  stale.current = onStale
  useLayoutEffect(() => {
    let stopped = false
    const stopWatching = watchConnection(value.backend, value.store,
      () => { if (!stopped) revoked.current(value.boundPairing, value.boundEpoch) },
      () => { if (!stopped) (stale.current ?? revoked.current)(value.boundPairing, value.boundEpoch) })
    let epoch = -1
    const stopReconcile = value.backend.onConnection(c => {
      if (stopped || c.state !== 'online' || c.epoch === epoch) return
      epoch = c.epoch
      queueMicrotask(() => { if (!stopped) void matterInputState.reconcile(value.backend) })
    })
    const stopLaunch = pairing && value.backend.mode === 'live'
      ? watchLaunch(value.backend, pairing.deviceId, () => { if (!stopped) (stale.current ?? revoked.current)(value.boundPairing, value.boundEpoch) })
      : undefined
    const stop = () => {
      if (stopped) return
      stopped = true
      stopWatching(); stopReconcile(); stopLaunch?.()
      value.backend.dispose()
    }
    const unbind = bind.current?.(stop)
    return () => { unbind?.(); stop() }
  }, [value, pairing])
  useLayoutEffect(() => { value.backend.setActive(!pairingTransition && (!bind.current || AppState.currentState !== 'background')) }, [value, pairingTransition])
  // 回到前台立刻新握手(iOS 在后台会掐 socket,别等协议客户端的退避);进后台就关。
  useEffect(() => {
    const sub = AppState.addEventListener('change', s => {
      if (s === 'active') value.backend.setActive(!pairingTransition)
      else if (s === 'background') value.backend.setActive(false)
    })
    return () => sub.remove()
  }, [value, pairingTransition])

  return <BackendCtx.Provider value={value}>{children}</BackendCtx.Provider>
}

export function useBackendCtx(): Ctx {
  const c = useContext(BackendCtx)
  if (!c) throw new Error('BackendProvider missing')
  return c
}
