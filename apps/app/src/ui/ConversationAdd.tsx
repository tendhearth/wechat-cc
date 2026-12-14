import { useRouter } from 'expo-router'
import { Keyboard, View } from 'react-native'
import { t } from '../i18n'
import { useLang } from '../i18n/useLang'
import { useGoalAvailability } from '../state/useStandingGoals'
import { Button } from './Button'
import { LinkRow } from './Rows'
import { StatusHint } from './StatusHint'
export function ConversationAdd({ onImages, canAddImages = true }: { onImages(): void; canAddImages?: boolean }) {
  const lang = useLang(), router = useRouter()
  const { enabled: goalsEnabled } = useGoalAvailability()
  return <StatusHint icon="plus" label={lang === 'zh-Hans' ? '添加' : 'Add'} testID="chat-plus" description="">
    {close => <View>
      <Button kind="secondary" testID="chat-add-image" label={t(lang, 'images.add')} accessibilityLabel={t(lang, 'images.addLabel')} disabled={!canAddImages} onPress={() => { close(); onImages() }} />
      <LinkRow testID="chat-handoff" label={lang === 'zh-Hans' ? '交办一件事' : 'Delegate work'} onPress={() => { close(); router.push('/compose') }} />
      {goalsEnabled ? <LinkRow testID="chat-add-goal" label={t(lang, 'goals.create')} onPress={() => {
        close()
        Keyboard.dismiss()
        router.push('/goal-create')
      }} /> : null}
    </View>}
  </StatusHint>
}
