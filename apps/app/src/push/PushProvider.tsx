import { makeLiveBackend } from '../backend/live'
import { BackendError } from '../backend/types'
import { sameCredential } from '../net/computer-pairings'
import { computerPairings } from '../net/secure-store'
import { rnSocket } from '../net/rn-connect'
import { appBuild } from '../net/build'
import { syncComputerPush } from './computer-register'
import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import * as Notifications from 'expo-notifications'
import { AppState, Platform } from 'react-native'
import { useLang } from '../i18n/useLang'
import { useBackendCtx } from '../state/BackendProvider'
import { useConnection } from '../state/hooks'
import { useSession } from '../state/session'
import { leftoverPushKey, stillClearPushKey } from '../state/session-store'
import { apnsEnv, nativeToken, openSystemSettings, perms, prepareChannels, pushKeys, computerPushKeys, registerCategories, retryRetiredPush } from './native'
import { makePushRunner, makeTokenWatch, syncPush, type PushStatus } from './register'

type PushCtx = { status: PushStatus; openSettings(): void; sendTest(): Promise<{ ok: boolean; code: string }> }
const Ctx = createContext<PushCtx | null>(null)
const devLog = (l: string) => { if (__DEV__) console.log(`[push] ${l}`) } // 只有步骤名与错误码 / 类名
const errName = (e: unknown) => (e instanceof Error ? e.name : 'unknown')

/**
 * 推送登记的生命周期(spec §7「token 生命周期」):每条连接上线一次 / 回前台 / token 刷新都同步(调度见 register.ts
 * nextSyncAction + makePushRunner:单飞、接住异常、同一连接不重复 POST)。
 * 撤销与解除配对由会话的 clearStored 清密钥并注销;这里在撤销后 / 冷启动没配对时,等正在跑的同步停下再清一遍
 * (防 syncPush 刚被清掉又写回)。安卓的 token 监听不一定触发(我们自己的消息服务收 onNewToken 不上报),
 * 靠上线 / 回前台时重拿 token 比指纹发现变化。
 */
export function PushProvider({ children }: { children: ReactNode }) {
  const session = useSession()
  if (session.offlineFixture) return <Ctx.Provider value={{ status: 'idle', openSettings: () => {}, sendTest: async () => ({ ok: false, code: 'demo' }) }}>{children}</Ctx.Provider>
  if (session.multiComputer) return <ComputerPushProvider>{children}</ComputerPushProvider>
  return <LegacyPushProvider>{children}</LegacyPushProvider>
}

function LegacyPushProvider({ children }: { children: ReactNode }) {
  const { backend } = useBackendCtx()
  const session = useSession()
  const lang = useLang()
  const conn = useConnection()
  const [status, setStatus] = useState<PushStatus>('idle')
  const pairing = session.pairing
  const live = backend.mode === 'live' && pairing !== null
  const revoked = conn.state === 'revoked'

  const latest = useRef({ live, conn, pairing, backend, langOverride: session.langOverride, lang })
  latest.current = { live, conn, pairing, backend, langOverride: session.langOverride, lang }
  /** 推送密钥的写(ensure)在飞时,清之前先等它。 */
  const keyWrite = useRef<Promise<unknown>>(Promise.resolve())
  /** 自己拿 token 也会触发 token 监听(见 makeTokenWatch):只有真变了才算刷新。 */
  const tokens = useRef(makeTokenWatch()).current

  const runner = useMemo(() => makePushRunner({
    ctx: () => ({ live: latest.current.live, conn: latest.current.conn.state, epoch: latest.current.conn.epoch }),
    sync: force => {
      const L = latest.current
      if (!L.pairing) return Promise.resolve<PushStatus>('idle')
      const b = L.backend
      return syncPush({
        os: Platform.OS === 'ios' ? 'ios' : 'android', apnsEnv, deviceId: L.pairing.deviceId, deviceToken: L.pairing.deviceToken,
        lang: L.langOverride, keys: pushKeys, permission: perms.get, requestPermission: perms.request,
        prepare: () => prepareChannels(latest.current.lang), nativeToken: () => nativeToken().then(t => { tokens.note(t); return t }), register: (p, tok) => b.registerPush(p, tok),
        now: Date.now, log: devLog,
      }, { force })
    },
    recheck: perms.get,
    onStatus: setStatus,
    log: devLog,
  }), [])

  // 记下调用时的配对(撤销)或 null(没配对);等停下后若这期间重新配对了就不清(stillClearPushKey)。
  const clearAfterIdle = () => {
    const captured = latest.current.pairing
    void Promise.all([runner.idle(), keyWrite.current]).then(() => {
      const L = latest.current
      if (!stillClearPushKey(captured, { pairing: L.pairing, revoked: L.conn.state === 'revoked' })) return
      return pushKeys.clear().catch(e => devLog(`pushClear failed (${errName(e)})`))
    })
  }

  useEffect(() => { void registerCategories().catch(e => devLog(`categories failed (${errName(e)})`)) }, [])
  // 换配对 / 换后端 ⇒ 调度从头来(正在跑的那次结果作废)。要排在「上线」那条 effect 前面。
  useEffect(() => { runner.reset() }, [runner, pairing, backend])
  // 冷启动 / 解除配对后:没配对却可能还留着推送密钥(上次清失败、老版本升级)⇒ 清。
  useEffect(() => { if (leftoverPushKey(session.ready, pairing)) clearAfterIdle() }, [session.ready, pairing]) // eslint-disable-line react-hooks/exhaustive-deps
  // 被撤销:会话已清过一次;等在飞的同步 / 写停下再清一遍,状态回 idle(设置页不再显示「已开启」)。
  useEffect(() => { if (revoked) { runner.reset(); clearAfterIdle() } }, [revoked]) // eslint-disable-line react-hooks/exhaustive-deps
  // 配对了就先把密钥存好(离线也存):之后到的推送扩展照样能解。语言覆盖变了也更新记录。撤销后不写(裁决 C4)。
  useEffect(() => {
    if (!live || revoked || !pairing) return
    keyWrite.current = pushKeys.ensure(pairing.deviceToken, session.langOverride).catch(e => devLog(`pushEnsure failed (${errName(e)})`))
  }, [live, revoked, pairing, session.langOverride])

  useEffect(() => { void runner.trigger('online') }, [runner, live, conn.state, conn.epoch])
  useEffect(() => {
    const sub = AppState.addEventListener('change', state => {
      if (state !== 'active') return
      void retryRetiredPush()
      const L = latest.current
      if (!L.pairing || L.conn.state === 'revoked') clearAfterIdle()
      else if (L.live) keyWrite.current = pushKeys.ensure(L.pairing.deviceToken, L.langOverride)
        .catch(e => devLog(`pushEnsure failed (${errName(e)})`))
      void runner.trigger('foreground')
    })
    return () => sub.remove()
  }, [runner])
  useEffect(() => {
    const sub = Notifications.addPushTokenListener(t => { if (tokens.changed(t?.data)) void runner.trigger('token') })
    return () => sub.remove()
  }, [runner, tokens])

  const value = useMemo<PushCtx>(() => ({
    status,
    openSettings: openSystemSettings,
    sendTest: () => backend.testPush(),
  }), [status, backend])
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>
}

