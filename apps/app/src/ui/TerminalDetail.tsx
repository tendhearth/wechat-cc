import { rememberReference } from '../state/conversation-references'
import { useRouter } from 'expo-router'
import { useEffect, useRef, useState } from 'react'
import { KeyboardAvoidingView, Platform, Pressable, ScrollView, View } from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'
import { t } from '../i18n'
import { useLang } from '../i18n/useLang'
import { useBackendCtx } from '../state/BackendProvider'
import { pairingGen } from '../state/drafts'
import { useTerminalActions, useTerminalActivity, useTerminalSessions } from '../state/useTerminal'
import { Button } from '../ui/Button'
import { ConnectionNotice } from '../ui/ConnectionNotice'
import { StatusWord } from '../ui/MatterRow'
import { terminalStatusKey } from '../view/status'
import { space } from '../ui/tokens'
import { TopBar } from './TopBar'
import { DirectHeader } from './DirectHeader'
import { DirectComposer } from './DirectComposer'
import { ImageTray } from './ImageTray'
import type { PickedImage } from '../state/image-upload'
import { advanceOutgoing, dropOutgoing, onTheWay, sendOutgoing, useOutgoing } from '../state/terminal-outbox'
import { SayOutgoing } from './SayOutgoing'
import { directHeaderView } from '../view/direct-header'
import { useMatterSay } from '../state/matter-say'
import { DiffLine } from './DiffLine'
import { SessionImages } from './SessionImages'
import { Txt } from '../ui/Txt'
import { TerminalPermission } from './TerminalPermission'
import { useTheme } from '../ui/useTheme'
import { Icon } from '../ui/Icon'
import { canSayTo, relAgo, stepLabel, terminalErrorKey, terminalRow } from '../view/terminal'
import { nextSayView, sayNote, SAY_FAST_POLL_MS, type SayTrack, type SayView } from '../view/terminal-say'

/** 手机上说一句最多这么长(同 daemon 的 PHONE_CLI_SAY_MAX)。 */
const SAY_MAX = 4000
/** 一句最多带这么多张图(同 daemon 的 SAY_PICTURES_MAX)。 */
const SAY_IMAGES_MAX = 4

