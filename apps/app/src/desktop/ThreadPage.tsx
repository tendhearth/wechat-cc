// 桌面对话区的新画面:一条的样子和手机同一份(ui/ChatMessage.tsx)。
// 这里只画;消息从哪来、滚到哪、点开以后做什么都归桌面(apps/desktop/src/modules/{converse,converse-reading,shared-thread}.js)。
import { Component, createElement, memo, useState, type ReactNode } from 'react'
import { Image, Pressable, View, type ViewProps } from 'react-native'
import { t, type Lang } from '../i18n'
import { LangOverrideCtx } from '../i18n/useLang'
import { ChatMessage } from '../ui/ChatMessage'
import { Icon } from '../ui/Icon'
import { componentAppearance, radius, space } from '../ui/tokens'
import { Txt } from '../ui/Txt'
import type { ThreadActions, ThreadAttachment, ThreadRow } from './thread-types'

const MIN = componentAppearance.button.compactHeight

function Tap({ id, label, onPress, children }: { id: string; label: string; onPress(): void; children?: ReactNode }) {
  return <Pressable testID={id} accessibilityRole="button" accessibilityLabel={label} onPress={onPress}
    style={({ pressed }) => ({ minHeight: MIN, flexDirection: 'row', alignItems: 'center', gap: space.s, maxWidth: '100%', opacity: pressed ? 0.7 : 1 })}>
    {children ?? <Txt role="small" tone="inkSoft">{label}</Txt>}
  </Pressable>
}

const STICKER = 120, PICTURE = { width: 360, height: 420, narrow: 160 }
/** 画多大:小图不放大;又长又窄的(整页截图)留够宽,只露最上面一段,点开看全。full:整张图有多高。 */
export function pictureBox(w: number, h: number): { width: number; height: number; full: number } {
  const scale = Math.min(1, PICTURE.width / w, PICTURE.height / h)
  const width = Math.round(w * scale < Math.min(w, PICTURE.narrow) ? Math.min(w, PICTURE.narrow * 1.5) : w * scale)
  const full = Math.max(1, Math.round(h * width / w))
  return { width, height: Math.min(full, PICTURE.height), full }
}

/** 图直接画出来,点一下放大;还没取到时占着位置。 */
function Picture({ a, name, lang, onOpen }: { a: ThreadAttachment & { picture: Exclude<NonNullable<ThreadAttachment['picture']>, 'missing'> }; name: string; lang: Lang; onOpen(): void }) {
  const zh = lang === 'zh-Hans', sticker = a.kind === 'sticker', p = a.picture
  const label = `${zh ? '打开图片' : 'Open image'} ${name}`
  if (p === 'wanted') return <View testID="thread-picture-wait" {...{ dataSet: { pictureWanted: String(a.index) } } as unknown as ViewProps}
    style={{ minHeight: sticker ? STICKER : MIN, minWidth: STICKER, justifyContent: 'center' }}><Txt role="small" tone="inkSoft" content="user">{name}</Txt></View>
  const box = sticker ? { width: STICKER, height: STICKER, full: STICKER } : pictureBox(p.width, p.height)
  return <Pressable testID="thread-picture" accessibilityRole="imagebutton" accessibilityLabel={label} onPress={onOpen}
    style={({ pressed }) => ({ width: box.width, height: box.height, maxWidth: '100%', overflow: 'hidden', ...(sticker ? {} : { borderRadius: radius.nav }), opacity: pressed ? 0.85 : 1 })}>
    <Image source={{ uri: p.src }} style={{ width: '100%', height: box.full }} resizeMode="contain" />
  </Pressable>
}

