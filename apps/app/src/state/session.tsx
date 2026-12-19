import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { Lang } from '../i18n'
import { LangOverrideCtx } from '../i18n/useLang'
import type { CredentialStore } from '../net/credentials'
import { MAX_COMPUTERS, PairingCommitUncertain, sameCredential, type ComputerPairing, type ComputerPairings, type PairingSnapshot } from '../net/computer-pairings'
import { PairingChangedBeforeSave, type PairingRecord } from '../net/pairing'
import { clearStored, clearStoredIfRevoked, devLog, loadSession, quietly } from './session-store'
import { matterInputState } from './matter-inputs'
import { inputPairingScope, type InputJournal } from './input-journal'
import { discardPairingDrafts, invalidateDraftCallbacks, pairingScopeKey, setPairingScope } from './drafts'

// 会话:配对记录与语言偏好落钥匙串;「已看过欢迎页」= 已配对,或这次打开点过「先看看」。
type Session = {
  ready: boolean
  loadError: boolean
  retryLoad(): void
  pairingEpoch: number
  pairingTransition: boolean
  inputScope: string | null
  pairing: ComputerPairing | null
  computers: readonly ComputerPairing[]
  multiComputer: boolean
  offlineFixture: boolean
  selectComputer(id: string): Promise<boolean>
  canPair(id: string): boolean
  isCurrent(epoch: number): boolean
  bindStop(stop: () => void): () => void
  setPaired(r: PairingRecord, epoch?: number, stillCurrent?: () => boolean): Promise<void>
  hasStoredCredential(r: PairingRecord): Promise<boolean>
  /** 被电脑撤销:只清钥匙串(配对记录 + 推送密钥);内存里的配对留着,后端停在 revoked,页面显示最后同步的内容 + 重新配对。 */
  dropStoredPairing(captured?: PairingRecord | null, epoch?: number): void
  /** 用户解除配对:钥匙串(配对记录 + 推送密钥)与内存都清,回欢迎页。 */
  forgetPairing(captured?: PairingRecord | null, onRemoved?: () => void): Promise<void>
  /** 启动核验发现配对已失效(恢复回来的旧记录,D8):清钥匙串与内存,回欢迎页并说明。 */
  forgetStale(captured?: PairingRecord | null, epoch?: number): void
  staleNotice: boolean
  seenWelcome: boolean
  markWelcomeSeen(): void
  setSeenWelcome(v: boolean): void
  langOverride: Lang | null
  setLangOverride(l: Lang | null): void
}

const SessionCtx = createContext<Session | null>(null)

