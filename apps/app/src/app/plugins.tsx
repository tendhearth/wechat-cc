import { useRouter } from 'expo-router'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Linking, Pressable, ScrollView, View } from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'
import { t } from '../i18n'
import { useLang } from '../i18n/useLang'
import { useBackendCtx } from '../state/BackendProvider'
import { useConnection, useQuery, useSubmit } from '../state/hooks'
import { Button } from '../ui/Button'
import { ConnectionNotice } from '../ui/ConnectionNotice'
import { Icon } from '../ui/Icon'
import { BusyIndicator } from '../ui/motion'
import { space } from '../ui/tokens'
import { TopBar } from '../ui/TopBar'
import { Txt } from '../ui/Txt'
import { useTheme } from '../ui/useTheme'
import { canSubmit } from '../view/connection'
import { availableLine, installedLine, pluginBusy, pluginJob, pluginNote } from '../view/plugins'

// 「插件」(2027-01-02):装着的开关、更新,能装的点一下装。装要几分钟,页面开着就跟着看进度,关掉也照装。
export default function Plugins() {
  const { c } = useTheme(), lang = useLang(), router = useRouter()
  const { backend } = useBackendCtx(), online = canSubmit(useConnection()), submit = useSubmit()
  const q = useQuery('plugins', () => backend.plugins(), { refreshOnMount: true }), refresh = q.refresh
  const [open, setOpen] = useState<string | null>(null), [busy, setBusy] = useState<string | null>(null), [note, setNote] = useState<string | null>(null)
  const inFlight = useRef(false)
  const d = q.data, working = !!d && pluginBusy(d)
  useEffect(() => { if (!online) return; const tm = setInterval(() => void refresh().catch(() => {}), working ? 2_000 : 30_000); return () => clearInterval(tm) }, [online, refresh, working])

  const act = async (name: string, run: () => Promise<void>) => {
    if (inFlight.current || !online) return
    inFlight.current = true; setBusy(name); setNote(null)
    try {
      const r = await submit(`plugins:${name}`, run)
      if (r !== 'ok' && r !== 'busy') setNote(t(lang, pluginNote(r.error)))
      // 带着读法去刷:动手之前发出去的那次不算
      await refresh(() => backend.plugins()).catch(() => {})
    } finally { inFlight.current = false; setBusy(null) }
  }
  const row = (p: { name: string; title: string; about: string }, line: string, alert: boolean, more: ReactNode) => {
    const shown = open === p.name
    return <View key={p.name} testID={`plugins-row-${p.name}`} style={{ paddingVertical: space.s }}>
      <Pressable testID={`plugins-details-${p.name}`} accessibilityRole="button" accessibilityLabel={`${p.title}, ${line}`} accessibilityState={{ expanded: shown }} onPress={() => setOpen(shown ? null : p.name)}
        style={({ pressed }) => ({ minHeight: 56, flexDirection: 'row', alignItems: 'center', gap: space.m, opacity: pressed ? 0.7 : 1 })}>
        <View style={{ flex: 1, gap: space.xs }}>
          <Txt role="body" content="user">{p.title}</Txt>
          <Txt role="meta" tone={alert ? 'bad' : 'inkSoft'}>{line}</Txt>
        </View>
        <Icon name={shown ? 'chevronDown' : 'chevronRight'} size={16} color={c.inkSoft} />
      </Pressable>
      {shown ? <View style={{ gap: space.m, paddingTop: space.s, paddingBottom: space.m }}>
        {p.about ? <Txt role="bubble" content="user">{p.about}</Txt> : null}
        {more}
      </View> : null}
    </View>
  }
  const soft = (text: string, id?: string) => <Txt {...(id ? { testID: id } : {})} role="meta" tone="inkSoft" accessibilityLiveRegion="polite">{text}</Txt>
  const off = !online || busy !== null || working, job = d ? pluginJob(d, lang) : null

  return (
    <SafeAreaView edges={['top', 'bottom']} style={{ flex: 1, backgroundColor: c.paper }}>
      <TopBar title={t(lang, 'plugins.title')} onBack={() => (router.canGoBack() ? router.back() : router.replace('/'))} />
      <View style={{ paddingHorizontal: space.xl }}><ConnectionNotice /></View>
      <ScrollView contentContainerStyle={{ paddingHorizontal: space.xl, paddingBottom: space.xl }}>
        {!d && q.error ? <View style={{ gap: space.m, paddingVertical: space.l }}>
          <Txt testID="plugins-unavailable" role="bubble" tone="inkSoft">{t(lang, 'plugins.unavailable')}</Txt>
          <Button kind="secondary" testID="plugins-retry" label={t(lang, 'common.retry')} onPress={() => void refresh()} />
        </View> : !d ? <View style={{ paddingVertical: space.l }}><BusyIndicator testID="plugins-loading" label={t(lang, 'progress.loading')} /></View> : <>
          {note || job || d.waiting ? <View style={{ gap: space.xs, paddingVertical: space.m }}>
            {note ? soft(note, 'plugins-note') : null}
            {job ? soft(job, 'plugins-job') : null}
            {d.waiting && !working ? soft(t(lang, 'plugins.waiting'), 'plugins-waiting') : null}
          </View> : null}
          <Txt role="meta" tone="inkSoft" style={{ paddingTop: space.m }}>{t(lang, 'plugins.installed')}</Txt>
          {d.installed.length === 0 ? <Txt testID="plugins-none" role="bubble" tone="inkSoft" style={{ paddingVertical: space.m }}>{t(lang, 'plugins.none')}</Txt> : d.installed.map(p => row(p, installedLine(p, lang), p.on && !p.ready, <>
            {p.why ? <Txt role="meta" tone="inkSoft" content="user">{p.why}</Txt> : null}
            {p.update ? <Button kind="primary" testID={`plugins-update-${p.name}`} label={t(lang, 'plugins.update', { version: p.update.version })} disabled={off} busy={busy === p.name} onPress={() => void act(p.name, () => backend.pluginAdd({ name: p.name, ...p.update! }))} /> : null}
            {!p.on ? soft(t(lang, 'plugins.runs')) : null}
            <Button kind={p.on ? 'secondary' : 'primary'} testID={`plugins-switch-${p.name}`} label={t(lang, p.on ? 'plugins.turnOff' : 'plugins.turnOn')} disabled={off} busy={busy === p.name} onPress={() => void act(p.name, () => backend.pluginSwitch(p.name, !p.on))} />
          </>))}
          <Txt role="meta" tone="inkSoft" style={{ paddingTop: space.l }}>{t(lang, 'plugins.available')}</Txt>
          {d.stale ? <Txt testID="plugins-stale" role="meta" tone="inkSoft" style={{ paddingVertical: space.m }}>{t(lang, 'plugins.stale')}</Txt> : null}
          {d.available.length === 0 && !d.stale ? <Txt testID="plugins-nothing-new" role="bubble" tone="inkSoft" style={{ paddingVertical: space.m }}>{t(lang, 'plugins.nothingNew')}</Txt> : d.available.map(p => row(p, availableLine(p, lang), false, <>
            {!p.own ? soft(t(lang, 'plugins.other')) : null}
            <Button kind="primary" testID={`plugins-add-${p.name}`} label={t(lang, p.own ? 'plugins.install' : 'plugins.fetch')} disabled={off} busy={busy === p.name} onPress={() => void act(p.name, () => backend.pluginAdd({ name: p.name, version: p.version, commit: p.commit }))} />
            <Button kind="secondary" testID={`plugins-source-${p.name}`} label={t(lang, 'plugins.source')} onPress={() => void Linking.openURL(p.from).catch(() => {})} />
          </>))}
        </>}
      </ScrollView>
    </SafeAreaView>
  )
}
