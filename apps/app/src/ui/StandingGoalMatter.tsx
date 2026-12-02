import { useEffect, useState } from 'react'
import { Alert, KeyboardAvoidingView, Platform, ScrollView, View } from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'
import { useRouter } from 'expo-router'
import type { GoalDetail, GoalWrite, StandingGoal } from '@wechat-cc/protocol'
import { useLang } from '../i18n/useLang'
import { uuid } from '../net/uuid'
import { useGoalWrite } from '../state/useStandingGoals'
import { Button } from './Button'
import { Card } from './Card'
import { ConnectionNotice } from './ConnectionNotice'
import { Sheet } from './Sheet'
import { GoalWriteFeedback, StandingGoalForm, goalFields, goalPatch } from './StandingGoalForm'
import { TopBar } from './TopBar'
import { Txt } from './Txt'
import { space } from './tokens'
import { useTheme } from './useTheme'

export function goalStatus(state: StandingGoal['state'], zh: boolean) {
  return (zh
    ? {queued:'排队中',running:'在做',paused:'已暂停',decision:'等你定',review:'可以看了',achieved:'已达成',ended:'已结束'}
    : {queued:'Queued',running:'Working',paused:'Paused',decision:'Needs your decision',review:'Ready to review',achieved:'Achieved',ended:'Ended'})[state]
}

function receiptText(evidence: string | null | undefined, field: 'diff' | 'checkFailure'): string | null {
  if (!evidence) return null
  try {
    const text = JSON.parse(evidence)?.[field]
    return typeof text === 'string' && text ? text : null
  } catch { return null }
}