/** push:撤销 / 解除配对时一起清推送密钥(并注销本机推送)的那一方;失败只记一行,不连累配对的清除。 */
export function SessionProvider({ children, store, push, inputs, multi, onRemove, onRetired, offlineFixture = false }: { children: ReactNode; store: CredentialStore; push: { clear(): Promise<void> }; inputs?: InputJournal; multi?: ComputerPairings; offlineFixture?: boolean; onRemove?(scope: string): Promise<void>; onRetired?(): void }) {
  const [ready, setReady] = useState(false)
  const [computers, setComputers] = useState<readonly ComputerPairing[]>([])
  const listed = useRef<readonly ComputerPairing[]>([])
  const stopBackend = useRef<(() => void) | undefined>(undefined)
  const blockedEpoch = useRef(false)
  const [pairing, setPairing] = useState<ComputerPairing | null>(null)
  const [staleNotice, setStale] = useState(false)
  const [seenWelcome, setSeen] = useState(false)
  const [langOverride, setLang] = useState<Lang | null>(null)
  const [inputScope, setInputScope] = useState<string | null>(null)
  const [loadError, setLoadError] = useState(false)
  const [loadAttempt, setLoadAttempt] = useState(0)
  const [pairingEpoch, setEpoch] = useState(0)
  const [pairingTransition, setTransition] = useState(false)
  const operation = useRef(0)
  const intendedPairing = useRef<ComputerPairing | null>(null)
  const credentialTail = useRef<Promise<unknown>>(Promise.resolve())
  const serialize = <T,>(fn: () => Promise<T>): Promise<T> => {
    const next = credentialTail.current.then(fn, fn); credentialTail.current = next.catch(() => {}); return next
  }
  useEffect(() => {
    let alive = true
    const at = ++operation.current
    if (inputs) matterInputState.configure(inputs)
    // 配对读取失败与确定未配对分开;临时不可读时不清日志,等待显式重读。
    const source: CredentialStore = multi ? { ...store, load: async () => {
      const snapshot = await multi.load()
      if (alive && operation.current === at) { listed.current = snapshot.computers; setComputers(snapshot.computers) }
      return snapshot.active
    } } : store
    void loadSession(source).then(async ({ pairing: p, lang, pairingReadFailed }) => {
      if (!alive || operation.current !== at) return
      if (pairingReadFailed) { setLang(lang); setLoadError(true); return }
      intendedPairing.current = p
      // Restoring the Keychain journal finishes before routes mount. Failure is visible and sends stay locked.
      try { await matterInputState.activate(p) } catch { /* recovery state supplies the notice/retry */ }
      if (!alive || operation.current !== at) return
      const scope = matterInputState.recovery().scope
      setInputScope(scope); setPairingScope(scope ?? (multi ? pairingScopeKey(p) : 'none'), !!multi)
      blockedEpoch.current = false
      setPairing(p); setSeen(p !== null); setLang(lang); setEpoch(at); setLoadError(false); setReady(true)
    })
    return () => { alive = false }
  }, [store, inputs, loadAttempt, multi])
  const publishComputers = (next: PairingSnapshot) => {
    listed.current = next.computers
    setComputers(next.computers)
  }
  const removeLocal = async (record: PairingRecord, scope: string) => {
    discardPairingDrafts(scope)
    await matterInputState.settled()
    if (listed.current.some(p => sameCredential(p, record))) return
    quietly(Promise.resolve(inputs?.remove?.(scope)), 'removeInputs')
    quietly(Promise.resolve(onRemove?.(scope)), 'removeNotebook')
  }
  const scopeFor = (record: PairingRecord) => inputs ? inputPairingScope(record, inputs.hash) : Promise.resolve(pairingScopeKey(record))
  const transition = async (change: () => Promise<PairingSnapshot | null>, remove?: PairingRecord) => {
    if (blockedEpoch.current) throw new PairingCommitUncertain()
    const old = intendedPairing.current
    const at = ++operation.current
    blockedEpoch.current = true
    invalidateDraftCallbacks()
    matterInputState.suspend()
    stopBackend.current?.()
    setTransition(true)
    let next: PairingSnapshot | null = null
    let uncertain = false
    try {
      next = await change()
      if (next && remove && !next.computers.some(p => sameCredential(p, remove))) onRetired?.()
      return next !== null
    } catch (error) {
      if (error instanceof PairingCommitUncertain) {
        uncertain = true
        setReady(false)
        setLoadError(true)
        setTransition(false)
      }
      throw error
    } finally {
      if (uncertain) {
        intendedPairing.current = null
      } else {
        const active = next ? next.active : old
        intendedPairing.current = active
        try { await matterInputState.activate(active) } catch { /* The input recovery UI supplies retry. */ }
        if (operation.current === at) {
          const scope = matterInputState.recovery().scope
          setPairingScope(scope ?? pairingScopeKey(active), true)
          if (next) {
            publishComputers(next)
            setSeen(active !== null)
            setStale(false)
          }
          setInputScope(scope)
          setPairing(active)
          setEpoch(at)
          blockedEpoch.current = false
          setTransition(false)
        }
        if (remove && next && !next.computers.some(p => sameCredential(p, remove))) {
          quietly(scopeFor(remove).then(key => removeLocal(remove, key)), 'removePairingData')
        }
      }
    }
  }
  const removeComputer = (captured: PairingRecord, onRemoved?: () => void) => serialize(async () => {
    if (blockedEpoch.current || !listed.current.some(p => sameCredential(p, captured))) return false
    const active = intendedPairing.current
    let next: PairingSnapshot | null
    try { next = await multi!.remove(captured) } catch (error) {
      if (error instanceof PairingCommitUncertain) {
        blockedEpoch.current = true
        invalidateDraftCallbacks()
        matterInputState.suspend()
        stopBackend.current?.()
        setReady(false)
        setLoadError(true)
      }
      throw error
    }
    if (!next) return false
    onRemoved?.()
    if (active && sameCredential(active, captured)) {
      const removed = next
      return transition(async () => removed, captured)
    }
    onRetired?.()
    publishComputers(next)
    quietly(scopeFor(captured).then(key => removeLocal(captured, key)), 'removePairingData')
    return true
  })
  // 收到「电脑不认这台手机」(明文 auth_failed,中继转来、没法验真)⇒ 不删这台电脑的配对和草稿:
  // 可能是假的或一时的(换主脑时两台用同一个中继身份、另一台不认这条令牌)。页面照样显示「重新连接」,
  // 下次打开再试;真被撤了,主人重新配对会换掉它,或者自己移除。12-19 评审:原来一收到就删,手机静静断开。
  const revokedComputer = (_captured: PairingRecord) => devLog('revoked: kept this computer and its drafts until the owner re-pairs or removes it')
  const isCurrent = useCallback((epoch: number) => !blockedEpoch.current && operation.current === epoch, [])
  const value = useMemo<Session>(() => ({
    ready, pairing, inputScope, loadError, pairingEpoch, pairingTransition,
    computers, multiComputer: !!multi, offlineFixture, isCurrent,
    bindStop(stop) { stopBackend.current = stop; return () => { if (stopBackend.current === stop) stopBackend.current = undefined } },
    canPair: id => !multi || listed.current.length < MAX_COMPUTERS || listed.current.some(p => p.daemonId === id),
    async selectComputer(id) {
      if (!multi) return false
      return serialize(() => {
        if (blockedEpoch.current || !listed.current.some(p => p.daemonId === id)) return Promise.resolve(false)
        if (intendedPairing.current?.daemonId === id) return Promise.resolve(true)
        return transition(() => multi.select(id))
      })
    },
    retryLoad() { operation.current++; matterInputState.suspend(); setReady(false); setLoadError(false); setLoadAttempt(n => n + 1) },
    async hasStoredCredential(r) {
      if (multi) return multi.hasCredential(r)
      const stored = await store.load()
      return stored !== null && sameCredential(stored, r)
    },
    async setPaired(r, epoch, stillCurrent) {
      if (multi) {
        const at = epoch ?? operation.current
        await serialize(async () => {
          if (!isCurrent(at)) throw new PairingChangedBeforeSave()
          const previous = listed.current.find(p => p.daemonId === r.daemonId)
          if (stillCurrent && (!stillCurrent() || (previous && !sameCredential(previous, r)))) {
            throw new Error('pairing_changed')
          }
          await transition(() => multi.save(r, stillCurrent), previous)
        })
        return
      }
      const previous = intendedPairing.current
      const at = ++operation.current
      // All callbacks from the previous backend become invalid before the first credential await.
      intendedPairing.current = r; setTransition(true)
      matterInputState.suspend()
      try {
        await serialize(async () => { if (operation.current !== at) throw new PairingChangedBeforeSave(); await store.save(r) })
      } catch (e) {
        if (operation.current === at) {
          intendedPairing.current = previous
          try { await matterInputState.activate(previous) } catch {}
          if (operation.current === at) { setInputScope(matterInputState.recovery().scope); setEpoch(at); setTransition(false) }
        }
        throw e
      }
      if (operation.current !== at) throw new Error('pairing_changed')
      const reset = matterInputState.activate(r, false)
      try { await reset } catch (e) {
        if (e instanceof Error && e.message === 'input_scope') {
          if (operation.current === at) { setEpoch(at); setTransition(false) }
          throw e
        }
        // Credentials succeeded, but journal cleanup may still need an explicit retry.
      }
      if (operation.current !== at) throw new Error('pairing_changed')
      const scope = matterInputState.recovery().scope
      if (!scope && matterInputState.recovery().phase === 'ready') throw new Error('input_scope')
      setPairingScope(scope ?? 'none'); setInputScope(scope); setPairing(r); setSeen(true); setStale(false); setEpoch(at); setTransition(false)
    },
    dropStoredPairing(captured = intendedPairing.current, epoch = operation.current) {
      if (multi) { if (captured) revokedComputer(captured); return }
      if (captured !== intendedPairing.current || epoch !== operation.current || pairingTransition) return
      ++operation.current
      setPairingScope('revoked'); setInputScope(null)
      // 钥匙串里的配对和没发出去的草稿都留着(见上面 revokedComputer):下次打开 App 会再连一次。
    },
    async forgetPairing(captured = intendedPairing.current, onRemoved) {
      if (multi) {
        if (!captured || !await removeComputer(captured, onRemoved)) throw new Error('pairing_changed')
        return
      }
      const at = ++operation.current; intendedPairing.current = null
      setPairingScope('none'); setInputScope(null)
      const cleared = Promise.allSettled([matterInputState.clear(), serialize(async () => { if (operation.current === at) await clearStored(store, push) })])
      setPairing(null); setSeen(false); setEpoch(at); setTransition(false)
      const results = await cleared
      if (results.some(r => r.status === 'rejected')) throw new Error('input_storage')
    },
    forgetStale(captured = intendedPairing.current, epoch = operation.current) {
      if (multi) { if (captured) revokedComputer(captured); return }
      if (captured !== intendedPairing.current || epoch !== operation.current || pairingTransition) return
      const at = ++operation.current; intendedPairing.current = null
      setPairingScope('none'); setInputScope(null)
      quietly(serialize(async () => { if (operation.current === at && await clearStoredIfRevoked(store, push, captured) === 'cleared') await matterInputState.clear() }), 'clear')
      setPairing(null); setSeen(false); setStale(true); setEpoch(at); setTransition(false)
    },
    staleNotice,
    seenWelcome, markWelcomeSeen: () => { setSeen(true); setStale(false) }, setSeenWelcome: setSeen,
    langOverride,
    setLangOverride(l) { setLang(l); quietly(store.savePrefs({ lang: l }), 'savePrefs') },
  }), [ready, pairing, inputScope, loadError, pairingEpoch, pairingTransition, staleNotice, seenWelcome, langOverride, store, push, multi, computers, inputs, onRemove, onRetired, offlineFixture, isCurrent])
  return (
    <SessionCtx.Provider value={value}>
      <LangOverrideCtx.Provider value={langOverride}>{children}</LangOverrideCtx.Provider>
    </SessionCtx.Provider>
  )
}

export const useOptionalSession = () => useContext(SessionCtx)

export function useSession(): Session {
  const s = useOptionalSession()
  if (!s) throw new Error('SessionProvider missing')
  return s
}