function Attachments({ id, items, lang, on }: { id: number; items: ThreadAttachment[]; lang: Lang; on: ThreadActions }) {
  const zh = lang === 'zh-Hans'
  return <View testID="thread-attachments" style={{ gap: space.xs, maxWidth: '88%' }}>
    {items.map(a => a.kind === 'voice'
      ? <Tap key={a.index} id="thread-voice" label={t(lang, 'chat.voicePlay', { text: a.text })} onPress={() => on.playVoice(id, a.index)}>
          <Txt role="small" tone="accent">▶</Txt><Txt role="small">{t(lang, 'chat.voice')}</Txt>
          <Txt role="small" tone="inkSoft" content="user" style={{ flexShrink: 1 }}>{a.text}</Txt>
        </Tap>
      : a.kind === 'sticker' && a.image
        ? <Image key={a.index} testID="thread-sticker" accessibilityLabel={t(lang, 'chat.sticker', { label: a.label })} source={{ uri: a.image }} style={{ width: 120, height: 120 }} resizeMode="contain" />
        : a.picture && a.picture !== 'missing'
        ? <View key={a.index} style={{ alignItems: 'flex-start' }}>
            <Picture a={{ ...a, picture: a.picture }} name={a.kind === 'file' ? a.name : a.label} lang={lang} onOpen={() => on.openAttachment(id, a.index)} />
            {a.kind === 'file' && a.ref ? <Tap id="thread-reveal" label={zh ? '在访达中显示' : 'Show in Finder'} onPress={() => on.reveal(a.ref!)} /> : null}
          </View>
        : <View key={a.index} testID={`thread-${a.kind}`} style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', columnGap: space.m }}>
            {a.kind === 'file' ? <><Icon name="file" /><Txt role="small" content="user" selectable style={{ flexShrink: 1 }}>{a.name}</Txt></>
              : <Txt role="small" tone="inkSoft">{t(lang, 'chat.stickerOnline', { label: a.label })}</Txt>}
            {a.canOpen ? <Tap id="thread-open" label={a.kind === 'file' ? (zh ? '打开文件' : 'Open file') : (zh ? '打开图片' : 'Open image')} onPress={() => on.openAttachment(id, a.index)} /> : null}
            {a.kind === 'file' && a.ref ? <Tap id="thread-reveal" label={zh ? '在访达中显示' : 'Show in Finder'} onPress={() => on.reveal(a.ref!)} /> : null}
          </View>)}
  </View>
}

/** 复制好了就在原处说一声,指针离开再来又是「复制」。 */
function Copy({ lang, run }: { lang: Lang; run(): Promise<boolean> }) {
  const zh = lang === 'zh-Hans'
  const [done, setDone] = useState(false)
  const label = done ? (zh ? '已复制' : 'Copied') : (zh ? '复制' : 'Copy')
  return <View {...{ onMouseLeave: () => setDone(false) } as unknown as ViewProps}>
    <Tap id="thread-copy" label={label} onPress={() => { void run().then(setDone) }} />
  </View>
}

/** 自己这次发的图和文件(只有这次打开期间有原件)。 */
function Sent({ row, lang, on }: { row: Extract<ThreadRow, { kind: 'message' }>; lang: Lang; on: ThreadActions }) {
  const zh = lang === 'zh-Hans'
  return <View style={{ flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'flex-end', gap: space.s, maxWidth: '88%' }}>
    {row.images.map((uri, i) => <Pressable key={uri} testID="thread-sent-image" accessibilityRole="button" accessibilityLabel={zh ? '打开你发的图片' : 'Open the image you sent'} onPress={() => on.openImage(row.id, i)}>
      <Image source={{ uri }} style={{ width: 120, height: 120, borderRadius: radius.nav }} resizeMode="cover" />
    </Pressable>)}
    {row.files.map((f, i) => f.canOpen
      ? <Tap key={i} id="thread-sent-file" label={t(lang, 'chat.fileOpen', { name: f.name })} onPress={() => on.openLocalFile(row.id, i)}><Icon name="file" /><Txt role="small" content="user">{f.name}</Txt></Tap>
      : <Txt key={i} role="small" content="user">{f.name}</Txt>)}
  </View>
}