function ComputerPushProvider({ children }: { children: ReactNode }) {
  const { backend } = useBackendCtx()
  const session = useSession()
  const lang = useLang()
  const conn = useConnection()
  const [statuses, setStatuses] = useState(new Map<string, PushStatus>())
  const latest = useRef({ session, lang })
  latest.current = { session, lang }
  const tokens = useRef(makeTokenWatch()).current
  const sync = useMemo(() => {
    let controller: AbortController | undefined
    let pending = false
    let foreground = AppState.currentState !== 'background'
    const trigger = () => {
      const catalog = computerPairings
      if (!catalog || !foreground) return
      if (controller) { pending = true; return }
      const at = new AbortController()
      controller = at
      const { session: owner, lang: preferred } = latest.current
      const read = () => catalog.load().then(s => s.computers)
      const run = async () => {
        await retryRetiredPush()
        await computerPushKeys.ensure(read, owner.langOverride)
        if (at.signal.aborted) return
        const records = await read()
        if (!records.length) { setStatuses(new Map()); return }
        const result = await syncComputerPush(records, {
          os: Platform.OS === 'ios' ? 'ios' : 'android', apnsEnv, lang: owner.langOverride,
          permission: perms.get, requestPermission: perms.request, prepare: () => prepareChannels(preferred),
          nativeToken: () => nativeToken().then(token => { tokens.note(token); return token }),
          now: Date.now, log: devLog,
        }, p => {
          const stillPaired = async () => (await read()).some(record => sameCredential(record, p))
          return {
            keys: computerPushKeys.registration(p, stillPaired),
            register: async (platform, token) => {
              if (at.signal.aborted || !await stillPaired() || at.signal.aborted) throw new BackendError('offline')
              const short = makeLiveBackend({
                open: () => rnSocket(p.relayUrl), token: p.deviceToken, build: appBuild.value,
                clientOpts: { handshakeTimeoutMs: 4000, requestDeadlineMs: 5000, requestTimeoutMs: 4000 },
              })
              const stop = () => short.dispose()
              at.signal.addEventListener('abort', stop, { once: true })
              short.setActive(true)
              try { await short.registerPush(platform, token) }
              catch (e) {
                if (!at.signal.aborted && e instanceof BackendError && e.code === 'revoked') latest.current.session.dropStoredPairing(p)
                throw e
              } finally { at.signal.removeEventListener('abort', stop); stop() }
            },
          }
        }, at.signal)
        if (!at.signal.aborted) setStatuses(result)
      }
      void run().catch(e => devLog(`computerPush failed (${errName(e)})`)).finally(() => {
        controller = undefined
        if (pending) { pending = false; trigger() }
      })
    }
    return {
      trigger,
      setForeground(active: boolean) {
        foreground = active
        if (active) trigger()
        else { pending = false; controller?.abort() }
      },
    }
  }, [tokens])

  useEffect(() => { void registerCategories().catch(e => devLog(`categories failed (${errName(e)})`)) }, [])
  useEffect(() => {
    sync.setForeground(AppState.currentState !== 'background')
    const sub = AppState.addEventListener('change', state => sync.setForeground(state === 'active'))
    const listener = Notifications.addPushTokenListener(t => { if (tokens.changed(t?.data)) sync.trigger() })
    return () => { sub.remove(); listener.remove(); sync.setForeground(false) }
  }, [sync, tokens])
  useEffect(() => { sync.trigger() }, [sync, session.computers, session.langOverride, conn.state === 'online', conn.epoch])
  const status = session.pairing ? statuses.get(session.pairing.daemonId) ?? 'idle' : 'idle'
  return <Ctx.Provider value={{ status, openSettings: openSystemSettings, sendTest: () => backend.testPush() }}>{children}</Ctx.Provider>
}

export function usePush(): PushCtx {
  const c = useContext(Ctx)
  if (!c) throw new Error('PushProvider missing')
  return c
}
