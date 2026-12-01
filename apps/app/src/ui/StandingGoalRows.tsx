import { useEffect, useState } from 'react'
import { useRouter } from 'expo-router'
import { View } from 'react-native'
import type { GoalSummary } from '@wechat-cc/protocol'
import { useLang } from '../i18n/useLang'
import { useBackendCtx } from '../state/BackendProvider'
import { useGoalList } from '../state/useStandingGoals'
import type { HomeRow } from '../view/home'
import { Button } from './Button'
import { Sheet } from './Sheet'
import { Txt } from './Txt'
import { space } from './tokens'
import { goalStatus } from './StandingGoalMatter'
import { StandingGoalCreate } from './StandingGoalCreate'
import { WorkSearchRow } from './WorkSearchRow'

const statuses = {queued:'working',running:'working',paused:'stopped',decision:'waiting',review:'replied',achieved:'done',ended:'done'} as const
function goalRow(goal: GoalSummary, zh: boolean): HomeRow {
  return {id:goal.matterId, source:'matter', href:`/matter/${encodeURIComponent(goal.matterId)}`, title:goal.title,
    caption:goalStatus(goal.state,zh), detail:goal.reason, note:null, status:statuses[goal.state], pendingRequestId:null,
    agents:[], origin:null, updatedAt:goal.updatedAt}
}

export function StandingGoalWaiting() {
  const waiting = useGoalList(true)
  const router = useRouter(), zh = useLang() === 'zh-Hans'
  if (!waiting.enabled || !waiting.online || waiting.error || !waiting.data?.goals.length) return null
  return <View style={{paddingHorizontal:space.xl}}>
    <Sheet testID="goal-waiting" title={zh ? '等你定' : 'Needs your decision'} defaultOpen>
      {waiting.data.goals.slice(0, 3).map(goal => {
        const row = goalRow(goal, zh)
        return <WorkSearchRow key={row.id} row={row} synced now={Date.now()} onOpen={() => router.push(row.href)} />
      })}
      {waiting.data.goals.length > 3 ? <Button kind="secondary" label={zh ? '查看其他目标' : 'See more goals'}
        onPress={() => router.push('/chat-search?scope=work')} /> : null}
    </Sheet>
  </View>
}

export function StandingGoalRows({ query, project, state, list }: {
  query: string; project: string; state: string; list: ReturnType<typeof useGoalList>
}) {
  const router = useRouter(), zh = useLang() === 'zh-Hans'
  const {backend} = useBackendCtx()
  const [more, setMore] = useState<{ goals: GoalSummary[]; nextCursor: number | null }>()
  const [loading, setLoading] = useState(false)
  const [failed, setFailed] = useState(false)
  const cursor = more ? more.nextCursor : list.data?.nextCursor
  useEffect(() => { setMore(undefined); setFailed(false) }, [backend, list.enabled])
  const rows = [...new Map([...(more?.goals ?? []), ...(list.data?.goals ?? [])].map(goal => [goal.id,goal])).values()]
    .sort((a,b) => b.id-a.id)
    .filter(goal => (!state || statuses[goal.state] === state)
      && goal.title.toLocaleLowerCase().includes(query.toLocaleLowerCase())
      && (!project || goal.project.toLocaleLowerCase().includes(project.toLocaleLowerCase())))
  if (!list.enabled) return null
  return <View style={{gap:space.s}}>
    <StandingGoalCreate online={list.online} refresh={list.refresh} />
    {rows.map(goal => {
      const row = goalRow(goal, zh)
      return <WorkSearchRow key={row.id} row={row} synced={list.online && !list.error} now={Date.now()} onOpen={() => router.push(row.href)} />
    })}
    {failed || list.error ? <Txt role="small" tone="inkSoft">{zh ? '目标暂时没能刷新。' : 'Goals couldn’t be refreshed.'}</Txt> : null}
    {cursor != null ? <Button testID="goal-more" kind="secondary" label={zh ? '更多目标' : 'More goals'} busy={loading}
      disabled={!list.online} onPress={async () => {
        if (!backend.goals || loading) return
        setLoading(true); setFailed(false)
        try {
          const page = await backend.goals.list({cursor})
          setMore(previous => ({goals:[...(previous?.goals ?? []), ...page.goals], nextCursor:page.nextCursor}))
        } catch { setFailed(true) } finally { setLoading(false) }
      }} /> : null}
  </View>
}