/** 时间、来源、朗读平时不显(放在两条之间的空当里,两条之间的间距 = 它的高度);指着这一条、键盘走到它、或者没有指针时才显。 */
export const THREAD_CSS = [
  '[data-message-foot]{opacity:0;transition:opacity .12s}',
  '[data-message]:hover>[data-message-foot]{opacity:1}',
  // 只认键盘走到的:用鼠标点过一次「过程」,焦点还在那儿,不该一直显着。单独一条:不认 :has 的老系统只丢这一条。
  '[data-message]:has(:focus-visible)>[data-message-foot]{opacity:1}',
  '@media (hover:none){[data-message-foot]{opacity:1}}',
]

function Row({ row, lang, on }: { row: ThreadRow; lang: Lang; on: ThreadActions }) {
  if (row.kind === 'slot') return createElement('slot', { name: `row-${row.id}` })
  if (row.kind === 'line') return <Txt testID={`thread-line-${row.tone}`} role="small" tone={row.tone === 'error' ? 'bad' : 'inkSoft'} selectable accessibilityLiveRegion="polite" style={row.tone === 'pending' ? undefined : { textAlign: 'center' }}>{row.text}</Txt>
  const sent = row.images.length || row.files.length ? <Sent row={row} lang={lang} on={on} /> : null
  return <View style={{ gap: row.parts.length > 1 ? space.xl : space.s }}>
    {sent ? <View style={{ alignItems: 'flex-end' }}>{sent}</View> : null}
    {row.parts.map((p, i) => <ChatMessage key={i} surface="desktop" b={p.bubble} caption={p.caption} providers={row.providers} lang={lang}
      above={p.place ? <Tap id="thread-place" label={p.place.name} onPress={() => on.openPlace(p.place!.key)} /> : null}
      attachments={p.attachments.length ? <Attachments id={row.id} items={p.attachments} lang={lang} on={on} /> : null}
      tools={p.bubble.text.trim() ? <>
        <Copy lang={lang} run={() => on.copy(row.id, p.part)} />
        {p.speak ? <Tap id="thread-speak" label={lang === 'zh-Hans' ? '朗读' : 'Read aloud'} onPress={() => on.speak(row.id, p.part)} /> : null}
      </> : null} />)}
  </View>
}

/** 没变的那一条不重画:选着的字、展开的过程、键盘焦点都留着(后台每秒会送一次)。 */
const Item = memo(function Item({ row, lang, on }: { row: ThreadRow; sig: string; lang: Lang; on: ThreadActions }) {
  const mark = { dataSet: { converseMessage: String(row.id) } } as unknown as ViewProps
  return <View style={{ gap: space.xl }}>
    {row.day ? <Txt testID="thread-day" role="caption" tone="inkSoft" style={{ textAlign: 'center' }}>{row.day}</Txt> : null}
    <View {...mark}><Row row={row} lang={lang} on={on} /></View>
  </View>
}, (a, b) => a.sig === b.sig && a.lang === b.lang && a.on === b.on)

/** 画崩了 ⇒ 告诉桌面,它换回原来的画面;不把人留在空白里。 */
export class ThreadBoundary extends Component<{ onFail(error: unknown): void; children: ReactNode }, { failed: boolean }> {
  override state = { failed: false }
  static getDerivedStateFromError() { return { failed: true } }
  override componentDidCatch(error: unknown) { this.props.onFail(error) }
  override render() { return this.state.failed ? null : this.props.children }
}

export function ThreadPage({ rows, lang, on }: { rows: readonly ThreadRow[]; lang: Lang; on: ThreadActions }) {
  // 里面共用的小件自己问语言;桌面只有中文,不跟系统走。
  return <LangOverrideCtx.Provider value={lang}><View testID="thread" style={{ width: '100%', gap: space.xl }}>
    {rows.map(row => <Item key={row.id} row={row} sig={JSON.stringify(row)} lang={lang} on={on} />)}
  </View></LangOverrideCtx.Provider>
}
