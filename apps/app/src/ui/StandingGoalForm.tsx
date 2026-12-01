import { View } from 'react-native'
import type { StandingGoalDefinition } from '@wechat-cc/protocol'
import { Button } from './Button'
import { TextField } from './TextField'
import { space } from './tokens'
import { Txt } from './Txt'

export const goalLabels = (zh: boolean) => ({
  title: zh ? '标题' : 'Title',
  understanding: zh ? 'CC 的理解' : 'CC’s understanding',
  conditions: zh ? '完成条件（每行一条）' : 'Completion criteria (one per line)',
  scope: zh ? '项目内的范围' : 'Scope within the project',
  roundsPerDay: zh ? '每日轮数（1–2，每轮最多 5 分钟）' : 'Rounds per day (1–2, up to 5 minutes each)',
  deadline: zh ? '截止（带时区，留空不限）' : 'Deadline (include time zone, or leave blank)',
})

type GoalFields = Record<keyof StandingGoalDefinition, string>
export function goalFields(goal: StandingGoalDefinition): GoalFields {
  return { ...goal, conditions: goal.conditions.join('\n'), roundsPerDay: String(goal.roundsPerDay),
    deadline: goal.deadline === null ? '' : new Date(goal.deadline).toISOString() }
}
export function goalPatch(fields: Partial<GoalFields>): Partial<StandingGoalDefinition> | null {
  const {conditions, roundsPerDay, deadline, ...text} = fields
  const lines = conditions?.split('\n').map(line => line.trim()).filter(Boolean)
  if (lines && (!lines.length || lines.length > 12 || lines.some(line => line.length > 1000))) return null
  if (roundsPerDay !== undefined && !/^[12]$/.test(roundsPerDay.trim())) return null
  const date = deadline?.trim()
  if (date && (!/(?:Z|[+-]\d{2}:\d{2})$/.test(date) || !(Date.parse(date) > 0))) return null
  if (Object.values(text).some(value => !value.trim())) return null
  return { ...text, ...(lines ? {conditions:lines} : {}),
    ...(roundsPerDay !== undefined ? {roundsPerDay:Number(roundsPerDay)} : {}),
    ...(deadline !== undefined ? {deadline:date ? Date.parse(date) : null} : {}) }
}

export function StandingGoalForm({ zh, fields, disabled, change }: {
  zh: boolean; fields: GoalFields; disabled: boolean; change(name: keyof GoalFields, value: string): void
}) {
  const labels = goalLabels(zh)
  return <View style={{ gap: space.m }}>
    {(Object.keys(labels) as (keyof GoalFields)[]).map(name => <View key={name} style={{ gap:space.xs }}>
      <Txt role="small" tone="inkSoft">{labels[name]}</Txt>
      <TextField testID={`goal-${name}`} accessibilityLabel={labels[name]} variant="chat"
        editable={!disabled} value={fields[name]} onChangeText={value => change(name, value)}
        multiline={name === 'understanding' || name === 'conditions'}
        keyboardType={name === 'roundsPerDay' ? 'number-pad' : 'default'}
        autoCapitalize={name === 'scope' || name === 'deadline' ? 'none' : 'sentences'}
        placeholder={name === 'deadline' ? '2026-12-04T18:00:00-08:00' : undefined}
        maxLength={{title:160, understanding:4000, conditions:12012, scope:500, roundsPerDay:1, deadline:50}[name]} />
    </View>)}
  </View>
}

export function GoalWriteFeedback({ zh, error, pending, busy, online, retry }: {
  zh: boolean; error: string | null; pending: boolean; busy: boolean; online: boolean; retry(): void
}) {
  if (pending && !busy) return <View style={{gap:space.s}}>
    <Txt role="small" tone="inkSoft">{zh ? '上次操作还没确认。' : 'The last action is still unconfirmed.'}</Txt>
    <Button testID="goal-retry" kind="secondary" label={zh ? '核对或重试' : 'Check or retry'} disabled={!online} onPress={retry} />
  </View>
  if (!error || error === 'goal_version_conflict') return null
  const message = error === 'goal_decision_stale' ? (zh ? '这次请求已过期或已处理。' : 'This request has expired or was already handled.')
    : error === 'invalid' ? (zh ? '请核对目标内容、范围和预算。' : 'Check the goal, scope, and budget.')
    : zh ? '这次操作没有完成。请先查看目标状态。' : 'The action didn’t complete. Check the goal’s current state.'
  return <Txt accessibilityLiveRegion="polite" role="small" tone="inkSoft">{message}</Txt>
}
