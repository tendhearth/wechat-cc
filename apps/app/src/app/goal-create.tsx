import { useRef, useState } from 'react'
import { Keyboard, KeyboardAvoidingView, Platform, ScrollView } from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'
import { Redirect, useRouter } from 'expo-router'
import type { GoalDraft } from '@wechat-cc/protocol'
import { useBackendCtx } from '../state/BackendProvider'
import { useGoalAvailability, useGoalWrite } from '../state/useStandingGoals'
import { BackendError, type EntryOptionsT } from '../backend/types'
import { t } from '../i18n'
import { useLang } from '../i18n/useLang'
import { uuid } from '../net/uuid'
import { Button } from '../ui/Button'
import { ConnectionNotice } from '../ui/ConnectionNotice'
import { TextField } from '../ui/TextField'
import { TopBar } from '../ui/TopBar'
import { Txt } from '../ui/Txt'
import { GoalWriteFeedback, StandingGoalForm, goalFields, goalPatch } from '../ui/StandingGoalForm'
import { space } from '../ui/tokens'
import { useTheme } from '../ui/useTheme'

export default function StandingGoalCreate() {
  const lang = useLang(), zh = lang === 'zh-Hans', router = useRouter()
  const {c} = useTheme()
  const {backend} = useBackendCtx()
  const { enabled, online } = useGoalAvailability()
  const [original, setOriginal] = useState('')
  const [draft, setDraft] = useState<GoalDraft>()
  const [fields, setFields] = useState<ReturnType<typeof goalFields>>()
  const [projects, setProjects] = useState<EntryOptionsT['projects']>()
  const [error, setError] = useState(false)
  const [previewing, setPreviewing] = useState(false)
  const reading = useRef(false)
  const write = useGoalWrite('create', goal => {
    Keyboard.dismiss()
    router.replace(`/matter/${encodeURIComponent(goal.matterId)}`)
  })
  const preview = async (projectId?: string) => {
    if (!backend.goals || !online || reading.current) return
    reading.current = true
    setPreviewing(true)
    setError(false)
    try {
      const next = await backend.goals.draft(original.trim(), projectId)
      setDraft(next); setFields(goalFields(next.definition)); setProjects(undefined)
    } catch (e) {
      if (e instanceof BackendError && e.code === 'goal_project_required' && !original.trim().startsWith('[')) {
        try {
          const options = await backend.entryOptions(lang)
          setProjects(options.projects)
        } catch { setError(true) }
      } else setError(true)
    } finally {
      reading.current = false
      setPreviewing(false)
    }
  }
  const pending = write.pending?.kind === 'create' ? write.pending.body : undefined
  const shownFields = pending ? goalFields(pending.definition) : fields
  const patch = fields && goalPatch(fields)
  if (!enabled) return <Redirect href="/" />
  return <SafeAreaView edges={['top', 'bottom']} style={{flex:1, backgroundColor:c.paper}} testID="goals-create">
    <TopBar title={t(lang, 'goals.create')} onBack={() => router.canGoBack() ? router.back() : router.replace('/')} />
    <KeyboardAvoidingView style={{flex:1}} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
      <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{gap:space.m, paddingHorizontal:space.xl, paddingBottom:space.xl}}>
        <ConnectionNotice />
        {shownFields ? <>
          <Txt role="meta" content="user">{draft?.original ?? pending?.original}</Txt>
          {draft ? <Txt role="small" tone="inkSoft">{draft.project}{draft.executorReady ? '' : zh ? ' · CC 还不能自己动手，先帮你记着。' : ' · CC can save this goal for now.'}</Txt> : null}
          <StandingGoalForm zh={zh} fields={shownFields} timeZone={draft?.timeZone} disabled={!!pending || write.busy}
            change={(name, value) => setFields(prev => prev && {...prev,[name]:value})} />
          <Button kind="primary" testID="goal-confirm" label={zh ? '确认登记' : 'Confirm goal'} busy={write.busy} disabled={!online || !!pending || !patch}
            onPress={() => { if (draft && patch) void write.run({kind:'create', body:{
              original:draft.original, projectId:draft.projectId, requestId:uuid(), definition:{...draft.definition, ...patch},
            }}) }} />
          {!pending && !write.busy ? <Button kind="secondary" label={zh ? '改原话' : 'Change your wording'}
            onPress={() => { setDraft(undefined); setFields(undefined); write.clear() }} /> : null}
        </> : <>
          <TextField testID="goal-original" variant="chat" multiline maxLength={4000} value={original} editable={!previewing}
            accessibilityLabel={zh ? '一句话，说说要做到什么' : 'Say what you want to achieve'}
            placeholder={zh ? '一句话，说说要做到什么' : 'Say what you want to achieve'}
            onChangeText={text => { setOriginal(text); setProjects(undefined); setError(false) }} />
          <Button kind="primary" testID="goal-preview" label={zh ? '让 CC 复述' : 'Ask CC to reflect it back'}
            disabled={!online || !original.trim()} busy={previewing} onPress={() => void preview()} />
          {projects ? <>
            <Txt role="small" tone="inkSoft">{projects.length
              ? (zh ? '要在哪个项目做？' : 'Which project is this for?')
              : (zh ? '请先在电脑上登记一个项目。' : 'Register a project on your computer first.')}</Txt>
            {projects.map(project => <Button kind="secondary" key={project.id} label={project.name}
              disabled={previewing || !online} onPress={() => void preview(project.id)} />)}
          </> : null}
          {error ? <Txt accessibilityLiveRegion="polite" role="small" tone="inkSoft">{zh ? '暂时没能回显。请核对项目和原话，再试一次。' : 'Couldn’t prepare a draft. Check the project and your wording, then retry.'}</Txt> : null}
        </>}
        <GoalWriteFeedback zh={zh} {...write} pending={!!pending} online={online} retry={() => void write.run()} />
      </ScrollView>
    </KeyboardAvoidingView>
  </SafeAreaView>
}
