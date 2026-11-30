import { NotebookBody, NotebookDay, type NotebookEntryT } from '@wechat-cc/protocol'
import { useFocusEffect, useLocalSearchParams, useRouter } from 'expo-router'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { AppState, Keyboard, KeyboardAvoidingView, Modal, Platform, Pressable, ScrollView, StyleSheet, useWindowDimensions, View, type TextLayoutEvent, type TextStyle } from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'
import { t, type Lang } from '../i18n'
import { useLang } from '../i18n/useLang'
import { useBackendCtx } from '../state/BackendProvider'
import { useNotebook } from '../state/notebook'
import { isNotebookReply, notebookMail, notebookReplyVisible } from '../state/notebook-mail'
import { IconButton } from '../ui/IconButton'
import { useMotionEnabled } from '../ui/motion'
import { useNotebookPen } from '../ui/useNotebookPen'
import { TextField } from '../ui/TextField'
import { space } from '../ui/tokens'
import { TopBar } from '../ui/TopBar'
import { Txt } from '../ui/Txt'
import { useTheme } from '../ui/useTheme'
import { NOTEBOOK_UNSAVED_MS, notebookDate, notebookLineKey, notebookLines, notebookNeighbors, notebookSignature } from '../view/notebook'

const LINE = 36
const ownerText = { fontSize: 17, lineHeight: LINE, includeFontPadding: false, letterSpacing: 0 }
const ccText = { ...ownerText, fontSize: 19 }
const metaText = { lineHeight: LINE, includeFontPadding: false }

function Rules({ height, line }: { height: number; line: number }) {
  const { c } = useTheme()
  const offset = line * (LINE - 4) / LINE
  return (
    <View testID="notebook-rules" pointerEvents="none" accessible={false} accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={StyleSheet.absoluteFill}>
      {Array.from({ length: Math.max(0, Math.ceil((height - offset) / line)) }, (_, i) => <View key={i} style={{
        position: 'absolute', left: 0, right: 0, top: i * line + offset, height: StyleSheet.hairlineWidth, backgroundColor: c.hair,
      }} />)}
    </View>
  )
}

function WordButton({ label, children, testID, disabled, emphasis, destructive, onPress }: {
  label: string; children?: string; testID?: string; disabled?: boolean; emphasis?: boolean; destructive?: boolean; onPress(): void
}) {
  return <Pressable accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ disabled }}
    testID={testID} disabled={disabled} onPress={onPress} hitSlop={emphasis ? 4 : undefined}
    style={{ minHeight: emphasis ? LINE : 44, minWidth: children ? 36 : undefined, justifyContent: 'center', alignItems: 'center', opacity: disabled ? 0.4 : 1 }}>
    <Txt role={children || destructive ? 'item' : 'meta'} tone={destructive ? 'bad' : emphasis ? 'accent' : 'inkSoft'}>{children ?? label}</Txt>
  </Pressable>
}

export default function Notebook() {
  const { backend, boundPairing } = useBackendCtx()
  const { day } = useLocalSearchParams<{ day?: string }>()
  const openingDay = NotebookDay.safeParse(day)
  // The old native input must lose its draft and focus when the paired computer changes.
  const instance = useNotebook()
  return <NotebookScreen key={instance.notebook.id} {...instance} backend={backend}
    openingDay={openingDay.success ? openingDay.data : undefined} mailEnabled={backend.mode === 'demo' || boundPairing !== null} />
}

const foreground = () => AppState.currentState === 'active'

