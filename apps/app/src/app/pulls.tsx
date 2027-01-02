import { useRouter } from 'expo-router'
import { useEffect, useRef, useState } from 'react'
import { Linking, Pressable, ScrollView, View } from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'
import type { PhonePullT } from '@wechat-cc/protocol'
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
import { canSubmit, formatSynced } from '../view/connection'
import { pullKey, pullNote, pullRows, pullSeen } from '../view/pulls'

// 「开着的 PR」(2027-01-02):看检查、把没过的交回开它的会话、合并。合并点两下(3 秒内);不在这里看代码。
export default function Pulls() {
  const { c } = useTheme(), lang = useLang(), router = useRouter()
  const { backend } = useBackendCtx(), online = canSubmit(useConnection()), submit = useSubmit()
  const q = useQuery('pulls', () => backend.pulls(), { refreshOnMount: true })
  const [open, setOpen] = useState<string | null>(null), [armed, setArmed] = useState<string | null>(null), [busy, setBusy] = useState<string | null>(null)
  const [note, setNote] = useState<{ key: string; text: string } | null>(null)
  const inFlight = useRef(false)
  useEffect(() => { if (!armed) return; const tm = setTimeout(() => setArmed(null), 3000); return () => clearTimeout(tm) }, [armed])
  const rows = q.data ? pullRows(q.data.pulls, lang) : [], byKey = new Map((q.data?.pulls ?? []).map(p => [pullKey(p), p]))
  const code = q.error

  const refresh = q.refresh
  useEffect(() => { if (!online) return; const tm = setInterval(() => void refresh().catch(() => {}), 30_000); return () => clearInterval(tm) }, [online, refresh])

  const act = async (p: PhonePullT, run: () => Promise<string | null>) => {
    if (inFlight.current || !online) return
    const key = pullKey(p)
    inFlight.current = true; setArmed(null); setBusy(key); setNote(null)
    try {
      const r = await submit(`pulls:${key}`, async () => { const text = await run(); if (text) setNote({ key, text }) })
      if (r !== 'ok' && r !== 'busy') setNote({ key, text: t(lang, pullNote(r.error), { base: p.base }) })
      // 带着读法去刷:前面那次还没回来的不算,要的是动手之后的样子
      await q.refresh(() => backend.pulls()).catch(() => {})
    } finally { inFlight.current = false; setBusy(null) }
  }
  const fix = (p: PhonePullT) => void act(p, async () => { await backend.pullFix(p, p.session!.id); return null })
  const merge = (p: PhonePullT) => {
    if (armed !== pullSeen(p)) { setArmed(pullSeen(p)); setNote(null); return }
    void act(p, async () => t(lang, (await backend.pullMerge(p)).queued ? 'pulls.queued' : 'pulls.merged', { base: p.base }))
  }
  const problem = q.data?.problem === 'gh_auth' ? t(lang, 'pulls.ghAuth') : q.data?.problem === 'gh_missing' ? t(lang, 'pulls.ghMissing') : q.data?.problem || q.error ? t(lang, 'pulls.ghOffline', { time: formatSynced(q.data?.at ?? 0, Date.now(), lang) }) : null
  const said = (key: string) => note?.key === key ? <Txt testID="pulls-note" role="meta" tone="inkSoft" accessibilityLiveRegion="polite">{note.text}</Txt> : null

  return (
    <SafeAreaView edges={['top', 'bottom']} style={{ flex: 1, backgroundColor: c.paper }}>
      <TopBar title={t(lang, 'pulls.title')} onBack={() => (router.canGoBack() ? router.back() : router.replace('/'))} />
      <View style={{ paddingHorizontal: space.xl }}><ConnectionNotice /></View>
      <ScrollView contentContainerStyle={{ paddingHorizontal: space.xl, paddingBottom: space.xl }}>
        {!q.data && q.error ? <View style={{ gap: space.m, paddingVertical: space.l }}>
          <Txt testID="pulls-unavailable" role="bubble" tone="inkSoft">{t(lang, code === 'gh_auth' ? 'pulls.ghAuth' : code === 'gh_missing' ? 'pulls.ghMissing' : 'pulls.unavailable')}</Txt>
          <Button kind="secondary" testID="pulls-retry" label={t(lang, 'common.retry')} onPress={() => void q.refresh()} />
        </View> : !q.data ? <View style={{ paddingVertical: space.l }}><BusyIndicator testID="pulls-loading" label={t(lang, 'progress.loading')} /></View> : <>
          {problem ? <Txt testID="pulls-problem" role="meta" tone="inkSoft" style={{ paddingVertical: space.m }}>{problem}</Txt> : null}
          {/* 合掉的那条已经不在列表里了,结果说在顶上 */}
          {note && !byKey.has(note.key) ? <View style={{ paddingVertical: space.m }}>{said(note.key)}</View> : null}
          {rows.length === 0 ? <Txt testID="pulls-empty" role="bubble" tone="inkSoft" style={{ paddingVertical: space.l }}>{t(lang, 'pulls.empty')}</Txt> : rows.map(r => {
            const p = byKey.get(r.key)!, shown = open === r.key, off = !online || busy !== null, id = `${p.number}`
            return <View key={r.key} testID={`pulls-row-${id}`} style={{ paddingVertical: space.s }}>
              <Pressable testID={`pulls-details-${id}`} accessibilityRole="button" accessibilityLabel={`${r.title}, ${r.line}`} accessibilityState={{ expanded: shown }}
                onPress={() => { setOpen(shown ? null : r.key); setArmed(null) }} style={({ pressed }) => ({ minHeight: 56, flexDirection: 'row', alignItems: 'center', gap: space.m, opacity: pressed ? 0.7 : 1 })}>
                <Icon name={r.red ? 'alert' : r.merge ? 'done' : 'clock'} color={r.red ? c.bad : c.inkSoft} />
                <View style={{ flex: 1, gap: space.xs }}>
                  <Txt role="body" content="user">{r.title}</Txt>
                  <Txt role="meta" tone={r.red ? 'bad' : 'inkSoft'}>{r.line}</Txt>
                </View>
                <Icon name={shown ? 'chevronDown' : 'chevronRight'} size={16} color={c.inkSoft} />
              </Pressable>
              {shown ? <View style={{ gap: space.m, paddingTop: space.s, paddingBottom: space.m }}>
                {r.failing ? <Txt role="meta" tone="inkSoft">{r.failing}</Txt> : null}
                {r.noSession ? <Txt role="meta" tone="inkSoft">{t(lang, 'pulls.noSession')}</Txt> : null}
                {r.sent ? <Txt testID={`pulls-sent-${id}`} role="meta" tone="inkSoft" accessibilityLiveRegion="polite">{r.sent}</Txt> : null}
                {r.fix ? <Button kind="primary" testID={`pulls-fix-${id}`} label={r.fix} disabled={off} busy={busy === r.key} onPress={() => fix(p)} /> : null}
                {r.merge ? <Button kind="primary" testID={`pulls-merge-${id}`} label={t(lang, armed === pullSeen(p) ? 'pulls.mergeConfirm' : 'pulls.merge', { base: p.base })} disabled={off} busy={busy === r.key} onPress={() => merge(p)} /> : null}
                {p.session ? <Button kind="secondary" testID={`pulls-session-${id}`} label={t(lang, 'pulls.openSession')} onPress={() => router.push(`/terminal/${encodeURIComponent(p.session!.id)}`)} /> : null}
                <Button kind="secondary" testID={`pulls-github-${id}`} label={t(lang, 'pulls.github')} onPress={() => void Linking.openURL(p.url).catch(() => {})} />
              </View> : null}
              {said(r.key)}
            </View>
          })}
        </>}
      </ScrollView>
    </SafeAreaView>
  )
}
