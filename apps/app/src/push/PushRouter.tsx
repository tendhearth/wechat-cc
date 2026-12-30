import { ACCOUNT_ENABLED } from '../account/native'
import { authenticateStoredDelivery, deliveryHref, notificationDeliveryId } from './delivery'
import { readNativeDelivery } from './native'
import { computerNotification } from './computer-target'
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { useRouter } from 'expo-router'
import * as Notifications from 'expo-notifications'
import { Platform } from 'react-native'
import { derivePushKey } from '@wechat-cc/protocol'
import { t } from '../i18n'
import { useLang } from '../i18n/useLang'
import { useSession } from '../state/session'
import { PushBanner } from '../ui/PushBanner'
import { bannerFrom, type Banner } from './banner'
import { devPushToken, fallbackPushToken } from './dev-token'
import { bannerKey, makeSeenOnce, notificationTimeMs, tapKey } from './open'
import { pushOpenHref } from './route'
import { targetFromNotification } from './target'
import { useClearSeen } from './useClearSeen'

/**
 * iOS:点通知(冷启动 / 后台 / 前台)⇒ 中转页;app 在前台收到通知 ⇒ 自己的横幅。
 * 安卓:expo 的 JS 通知监听对我们自己的消息服务发的通知不触发 —— 点击只走 Kotlin 发的 tendhearth://push-open 深链
 * (+native-intent 洗过再进中转页),安卓没有 app 内横幅。
 * 多电脑通知点击只交送达记录 id。单电脑与前台横幅可用通知送达时刻兜底解密(Notification.date 在 iOS 是秒)。
 * 没配对时(演示),开发构建里用 /dev-push-key 记下的合成开发令牌兜底(dev-token.ts,只为模拟器验证;发布构建不用)。
 * 单电脑按通知 identifier 与送达时刻去重。多电脑按认证电脑、凭证和密文身份去重。
 */
export function PushRouter() {
  const router = useRouter()
  useClearSeen()
  const lang = useLang()
  const { pairing, computers, multiComputer, pairingEpoch, isCurrent } = useSession()
  const last = Notifications.useLastNotificationResponse()
  const taps = useRef(makeSeenOnce())
  const previousResponse = useRef<typeof last>(null)
  const banners = useRef(makeSeenOnce())
  const [banner, setBanner] = useState<(Banner & { deliveryId?: string }) | null>(null)
  const devTok = useSyncExternalStore(devPushToken.subscribe, devPushToken.get)
  const key = useMemo(() => {
    const tok = fallbackPushToken(pairing?.deviceToken, devTok, __DEV__)
    return tok ? derivePushKey(tok) : null
  }, [pairing, devTok])
  const os = Platform.OS === 'ios' ? 'ios' : 'android'

  useEffect(() => {
    if (!last || previousResponse.current === last || last.actionIdentifier !== Notifications.DEFAULT_ACTION_IDENTIFIER) return
    previousResponse.current = last
    const id = notificationDeliveryId(last.notification)
    if (multiComputer && (id || computers.length || !key)) {
      setBanner(null)
      router.push(id ? deliveryHref(id) : '/')
      return
    }
    const now = notificationTimeMs(last.notification.date, os)
    const target = targetFromNotification(last.notification, key ? { key, now } : undefined)
    if (!taps.current.first(tapKey(last.notification, os))) return
    setBanner(null)
    router.push(target ? pushOpenHref(target) : '/')
  }, [last, key, router, os, computers, multiComputer])

  useEffect(() => {
    if (os !== 'ios') return   // 安卓没有 app 内横幅:前台也由 Kotlin 发系统通知
    let alive = true
    const sub = Notifications.addNotificationReceivedListener(n => {
      if (multiComputer && !isCurrent(pairingEpoch)) return
      const now = notificationTimeMs(n.date, os)
      const id = notificationDeliveryId(n)
      if (multiComputer && (id || computers.length || !key)) {
        void (async () => {
          const record = id ? await readNativeDelivery(id) : null
          if (!alive || !isCurrent(pairingEpoch)) return
          const resolved = id
            ? record && authenticateStoredDelivery(computers, record, Date.now())
            : computerNotification(n, computers, now)
          if (resolved?.target?.kind === 'phone_join' && !ACCOUNT_ENABLED) return
          const identity = resolved?.target ? resolved.delivery : bannerKey(n, os)
          if (!banners.current.first(identity)) return
          setBanner(resolved?.target
            ? { title: Array.from(resolved.title).slice(0, 80).join(''), body: Array.from(resolved.body).slice(0, 240).join(''),
                target: id ? resolved.target : null, ...(id ? { deliveryId: id } : {}) }
            : bannerFrom(null, lang))
        })()
        return
      }
      if (banners.current.first(bannerKey(n, os))) setBanner(bannerFrom(n, lang, key ? { key, now } : undefined))
    })
    return () => { alive = false; sub.remove() }
  }, [lang, key, os, computers, multiComputer, pairingEpoch, isCurrent])

  const close = useCallback(() => setBanner(null), [])
  if (!banner) return null
  return (
    <PushBanner banner={banner} openLabel={t(lang, 'push.bannerOpen')} onClose={close}
      onOpen={() => { const b = banner; setBanner(null); router.push(b.deliveryId ? deliveryHref(b.deliveryId) : b.target ? pushOpenHref(b.target) : '/') }} />
  )
}