function NotebookScreen({ notebook, value, backend, openingDay, mailEnabled }: ReturnType<typeof useNotebook> & {
  backend: ReturnType<typeof useBackendCtx>['backend']; openingDay?: string; mailEnabled: boolean
}) {
  const lang = useLang()
  const line = LINE * useWindowDimensions().fontScale
  const { c } = useTheme()
  const router = useRouter()
  const active = useRef(false)
  const [clock, setClock] = useState(Date.now)
  const [ref, setRef] = useState<{ id: string; day: string }>()
  const [menu, setMenu] = useState<NotebookEntryT>()
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [deleteFailed, setDeleteFailed] = useState(false)
  const menuOpen = useRef(false)
  const [, recheckVisibility] = useState(0)
  const [keyboard, setKeyboard] = useState(false)
  const [composeHeight, setComposeHeight] = useState(0)
  const seenCc = useRef(new Set<string>())
  const pen = useNotebookPen(value.pen, value.penPending)
  const motion = useMotionEnabled()
  const today = value.day === value.today
  const ruled = value.paper === 'ruled'
  const { previous, next } = notebookNeighbors(value.day, value.days)
  const pending = new Map(value.pending.map(row => [row.clientId, row]))
  const saveable = NotebookBody.safeParse(value.draft).success
  const mail = notebookMail(backend)
  const notebookVisible = useCallback(() => mailEnabled && active.current && !menuOpen.current, [mailEnabled])
  const retrySeen = useCallback(() => { void mail.flush(notebookVisible, foreground) }, [mail, notebookVisible])

  // 只有从「有回信」进来、带着那一天时才翻页;平时打开不碰选中的那一天(离线时要能恢复上次存下的那一页)。
  useLayoutEffect(() => { if (openingDay) notebook.open(openingDay) }, [notebook, openingDay])

  useFocusEffect(useCallback(() => {
    active.current = true
    const isActive = () => active.current && AppState.currentState !== 'background'
    const sync = () => {
      if (!isActive()) return
      void notebook.refresh()
      void notebook.flush(isActive)
      retrySeen()
      recheckVisibility(value => value + 1)
    }
    let epoch: number | undefined
    const off = backend.onConnection(connection => {
      if (connection.state !== 'online' || epoch === connection.epoch) return
      epoch = connection.epoch
      queueMicrotask(sync)
    })
    const appState = AppState.addEventListener('change', state => { if (state === 'active') sync() })
    const reads = setInterval(() => { if (isActive()) { void notebook.refresh(); retrySeen() } }, 60_000)
    const writes = setInterval(() => { if (isActive()) void notebook.flush(isActive) }, 30_000)
    sync()
    return () => {
      active.current = false
      off()
      appState.remove()
      clearInterval(reads)
      clearInterval(writes)
    }
  }, [backend, notebook, retrySeen]))

  useEffect(() => {
    const show = Keyboard.addListener('keyboardDidShow', () => setKeyboard(true))
    const hide = Keyboard.addListener('keyboardDidHide', () => setKeyboard(false))
    return () => { show.remove(); hide.remove() }
  }, [])

  useEffect(() => {
    const deadline = Math.min(...value.pending.map(row => row.createdAt + NOTEBOOK_UNSAVED_MS).filter(at => at > clock))
    if (!Number.isFinite(deadline)) return
    const timer = setTimeout(() => setClock(Date.now()), Math.max(0, deadline - Date.now()))
    return () => clearTimeout(timer)
  }, [value.pending, clock])

  const entries = notebookLines(value.entries, value.pending, value.day, value.today)
    .filter(entry => entry.author === 'owner' || (!today || !value.draft || seenCc.current.has(entry.id)))
  useEffect(() => {
    for (const entry of entries) if (entry.author === 'cc' && pen.ready) seenCc.current.add(entry.id)
  }, [entries, pen.ready])

  function turn(day?: string) {
    setRef(undefined)
    if (day !== value.today) Keyboard.dismiss()
    notebook.select(day)
  }

  function showMenu(entry?: NotebookEntryT) {
    menuOpen.current = !!entry
    setMenu(entry)
    setConfirmDelete(false)
    setDeleteFailed(false)
    if (!entry) retrySeen()
  }

  async function deleteLine() {
    if (!menu || deleting) return
    setDeleting(true)
    setDeleteFailed(false)
    const removed = await notebook.remove(menu)
    setDeleting(false)
    if (!removed) { setDeleteFailed(true); return }
    showMenu()
    void mail.refresh(foreground, true)
  }

  return (
    <SafeAreaView edges={keyboard ? ['top'] : ['top', 'bottom']} style={{ flex: 1, backgroundColor: c.paper }}>
      <TopBar title={t(lang, 'notebook.title')} onBack={() => router.canGoBack() ? router.back() : router.replace('/')} />
      <View style={styles.header}>
        <View style={styles.dateNav}>
          <WordButton testID="notebook-previous" label={t(lang, 'notebook.previous')} disabled={!previous} onPress={() => turn(previous)}>‹</WordButton>
          <Txt role="meta">{notebookDate(value.day, lang, value.today)}</Txt>
          <WordButton testID="notebook-next" label={t(lang, 'notebook.next')} disabled={!next} onPress={() => turn(next)}>›</WordButton>
        </View>
        <View style={styles.paperButtons}>
          <IconButton testID="notebook-plain-paper" name="file" label={t(lang, 'notebook.plain')} selected={!ruled} onPress={() => { if (ruled) void notebook.paper('plain') }} />
          <IconButton testID="notebook-ruled-paper" name="fileText" label={t(lang, 'notebook.ruled')} selected={ruled} onPress={() => { if (!ruled) void notebook.paper('ruled') }} />
        </View>
      </View>
      <Txt role="meta" tone="inkSoft" style={styles.strikeHint}>{t(lang, 'notebook.strikeHint')}</Txt>
      {!today ? <View style={styles.return}><WordButton testID="notebook-today" label={t(lang, 'notebook.back')} onPress={() => turn(value.today)} /></View> : null}
      <KeyboardAvoidingView style={styles.flex} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
        <NotebookPaper key={value.day} entries={entries} pending={pending} now={clock} lang={lang}
          timeZone={value.timeZone} pen={pen} ruled={ruled} line={line} follow={today} motion={motion} target={ref?.day === value.day ? ref : undefined}
          onVisibleReplies={ids => { void mail.observe(ids, notebookVisible, foreground) }}
          onLineActions={showMenu} onReference={(day, id) => { notebook.select(day); if (day !== value.today) Keyboard.dismiss(); setRef({ id, day }) }} />
        {today ? (
          <View onLayout={event => setComposeHeight(event.nativeEvent.layout.height)} style={styles.composer}>
            {ruled ? <Rules height={composeHeight} line={line} /> : null}
            <TextField testID="notebook-input" accessibilityLabel={t(lang, 'notebook.placeholder')}
              multiline submitBehavior="newline" value={value.draft} onChangeText={notebook.setDraft}
              placeholder={t(lang, 'notebook.placeholder')} style={[styles.input, { minHeight: line, maxHeight: line * 4 }]} />
            {saveable ? <WordButton testID="notebook-write" label={t(lang, 'notebook.write')} emphasis
              onPress={() => notebook.write(() => active.current && AppState.currentState !== 'background')} /> : null}
          </View>
        ) : null}
      </KeyboardAvoidingView>
      <Modal visible={!!menu} transparent animationType="none" onRequestClose={() => { if (!deleting) showMenu() }}>
        <View style={styles.flex}>
          <Pressable accessibilityLabel={t(lang, 'common.cancel')} style={{ flex: 1, backgroundColor: c.scrim }} onPress={() => showMenu()} disabled={deleting} />
          <SafeAreaView accessibilityViewIsModal edges={['bottom']} style={{ backgroundColor: c.paper, paddingHorizontal: space.xl }}>
            {confirmDelete ? <>
              <Txt role="item">{t(lang, 'notebook.deleteTitle')}</Txt>
              <Txt role="meta">{t(lang, 'notebook.deleteBody')}</Txt>
              {menu?.author === 'owner' ? <Txt role="meta">{t(lang, 'notebook.deleteCascade')}</Txt> : null}
              {deleteFailed ? <Txt role="meta" accessibilityLiveRegion="polite">{t(lang, 'notebook.deleteFailed')}</Txt> : null}
              <WordButton testID="notebook-delete-confirm" destructive label={t(lang, 'notebook.delete')} disabled={deleting} onPress={() => void deleteLine()} />
            </> : <>
              {menu?.author === 'owner' ? <WordButton label={t(lang, menu.struckAt === null ? 'notebook.strike' : 'notebook.restore')}
                onPress={() => { void notebook.strike(menu); showMenu() }} /> : null}
              <WordButton testID="notebook-delete" label={t(lang, 'notebook.delete')} onPress={() => setConfirmDelete(true)} />
            </>}
            <WordButton label={t(lang, 'common.cancel')} disabled={deleting} onPress={() => showMenu()} />
          </SafeAreaView>
        </View>
      </Modal>
    </SafeAreaView>
  )
}