export function StandingGoalMatter({ detail, online, fresh, refresh }: {
  detail: GoalDetail & { goal: StandingGoal }; online: boolean; fresh: boolean; refresh(): Promise<void>
}) {
  const {goal, decision, receipt, project} = detail
  const zh = useLang() === 'zh-Hans', {c} = useTheme(), router = useRouter()
  const [edit, setEdit] = useState<{ version: number; fields: Partial<ReturnType<typeof goalFields>> }>()
  const [now, setNow] = useState(Date.now)
  const write = useGoalWrite(goal.matterId, async () => { setEdit(undefined); await refresh() })
  const initial = goalFields(goal.definition)
  const conflict = !!edit && (edit.version !== goal.version || write.error === 'goal_version_conflict')
  const patch = edit && goalPatch(edit.fields, goal.definition)
  const ended = goal.state === 'ended' || goal.state === 'achieved'
  const disabled = !online || !fresh || write.busy || !!write.pending
  const check = goal.checkProposal
  const diff = receiptText(receipt?.evidence, 'diff')
  const checkFailure = receiptText(receipt?.evidence, 'checkFailure')
  const send = (make: (base: {id: number; expectedVersion: number; requestId: string}) => GoalWrite) => {
    if (disabled) return
    void write.run(make({id:goal.id, expectedVersion:goal.version, requestId:uuid()}))
  }
  const control = (action: 'pause' | 'resume' | 'end') => send(body => ({kind:'control', body:{...body, action}}))
  const decide = (vote: 'allow' | 'deny') => {
    if (!decision || decision.expiresAt <= Date.now()) return
    send(body => ({kind:'decide', body:{...body, roundRequestId:decision.roundRequestId, fingerprint:decision.fingerprint, decision:vote}}))
  }
  useEffect(() => {
    if (write.error === 'goal_version_conflict' || write.error === 'goal_decision_stale' || write.error === 'goal_state_conflict') void refresh()
  }, [write.error, refresh])
  useEffect(() => {
    if (!decision) return
    setNow(Date.now())
    const timer = setTimeout(() => setNow(Date.now()), Math.max(0, decision.expiresAt - Date.now()))
    return () => clearTimeout(timer)
  }, [decision?.expiresAt])
  const reason = !zh && goal.reason === 'CC 还不能自己动手，先帮你记着。'
    ? 'CC can save this goal for now. Automatic work isn’t ready.' : goal.reason
  return <SafeAreaView edges={['top','bottom']} style={{flex:1, backgroundColor:c.paper}}>
    <TopBar title={zh ? '事项' : 'Work item'} onBack={() => router.canGoBack() ? router.back() : router.replace('/')} />
    <KeyboardAvoidingView style={{flex:1}} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
      <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{paddingHorizontal:space.xl, paddingBottom:space.xl, gap:space.l}}>
        <ConnectionNotice />
        <View style={{gap:space.s}}>
          <Txt role="title" content="user">{goal.definition.title}</Txt>
          <Txt testID="goal-status" role="meta" tone="inkSoft">{goalStatus(goal.state, zh)}</Txt>
          {reason ? <Txt role="body" testID="goal-reason">{reason}</Txt> : null}
        </View>
        {goal.state === 'decision' && decision && decision.expiresAt > now ? <Card>
          <View style={{gap:space.s}} testID="goal-decision">
            <Txt role="item">{zh ? '等你定' : 'Needs your decision'}</Txt>
            <Txt role="body" content="user">{zh ? '读取项目文件' : 'Read a project file'} · {decision.path}</Txt>
            <Txt role="small" tone="inkSoft">{zh ? 'CC 会在下一轮核对文件，只允许读取这次指定的内容。' : 'CC will check the file again before reading it once in the next round.'}</Txt>
            <Button kind="primary" testID="goal-allow" label={zh ? '只允许这一次' : 'Allow once'} disabled={disabled} onPress={() => decide('allow')} />
            <Button testID="goal-deny" kind="secondary" label={zh ? '不用，先停' : 'Decline and pause'} disabled={disabled} onPress={() => decide('deny')} />
          </View>
        </Card> : null}
        {check ? <Card><View style={{gap:space.s}}>
          <Txt role="item">{zh ? '确认检查命令' : 'Confirm check command'}</Txt>
          <Txt testID="goal-check-command" role="code" selectable>{check.command}</Txt>
          <Txt role="small" tone="inkSoft">{zh ? '检查没过时，后续轮次会收到退出状态。' : 'If the check fails, the next round will get its exit status.'}</Txt>
          <Sheet testID="goal-check-fingerprints" title={zh ? '文件指纹' : 'File fingerprints'}>
            <Txt testID="goal-check-fingerprint-list" role="code" selectable>{[...check.files.map(file => file.path + '  ' + file.sha256),
              (zh ? '输入' : 'Input') + ' SHA-256  ' + check.inputSha256, 'Bun SHA-256  ' + check.runtimeSha256].join('\n')}</Txt>
          </Sheet>
          <Button testID="goal-approve-check" kind="primary" label={zh ? '确认命令和指纹' : 'Confirm command and fingerprints'} disabled={disabled}
            onPress={() => send(body => ({kind:'control',body:{...body,action:'approve-check',fingerprint:check.fingerprint}}))} />
        </View></Card> : !ended && !decision && goal.state !== 'running' && goal.definition.checkCommand
          ? <Button kind="secondary" label={zh ? '现在核对' : 'Check now'} disabled={disabled || !!goal.reconcileRequestId}
            onPress={() => send(body => ({kind:'control',body:{...body,action:'check'}}))} /> : null}
        {write.error === 'goal_version_conflict' && !edit ? <Txt accessibilityLiveRegion="polite" role="small" tone="inkSoft">
          {zh ? '目标已经更新。请核对当前状态。' : 'The goal has changed. Check its current state.'}
        </Txt> : null}
        <GoalWriteFeedback zh={zh} {...write} online={online} pending={!!write.pending} retry={() => void write.run()} />
        {checkFailure ? <Sheet title={zh ? '检查摘要' : 'Check summary'}>
          <Txt role="code" selectable>{checkFailure}</Txt>
        </Sheet> : null}
        {diff ? <Sheet testID="goal-changes" title={zh ? '看改动' : 'See changes'}>
          <Txt role="code" selectable>{diff}</Txt>
        </Sheet> : null}
        <Sheet testID="goal-definition" title={zh ? '我理解的目标' : 'How CC understands the goal'}>
          <View style={{gap:space.m, paddingVertical:space.m}}>
            <View style={{gap:space.xs}}>
              <Txt role="small" tone="inkSoft">{zh ? '你的原话' : 'Your words'}</Txt>
              <Txt role="body" content="user">{goal.original}</Txt>
            </View>
            <Txt role="meta" tone="inkSoft" testID="goal-version">{(zh ? {app:'来自 App',desktop:'来自桌面',wechat:'来自微信'} : {app:'From the app',desktop:'From desktop',wechat:'From WeChat'})[goal.source]}
              {' · '}{zh ? `你确认的第 ${goal.version} 版 · 今天还剩 ${goal.remainingToday} 轮` : `Your version ${goal.version} · ${goal.remainingToday} rounds left today`}
              {project ? ` · ${project}` : ''}</Txt>
            {conflict ? <>
              <Txt accessibilityLiveRegion="polite" role="small" testID="goal-conflict">{zh ? '目标已经更新。你的输入还在，请核对新版后再保存。' : 'The goal has changed. Your edits are still here. Review the latest version before saving.'}</Txt>
              <Txt role="small" tone="inkSoft" content="user">{zh ? '新版理解' : 'Latest understanding'} · {goal.definition.understanding}</Txt>
              <Button testID="goal-rebase" kind="secondary" label={zh ? '保留输入并使用新版' : 'Keep edits and use latest version'}
                disabled={disabled} onPress={() => { setEdit(ed => ed && {...ed, version:goal.version}); write.clear() }} />
            </> : null}
            <StandingGoalForm zh={zh} fields={{...initial,...edit?.fields}} timeZone={goal.timeZone} disabled={ended || !!write.pending || write.busy}
              change={(name, value) => setEdit(old => ({version:old?.version ?? goal.version,fields:{...old?.fields,[name]:value}}))} />
            {!ended ? <Button kind="primary" testID="goal-save" label={zh ? '保存目标' : 'Save goal'} disabled={disabled || conflict || !patch}
              onPress={() => { if (!conflict && patch) send(body => ({kind:'update',body:{...body,patch}})) }} /> : null}
          </View>
        </Sheet>
        {!ended ? <View style={{gap:space.s}}>
          {['queued','running','review'].includes(goal.state) ? <Button testID="goal-pause" kind="secondary" label={zh ? '暂停' : 'Pause'}
            disabled={disabled || goal.reason === '正在停。'} onPress={() => control('pause')} /> : null}
          {goal.state === 'paused' || (goal.state === 'decision' && !decision) ? <Button testID="goal-resume" kind="secondary" label={zh ? '继续' : 'Resume'}
            disabled={disabled || !!goal.reconcileRequestId || goal.reason === '正在停。'} onPress={() => control('resume')} /> : null}
          <Button testID="goal-end" kind="secondary" label={zh ? '结束目标' : 'End goal'} disabled={disabled} onPress={() =>
            Alert.alert(zh ? '结束这个目标？' : 'End this goal?', zh ? '改动和记录会保留。' : 'Changes and history will stay available.', [
              {text:zh ? '取消' : 'Cancel', style:'cancel'}, {text:zh ? '结束目标' : 'End goal', onPress:() => control('end')},
            ])} />
        </View> : null}
      </ScrollView>
    </KeyboardAvoidingView>
  </SafeAreaView>
}