// 一条终端会话的详情(M4c 起是一件 kind='terminal' 的事的详情页:/matter/<id> 按 kind 画这个;/terminal/<会话> 只剩跳转)。
// 一条终端会话(2026-10-14):最后一句、等批准的那一项(能拍就拍),和「接着说一句」。
// 说一句走的是微信「@码」同一条路:收下即回,跑完的结果成为这里的「最后一句」。在跑 / 在等批准时不能说。
// 看着它跑(2026-10-17):读得到过程就显示最近几步(最后一句就在里面),在跑时最后一步标「正在」;读不到退回最后一句。
// 送进窗口(2026-10-20):daemon 只回收下、后台送;拿 say_id 对会话行的 last_say 才说送到 / 没送进去,在送时 2 秒拉一次、最多一分钟。
export function TerminalDetail({ sessionId, projectPath }: { sessionId: string; projectPath?: string | null }) {
  const { c } = useTheme()
  const lang = useLang()
  const router = useRouter()
  const id = sessionId
  const { store, backend } = useBackendCtx()
  useEffect(() => { rememberReference(backend, id, 'terminal') }, [backend, id])
  // A late result belongs to the session and backend that submitted it, even if navigation returns here.
  const view = useRef({ id, store })
  if (view.current.id !== id || view.current.store !== store) view.current = { id, store }
  const alive = useRef(true)
  useEffect(() => { alive.current = true; return () => { alive.current = false } }, [])
  const actions = useTerminalActions()
  const activity = useTerminalActivity(id)
  const say = useMatterSay({kind:'terminal',sessionId:id})
  const {text,setText:setTextState}=say
  const draftRevision = useRef(0)
  const setText = (value: string) => { draftRevision.current++; setTextState(value) }
  const [stopRun,setStopRun]=useState<string|null>(null)
  const [note, setNote] = useState<string | null>(null)
  // 要一起发的图:只在这一屏里;点了发送就连字一起搬到「在送的那一句」(terminal-outbox.ts)
  const [images, setImages] = useState<PickedImage[]>([])
  useEffect(() => { setImages([]) }, [id, backend])
  const addImages = async () => {
    const { pickImages } = await import('../net/image-pick')
    const owner = view.current, r = await pickImages(SAY_IMAGES_MAX - images.length)
    if (!r || !alive.current || view.current !== owner) return
    setImages(cur => [...cur, ...r.images].slice(0, SAY_IMAGES_MAX))
    setNote(r.skipped === 'too_large' ? t(lang, 'images.tooLarge') : r.skipped === 'unsupported' ? t(lang, 'images.unsupported') : null)
  }
  // 刚说的那一句:发出时记下,之后随列表与时钟往前走(定下就不再改)
  const [track, setTrack] = useState<SayTrack | null>(null)
  const [said, setSaid] = useState<SayView | null>(null)
  const [tick, setTick] = useState(0)
  const sendingLive = said?.kind === 'sending'
  const out = useOutgoing(id)
  const terminal = useTerminalSessions({ sessionId: id, ...(sendingLive || onTheWay(out) ? { fastMs: SAY_FAST_POLL_MS } : {}) })
  // 点开的那几步(按「时间|这一步」记,4 秒刷新不收起)
  const [open, setOpen] = useState<Record<string, boolean>>({})
  const s = terminal.sessions.find(x => x.session_id === id)
  const row = s ? terminalRow(s, Date.now(), lang) : null
  const pending = s?.status === 'waiting' ? s.pending : null
  // 登记处的时间只在 hook 事件时更新;一轮跑很久时过程里的时间更新 ⇒ 页头取较新的那个,也不算「有一阵没动静」。
  const newest = activity.items.reduce((m, i) => (i.at !== null && i.at > m ? i.at : m), s?.last_event_at ?? 0)
  const fresher = !!s && newest > s.last_event_at
  const ago = fresher ? relAgo(newest, Date.now(), lang) : row?.ago
  const sayOpen = !!row && canSayTo(row.status, row.live) && terminal.online
  const sending = say.terminalPending === `cli:say:${id}`
  const last = s?.last_say
  useEffect(() => {
    if (track) setSaid(v => nextSayView(v, track, last, Date.now()))
  }, [track, last?.id, last?.state, last?.error, tick])
  useEffect(() => {
    advanceOutgoing(id, last, Date.now())
    const done = out && out.view.kind !== 'sending' && out.view.kind !== 'unconfirmed' && out.view.kind !== 'failed' ? out.view : null
    // 定下来了:那一条收掉,结果说在老地方
    if (done) { dropOutgoing(id); setNote(null); setTrack(null); setSaid(done) }
  }, [id, out, last?.id, last?.state, last?.error, tick])
  const ticking = sendingLive || onTheWay(out)
  // 在送时自己也走钟:列表不变也要按时改说「还没确认」
  useEffect(() => {
    if (!ticking) return
    const h = setInterval(() => setTick(x => x + 1), SAY_FAST_POLL_MS)
    return () => clearInterval(h)
  }, [ticking])
  const deciding = actions.pending === `cli:decide:${id}`

  const stop=async()=>{const run=s?.run_id;if(!run||!backend.cliStop)return;if(stopRun!==run){setStopRun(run);return}try{await backend.cliStop(id,run);setStopRun(null);await terminal.refresh()}catch{setNote(t(lang,'progress.stopFailed'))}}
  const shown = note ?? (said ? sayNote(said, lang) : null)

  const decide = async (d: 'allow' | 'deny', remember?: true) => {
    if (!s) return
    setNote(null); setTrack(null); setSaid(null)
    const { error: err, rule } = await actions.decide(s, d, remember)
    void terminal.refresh()
    setNote(err === null ? rule ? t(lang, 'approval.remembered', {rule}) : t(lang, d === 'allow' ? 'terminal.decided' : 'terminal.denied') : err === 'busy' ? null : t(lang, terminalErrorKey(err)))
  }
  const sayPictures = (words: string, pictures: readonly PickedImage[]) => {
    setNote(null); setTrack(null); setSaid(null)
    void sendOutgoing(backend, id, { text: words, images: pictures, live: !!row?.live, prevId: s?.last_say?.id ?? null }).finally(() => { void terminal.refresh() })
  }
  const canSend = sayOpen && !sending && !onTheWay(out) && (images.length ? !!row?.images && !out : !!text.trim())
  const send = async () => {
    const body = text.trim()
    if (!canSend || body.length > SAY_MAX) return
    if (images.length) { sayPictures(body, images); setText(''); setImages([]); return }
    const owner = view.current, atGen = pairingGen(), revision = draftRevision.current
    setNote(null); setTrack(null); setSaid(null)
    const prevId = s?.last_say?.id ?? null
    const live = !!row?.live
    const sentAt = Date.now()
    const { error: err, sayId } = await say.sendTerminal(id, body)
    void terminal.refresh()
    if (!alive.current || view.current !== owner || pairingGen() !== atGen) return
    if (err === null) {
      if (draftRevision.current === revision) setText('')
      setTrack({ sayId, live, sentAt, prevId })
    } else if (err !== 'busy') setNote(t(lang, terminalErrorKey(err)))
  }

  const direct = s ? directHeaderView(s,lang) : null
  const scrollRef = useRef<ScrollView>(null)
  // 往下翻着看过程时,上面那张等批准的卡片可能整张翻出去了:底下给一句,点了带回去。看得见就不给。
  const [askPassed, setAskPassed] = useState(false)
  const at = useRef({ y: 0, askEnd: Infinity, view: 0, content: Infinity })
  const measureAsk = (next: Partial<typeof at.current>) => {
    const now = Object.assign(at.current, next)
    // 内容变短(展开的步骤合上了)时页面自己退回去,系统不再报滚动位置:按能滚到的最远处算
    now.y = Math.min(now.y, Math.max(0, now.content - now.view))
    setAskPassed(now.y >= now.askEnd)
  }
  return (
    <SafeAreaView edges={['top', 'bottom']} style={{ flex: 1, backgroundColor: c.paper }}>
      {direct?<DirectHeader view={direct} onMore={()=>scrollRef.current?.scrollToEnd({animated:true})} onProject={()=>router.push('/topics')} />:<TopBar title={t(lang,'terminal.title')} onBack={()=>router.canGoBack()?router.back():router.replace('/')} />}
      <View style={{ paddingHorizontal: space.xl }}><ConnectionNotice />{s?.run_id&&backend.cliStop?<Button testID="terminal-stop" kind="secondary" label={t(lang,stopRun===s.run_id?'progress.stopConfirm':'progress.stop')} onPress={()=>void stop()} />:null}</View>
      <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
        <ScrollView ref={scrollRef} scrollEventThrottle={100} onScroll={e => measureAsk({ y: e.nativeEvent.contentOffset.y })} onLayout={e => measureAsk({ view: e.nativeEvent.layout.height })} onContentSizeChange={(_, content) => measureAsk({ content })} keyboardShouldPersistTaps="handled" contentContainerStyle={{ paddingHorizontal: space.xl, paddingBottom: space.xl, gap: space.l }}>
          {!row ? (
            <Txt testID="terminal-missing" role="bubble" tone="inkSoft" style={{ paddingTop: space.xl }}>
              {terminal.loaded ? t(lang, 'terminal.gone') : t(lang, 'sessions.loading')}
            </Txt>
          ) : (
            <>
              <View style={{ gap: space.s }}>
                <StatusWord status={terminalStatusKey(row.status)} testID="terminal-detail-status" />
                {!pending ? (
                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: space.s }}>
                    <Icon name="terminal" color={c.inkSoft} testID="terminal-detail-agent" />
                    <Txt testID="terminal-detail-meta" role="small" tone="inkSoft" style={{ flex: 1 }}>{`${row.source} · ${row.stale && !fresher ? t(lang, 'terminal.stale.hint') : ago}`}</Txt>
                  </View>
                ) : null}
              </View>
              {pending ? (
                <View style={{ gap: space.m }} onLayout={e => measureAsk({ askEnd: e.nativeEvent.layout.y + e.nativeEvent.layout.height })}>
                  <TerminalPermission key={`${id}:${pending.since}:${pending.hash ?? ''}`} pending={pending}
                    source={row.source} ago={ago} projectPath={projectPath || row.project} scroll={scrollRef} />
                  {row.actionable ? (
                    // 用词表:先不做在左(次要),允许这一步在右(主按钮),下面一行「只对这一次请求」
                    <View style={{ gap: space.s }}>
                      <View style={{ flexDirection: 'row', gap: space.m }}>
                        <View style={{ flex: 1 }}><Button kind="secondary" testID="terminal-detail-deny" label={t(lang, 'terminal.deny')} disabled={!terminal.online || deciding} onPress={() => void decide('deny')} /></View>
                        <View style={{ flex: 1 }}><Button kind="primary" testID="terminal-detail-allow" label={t(lang, 'terminal.allow')} busy={deciding} disabled={!terminal.online} onPress={() => void decide('allow')} /></View>
                      </View>
                      <Txt role="small" tone="inkSoft" style={{ textAlign: 'center' }}>{t(lang, 'approval.onlyThisRequest')}</Txt>
                      {pending.rememberRule ? <>
                        <Txt role="small" tone="inkSoft">{pending.rememberRule}</Txt>
                        <Button kind="secondary" testID="terminal-detail-remember" label={t(lang, 'approval.remember')} disabled={!terminal.online || deciding} onPress={() => void decide('allow', true)} />
                      </> : null}
                    </View>
                  ) : <Txt testID="terminal-detail-local" role="meta" tone="inkSoft">{t(lang, 'terminal.askedLocally')}</Txt>}
                </View>
              ) : null}
              {activity.items.length > 0 ? (
                <View testID="terminal-activity" style={{ gap: space.m }}>
                  <Txt role="meta" tone="inkSoft" accessibilityRole="header">{t(lang, 'terminal.activity')}</Txt>
                  <View style={{ gap: space.l }}>
                    {activity.items.map((it, i) => {
                      const now = row.status === 'running' && (!row.stale || fresher) && i === activity.items.length - 1 && it.kind === 'step'
                      const when = it.at === null ? '' : ` · ${relAgo(it.at, Date.now(), lang)}`
                      const images = it.kind === 'you' && it.id ? it.images ?? 0 : 0
                      const said = <Txt key={i} testID={it.kind === 'you' ? `terminal-activity-you-${i}` : undefined} role="bubble" content="user">{it.kind === 'you' ? t(lang, 'terminal.activityYou', { text: it.text }) : it.text}</Txt>
                      // 有图的按步的编号认:新的步进来、这一步往上挪,不重取
                      if (images > 0) return <View key={`p:${id}:${it.id}`} style={{ gap: space.s }}>{said}<SessionImages sessionId={id} stepId={it.id!} count={images} lang={lang} /></View>
                      if (it.kind !== 'step') return said
                      const label = `${now ? `${t(lang, 'terminal.activityNow')} · ` : ''}${it.error ? `${t(lang, 'terminal.activityFailed')} · ` : ''}${stepLabel(it, lang)}${when}`
                      const line = <Txt testID={now ? 'terminal-activity-now' : undefined} role="small" content="user" tone={it.error ? 'bad' : now ? 'ink' : 'inkSoft'}>{it.detail ? `${label}  ${open[`${it.at}|${it.text}`] ? '⌄' : '›'}` : label}</Txt>
                      if (!it.detail) return <View key={i}>{line}</View>
                      // 改文件 ⇒ diff(+ / - 行上色);命令 ⇒ 输出尾巴
                      const k = `${it.at}|${it.text}`, isDiff = /^(改|写|删) /.test(it.text)
                      return (
                        <View key={i} style={{ gap: space.s }}>
                          <Pressable testID={`terminal-step-${i}`} accessibilityRole="button" accessibilityState={{ expanded: !!open[k] }} accessibilityLabel={label} style={{ minHeight: 44, justifyContent: 'center' }} onPress={() => setOpen(o => ({ ...o, [k]: !o[k] }))}>{line}</Pressable>
                          {open[k] ? (
                            <View testID={`terminal-step-detail-${i}`} style={{ paddingVertical: space.s, gap: space.xs }}>
                              {it.detail.split('\n').map((l, j) => (
                                <DiffLine key={j} line={l} kind={isDiff && l.startsWith('+ ') ? 'add' : isDiff && l.startsWith('- ') ? 'remove' : undefined} />
                              ))}
                            </View>
                          ) : null}
                        </View>
                      )
                    })}
                  </View>
                </View>
              ) : (
                <View style={{ gap: space.s }}>
                  {activity.error === 'cli_session_remote' ? <Txt testID="terminal-activity-remote" role="meta" tone="inkSoft">{t(lang, 'terminal.activityRemote')}</Txt> : null}
                  <Txt role="meta" tone="inkSoft" accessibilityRole="header">{t(lang, 'terminal.lastSaid')}</Txt>
                  <Txt testID="terminal-detail-summary" role="bubble" content="user" tone={row.summary ? 'ink' : 'inkSoft'}>{row.summary ?? t(lang, 'terminal.noSummary')}</Txt>
                </View>
              )}
              {/* 没送进去也是灰字:daemon 的原话照抄,不当成红色的出错 */}
              {shown ? <Txt testID="terminal-detail-note" role="meta" tone="inkSoft" accessibilityLiveRegion="polite">{shown}</Txt> : null}
            </>
          )}
        </ScrollView>
        {row?.status === 'ended' && out ? <View style={{ paddingHorizontal: space.xl, paddingVertical: space.m }}><SayOutgoing out={out} lang={lang} canRetry={false} onRetry={() => {}} onDrop={() => dropOutgoing(id)} /></View> : null}
        {row && row.status !== 'ended' ? (
          <View style={{ paddingHorizontal: space.xl, paddingTop: space.m, paddingBottom: space.m, gap: space.s }}>
            {row.live ? <Txt testID="terminal-say-live" role="meta" tone="inkSoft">{t(lang, 'terminal.liveWindow')}</Txt> : null}
            {!canSayTo(row.status, row.live) ? <Txt testID="terminal-say-busy" role="meta" tone="inkSoft">{t(lang, row.status === 'waiting' ? 'terminal.sayWaiting' : 'terminal.sayBusy')}</Txt> : null}
            {pending && askPassed ? <Pressable testID="terminal-to-pending" accessibilityRole="button" style={{ minHeight: 44, justifyContent: 'center', alignSelf: 'flex-start' }} onPress={() => scrollRef.current?.scrollTo({ y: 0, animated: true })}>
              <Txt role="small" style={{ textDecorationLine: 'underline' }}>{t(lang, 'terminal.toPending')}</Txt>
            </Pressable> : null}
            {out ? <SayOutgoing out={out} lang={lang} canRetry={sayOpen && row.images && !sending} onRetry={() => sayPictures(out.text, out.images)} onDrop={() => dropOutgoing(id)} /> : null}
            {images.length && !row.images ? <Txt testID="terminal-say-no-images" role="meta" tone="inkSoft">{t(lang, 'terminal.sayNoImages')}</Txt> : null}
            {images.length ? <ImageTray testID="terminal-say-images" images={images} lang={lang} onRemove={gone => setImages(cur => cur.filter(i => i.id !== gone))} /> : null}
            {direct?<DirectComposer variant="chat" {...(row.images && images.length < SAY_IMAGES_MAX && !sending ? { onAdd: () => void addImages() } : {})} maxLength={SAY_MAX} testID="terminal-say" view={direct} text={text} onChangeText={setText} onSend={()=>void send()} disabled={!canSend} busy={sending}/>:null}
          </View>
        ) : null}
      </KeyboardAvoidingView>
    </SafeAreaView>
  )
}
