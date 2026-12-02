import { useEffect, useState } from 'react'
import { AppState, Pressable, ScrollView, View } from 'react-native'
import { availableGoalDeadlineOptions, formatGoalDeadline, goalDeadlineHint, goalDeadlineOptions, resolveGoalDeadline, type GoalDeadlineOptionId, type StandingGoalDefinition } from '@wechat-cc/protocol'
import { Button } from './Button'
import { TextField } from './TextField'
import { radius, space } from './tokens'
import { Txt } from './Txt'
import { useTheme } from './useTheme'

export const goalLabels = (zh: boolean) => ({
  title: zh ? '标题' : 'Title',
  understanding: zh ? 'CC 的理解' : 'CC’s understanding',
  conditions: zh ? '完成条件（每行一条）' : 'Completion criteria (one per line)',
  checkCommand: zh ? '检查命令（可选）' : 'Check command (optional)',
  scope: zh ? '项目内的范围' : 'Scope within the project',
  roundsPerDay: zh ? '每日轮数（1–2，每轮最多 5 分钟）' : 'Rounds per day (1–2, up to 5 minutes each)',
})

type GoalFields = Omit<StandingGoalDefinition, 'conditions' | 'roundsPerDay' | 'checkCommand'> & {
  conditions: string; roundsPerDay: string; checkCommand: string
}
export function goalFields(goal: StandingGoalDefinition): GoalFields {
  return { ...goal, checkCommand:goal.checkCommand ?? '', conditions: goal.conditions.join('\n'), roundsPerDay: String(goal.roundsPerDay) }
}
export function goalPatch(fields: Partial<GoalFields>, current?: Pick<StandingGoalDefinition, 'conditions' | 'checkCommand'>): Partial<StandingGoalDefinition> | null {
  const {conditions, roundsPerDay, checkCommand, ...definition} = fields
  const lines = conditions?.split('\n').map(line => line.trim()).filter(Boolean)
  const effectiveConditions = lines ?? current?.conditions
  if (effectiveConditions?.length === 0 && !(checkCommand ?? current?.checkCommand)?.trim()) return null
  if (lines && (lines.length > 12 || lines.some(line => line.length > 1000))) return null
  if (roundsPerDay !== undefined && !/^[12]$/.test(roundsPerDay.trim())) return null
  if ([definition.title, definition.understanding, definition.scope].some(value => value !== undefined && !value.trim())) return null
  return { ...definition, ...(checkCommand !== undefined ? {checkCommand:checkCommand.trim() || null} : {}), ...(lines ? {conditions:lines} : {}),
    ...(roundsPerDay !== undefined ? {roundsPerDay:Number(roundsPerDay)} : {}) }
}

export function StandingGoalForm({ zh, fields, timeZone, disabled, change }: {
  zh: boolean; fields: GoalFields; timeZone?: string; disabled: boolean
  change<K extends keyof GoalFields>(name: K, value: GoalFields[K]): void
}) {
  const labels = goalLabels(zh)
  const { c } = useTheme()
  const zone = timeZone ?? new Intl.DateTimeFormat().resolvedOptions().timeZone
  const [shortcutTime, setShortcutTime] = useState(Date.now)
  useEffect(() => {
    if (!timeZone || disabled) return
    const refresh = () => setShortcutTime(Date.now())
    refresh()
    const timer = setInterval(refresh, 30_000)
    const subscription = AppState.addEventListener('change', state => { if (state === 'active') refresh() })
    return () => { clearInterval(timer); subscription.remove() }
  }, [disabled, timeZone])
  const options = timeZone ? availableGoalDeadlineOptions(shortcutTime, zone)
    : goalDeadlineOptions.filter(option => option.id === 'none')
  const chooseDeadline = (option: GoalDeadlineOptionId) => {
    const now = Date.now()
    const deadline = resolveGoalDeadline(option, now, zone)
    if (deadline !== null || option === 'none') change('deadline', deadline)
    else setShortcutTime(now)
  }
  return <View style={{ gap: space.m }}>
    {(Object.keys(labels) as (keyof typeof labels)[]).map(name => <View key={name} style={{ gap:space.xs }}>
      <Txt role="small" tone="inkSoft">{labels[name]}</Txt>
      <TextField testID={`goal-${name}`} accessibilityLabel={labels[name]} variant="chat"
        editable={!disabled} value={fields[name]} onChangeText={value => change(name, value)}
        multiline={name === 'understanding' || name === 'conditions'}
        keyboardType={name === 'roundsPerDay' ? 'number-pad' : 'default'}
        autoCapitalize={name === 'scope' || name === 'checkCommand' ? 'none' : 'sentences'}
        maxLength={{title:160, understanding:4000, conditions:12012, checkCommand:300, scope:500, roundsPerDay:1}[name]} />
    </View>)}
    <View style={{gap:space.xs}}>
      <Txt role="small" tone="inkSoft">{zh ? '截止' : 'Deadline'}</Txt>
      <Txt testID="goal-deadline" role="body" accessibilityLiveRegion="polite">
        {formatGoalDeadline(fields.deadline, zone, zh)}
      </Txt>
      {!disabled ? <>
        <ScrollView horizontal keyboardShouldPersistTaps="handled" contentContainerStyle={{gap:space.xs}}>
          {options.map(option => <Pressable key={option.id} testID={`goal-deadline-${option.id}`}
            accessibilityRole="button"
            onPress={() => chooseDeadline(option.id)}
            style={({pressed}) => ({
              minHeight:44, paddingHorizontal:space.s, justifyContent:'center', borderRadius:radius.control,
              borderWidth:1, borderColor:c.hair, backgroundColor:pressed ? c.rail : 'transparent',
            })}>
            <Txt role="small">{zh ? option.zh : option.en}</Txt>
          </Pressable>)}
        </ScrollView>
        <Txt role="caption" tone="inkSoft">
          {timeZone ? goalDeadlineHint[zh ? 'zh' : 'en']
            : zh ? '更新电脑上的 CC 后即可选择截止日期。' : 'Update CC on your computer to choose a deadline.'}
        </Txt>
      </> : null}
    </View>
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