function NotebookPaper({ entries, pending, now, lang, timeZone, pen, ruled, line, follow, motion, target, onVisibleReplies, onLineActions, onReference }: {
  entries: NotebookEntryT[]; pending: ReadonlyMap<string, { createdAt: number }>; now: number; lang: Lang; timeZone?: string;
  pen: ReturnType<typeof useNotebookPen>; ruled: boolean; line: number; follow: boolean; motion: boolean; target?: { id: string };
  onVisibleReplies(ids: string[]): void; onLineActions(entry: NotebookEntryT): void; onReference(day: string, id: string): void
}) {
  const { c } = useTheme()
  const [height, setHeight] = useState(0)
  const [flash, setFlash] = useState<string>()
  const scroll = useRef<ScrollView>(null)
  const positions = useRef(new Map<string, number>())
  const replyHeights = useRef(new Map<string, number>())
  const viewport = useRef({ top: 0, height: 0 })
  const frame = useRef<number | undefined>(undefined)
  const checkReplies = useRef<() => void>(() => {})
  const atEnd = useRef(true)
  const handled = useRef<typeof target>(undefined)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  const locate = useCallback(() => {
    if (!target) { handled.current = undefined; return }
    const y = positions.current.get(target.id)
    if (y === undefined || handled.current === target) return
    handled.current = target
    scroll.current?.scrollTo({ y: Math.max(0, y - line), animated: motion })
    if (motion) {
      setFlash(target.id)
      clearTimeout(timer.current)
      timer.current = setTimeout(() => setFlash(undefined), 1500)
    }
  }, [line, motion, target])
  useEffect(locate, [locate])
  useEffect(() => () => clearTimeout(timer.current), [])

  const scheduleVisibility = useCallback(() => {
    if (frame.current !== undefined) return
    frame.current = requestAnimationFrame(() => {
      frame.current = undefined
      checkReplies.current()
    })
  }, [])
  useLayoutEffect(() => {
    const replies = pen.ready ? entries.filter(isNotebookReply) : []
    checkReplies.current = () => {
      if (!viewport.current.height) return
      const ids = replies.flatMap(({ id }) => {
        const top = positions.current.get(id), height = replyHeights.current.get(id)
        return top !== undefined && height !== undefined
          && notebookReplyVisible(top, height, viewport.current.top, viewport.current.height) ? [id] : []
      })
      if (ids.length) onVisibleReplies(ids)
    }
    scheduleVisibility()
  }, [entries, onVisibleReplies, pen.ready, scheduleVisibility])
  useLayoutEffect(() => () => {
    if (frame.current !== undefined) cancelAnimationFrame(frame.current)
    frame.current = undefined
  }, [])

  return (
    <ScrollView ref={scroll} testID="notebook-paper" contentContainerStyle={styles.fill} keyboardShouldPersistTaps="handled"
      keyboardDismissMode={Platform.OS === 'ios' ? 'interactive' : 'on-drag'} scrollEventThrottle={32}
      onLayout={event => {
        viewport.current.height = event.nativeEvent.layout.height
        scheduleVisibility()
      }}
      onScroll={event => {
        const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent
        atEnd.current = contentSize.height - layoutMeasurement.height - contentOffset.y < line * 2
        viewport.current = { top: contentOffset.y, height: layoutMeasurement.height }
        scheduleVisibility()
      }}
      onContentSizeChange={() => {
        if (target) locate()
        else if (follow && atEnd.current) scroll.current?.scrollToEnd({ animated: false })
      }}>
      <View testID="notebook-sheet" style={[styles.sheet, { paddingTop: line }]} onLayout={event => setHeight(event.nativeEvent.layout.height)}>
        {ruled ? <Rules height={height} line={line} /> : null}
        {entries.map((entry, i) => {
          const key = notebookLineKey(entry)
          const waiting = pending.get(key)
          const lineActions = waiting ? undefined : () => onLineActions(entry)
          const linePress = {
            accessibilityLabel: entry.body,
            onLongPress: lineActions,
            accessibilityActions: lineActions ? [{ name: 'longpress', label: t(lang, 'notebook.lineActions') }] : undefined,
            onAccessibilityAction: lineActions,
          }
          const signature = notebookSignature(entry, entries[i + 1], lang, timeZone)
          const cc = entry.author === 'cc'
          const reference = entry.refDay && entry.refId ? { day: entry.refDay, id: entry.refId } : undefined
          if (cc && !pen.ready) return null
          return <View key={key} onLayout={event => {
            positions.current.set(entry.id, event.nativeEvent.layout.y)
            if (entry.id === target?.id) locate()
            scheduleVisibility()
          }} style={[cc && styles.cc, { marginBottom: line }, flash === entry.id && motion ? { backgroundColor: c.hair } : undefined]}>
            {cc ? <>
              <Pressable {...linePress} onLayout={isNotebookReply(entry) ? event => {
                replyHeights.current.set(entry.id, event.nativeEvent.layout.height)
                scheduleVisibility()
              } : undefined}><PenText line={line} body={entry.body} family={pen.family} color={pen.color} /></Pressable>
              {signature ? <PenText line={line} body={signature} family={pen.family} color={pen.color} signature /> : null}
              {reference ? <Pressable accessibilityRole="button" onPress={() => onReference(reference.day, reference.id)}>
                <Txt role="meta" tone="inkSoft" style={styles.reference}>{reference.day === entry.day
                  ? t(lang, 'notebook.referenceAbove')
                  : t(lang, 'notebook.reference', { date: notebookDate(reference.day, lang) })}</Txt>
              </Pressable> : null}
            </> : (
              <Pressable {...linePress} disabled={!lineActions} style={styles.ownerRow}>
                <Txt content="user" testID="notebook-owner-line" tone={entry.struckAt === null ? 'ink' : 'inkSoft'}
                  style={[ownerText, styles.flex, entry.struckAt === null ? undefined : styles.struck]}>{entry.body}</Txt>
                {waiting && now - waiting.createdAt >= NOTEBOOK_UNSAVED_MS
                  ? <Txt role="meta" tone="inkSoft" style={styles.unsaved}>{t(lang, 'notebook.unsaved')}</Txt> : null}
              </Pressable>
            )}
          </View>
        })}
      </View>
    </ScrollView>
  )
}

