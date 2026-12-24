import type { GoalFixtureScenario } from '../backend/types'
import { useBackendCtx } from '../state/BackendProvider'
import { computerFixtureName, fixturePushHref, installComputerFixture, useComputerFixture } from '../state/computer-fixture'
import * as SecureStore from 'expo-secure-store'
import { Redirect, useLocalSearchParams, useRouter } from 'expo-router'
import { useEffect, useRef, useState } from 'react'
import { View } from 'react-native'
import { accountFixture, makeAccountFixture } from '../account/e2e'
import { computerPairings } from '../net/secure-store'
import { ACCOUNT_ENABLED, installAccountFixture } from '../account/native'
import { E2E_BUILD } from '../e2e-build'
import { t } from '../i18n'
import { useLang } from '../i18n/useLang'
import { e2eOp, restorePairing, stashPairing, stashStatus } from '../state/e2e-stash'
import { Button } from '../ui/Button'
import { Txt } from '../ui/Txt'
import { useTheme } from '../ui/useTheme'
import { CCMotionReview } from '../ui/CCMotionReview'
import { CodexConnectionReview } from '../ui/CodexConnectionReview'
import { ApprovalKindsReview } from '../ui/ApprovalKindsReview'
import { ReplySpeakerReview } from '../ui/ReplySpeakerReview'

// 只在开发构建与真机验收构建(src/e2e-build.ts)里生效(文案豁免 i18n,同 dev-push-key):真机验收脚本(scripts/device-e2e.ts)用它把主人的配对收起来 / 放回去。
// 发布构建里 +native-intent 已把深链改回此刻;万一进来了 ⇒ 回此刻,什么都不动。改完钥匙串由脚本杀掉 app 再冷启动,内存里的会话不在这里改。
// 钥匙串选项与 net/secure-store.ts 的 credentials 相同(配对记录落在主 app 的私有组)。
const OPTS = { keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK }

export default function DevE2E() {
  const { op } = useLocalSearchParams<{ op?: string }>()
  const { c } = useTheme()
  const router = useRouter()
  const lang = useLang()
  const goals = op === 'goals-create' ? 'create' : op === 'goals-edit' ? 'edit' : op === 'goals-approve' ? 'approve' : op === 'goals-check' ? 'check' : null
  const fixture = accountFixture(op)
  const computerFixture = ACCOUNT_ENABLED ? computerFixtureName(op) : undefined
  const installed = useComputerFixture()
  const [state, setState] = useState('pending')
  const done = useRef<string | null>(null)
  useEffect(() => {
    if ((!__DEV__ && !E2E_BUILD) || goals) return
    if (op === 'cc-motion' || op === 'codex-connection' || op === 'reply-speaker' || op === 'approval-kinds') return // isolated visual fixtures; never touch pairing or SecureStore
    // 同一个 op 只做一次(重渲染 / effect 重跑时第二次「收」会报 already_stashed,把真实结果盖掉)
    if (done.current === (op ?? '')) return
    done.current = op ?? ''
    if (computerFixture) { void installComputerFixture(computerFixture); return }
    if (op === 'computer-push-home' || op === 'computer-push-studio') {
      const href = fixturePushHref(op === 'computer-push-home' ? 'home' : 'studio')
      if (href) router.replace(href)
      return
    }
    if (fixture) {
      setState(installAccountFixture(makeAccountFixture(fixture)) ? fixture : 'rejected')
      return
    }
    const which = e2eOp(op)
    if (!which) { setState('rejected'); return }
    const run = computerPairings ? computerPairings[which]() : which === 'stash' ? stashPairing(SecureStore, OPTS) : which === 'restore' ? restorePairing(SecureStore, OPTS) : stashStatus(SecureStore, OPTS)
    void run.then(r => setState(`${which}-${r}`), () => setState(`${which}-failed`))
  }, [op, fixture, computerFixture, router, goals])
  if (!__DEV__ && !E2E_BUILD) return <Redirect href="/" />
  if (goals) return <GoalFixture scenario={goals} />
  if (computerFixture && installed?.name === computerFixture) return <Redirect href="/" />
  if (op === 'cc-motion') return <CCMotionReview />
  if (op === 'codex-connection') return <CodexConnectionReview />
  if (op === 'approval-kinds') return <ApprovalKindsReview />
  if (op === 'reply-speaker') return <ReplySpeakerReview />
  const returnToWelcome = fixture === 'account-join-single'
  return <View style={{ flex: 1, justifyContent: 'center', alignItems: 'center', padding: 24, backgroundColor: c.paper }}>
    {fixture && state === fixture
      ? <Button kind="primary" testID="dev-e2e-account-ready" label={t(lang, returnToWelcome ? 'common.back' : 'settings.title')}
          onPress={() => router.dismissTo(returnToWelcome ? '/welcome' : '/settings')} />
      : <Txt testID={`dev-e2e-${state}`} role="small" tone="inkSoft">{state}</Txt>}
  </View>
}

function GoalFixture({ scenario }: { scenario: GoalFixtureScenario }) {
  const { backend, store } = useBackendCtx()
  const router = useRouter()
  const seeded = useRef<typeof scenario | null>(null)
  useEffect(() => {
    if (seeded.current === scenario || backend.mode !== 'demo' || !backend.seedGoalsFixture) return
    seeded.current = scenario
    backend.seedGoalsFixture(scenario)
    store.revalidateAll()
    router.replace(scenario === 'edit' ? '/chat-search?scope=work' : '/')
  }, [scenario, backend, store, router])
  return backend.mode === 'demo' ? null : <Redirect href="/" />
}