function PenText({ body, family, color, line, signature = false }: { body: string; line: number; family?: ReturnType<typeof useNotebookPen>['family']; color?: string; signature?: boolean }) {
  const testID = signature ? undefined : 'notebook-cc-line'
  const face = { ...ccText, fontSize: signature ? 14 : 19, color }
  if (family) return <Txt content="user" testID={testID} style={{ ...face, fontFamily: family }}>{body}</Txt>
  return <SlantedText body={body} testID={testID} face={face} line={line} />
}

function SlantedText({ body, testID, face, line }: { body: string; testID?: string; face: TextStyle; line: number }) {
  const [lines, setLines] = useState<string[]>([])
  const penStyle: TextStyle = { ...face, fontFamily: 'NotoSerifSC-Regular' }
  function measure(event: TextLayoutEvent) {
    const next = event.nativeEvent.lines.map(line => line.text.replace(/[\r\n]+$/, ''))
    setLines(previous => previous.length === next.length && previous.every((line, i) => line === next[i]) ? previous : next)
  }
  return (
    <View accessible accessibilityLabel={body} testID={testID} style={lines.length ? { height: lines.length * line } : undefined}>
      <Txt content="user" accessible={false} importantForAccessibility="no" style={[penStyle, lines.length ? styles.measure : styles.unmeasuredPen]}
        onTextLayout={measure}>{body}</Txt>
      <View pointerEvents="none" accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={StyleSheet.absoluteFill}>
        {lines.map((text, i) => <Txt key={i} content="user" numberOfLines={1} style={[penStyle, styles.slant, { top: i * line }]}>
          {text}
        </Txt>)}
      </View>
    </View>
  )
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  fill: { flexGrow: 1 },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: space.l },
  strikeHint: { paddingHorizontal: space.xl },
  paperButtons: { flexDirection: 'row', gap: space.xs },
  dateNav: { flexDirection: 'row', alignItems: 'center' },
  return: { alignItems: 'flex-start', paddingHorizontal: space.xl },
  sheet: { flexGrow: 1, paddingHorizontal: space.xl },
  cc: { marginLeft: 32 },
  ownerRow: { flexDirection: 'row', gap: space.s, alignItems: 'flex-start' },
  struck: { textDecorationLine: 'line-through' },
  reference: { ...metaText, textDecorationLine: 'underline' },
  unsaved: { ...metaText, opacity: 0.55 },
  composer: { flexDirection: 'row', alignItems: 'flex-end', gap: space.s, paddingHorizontal: space.xl },
  input: { ...ownerText, flex: 1, padding: 0, textAlignVertical: 'top' },
  measure: { opacity: 0 },
  unmeasuredPen: { transform: [{ skewX: '-9deg' }] },
  slant: { position: 'absolute', left: 0, right: 0, transform: [{ skewX: '-9deg' }] },
})
