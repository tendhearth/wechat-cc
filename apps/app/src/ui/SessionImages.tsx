// 你在终端会话里贴的图(2027-01-02):跟在你说的那句下面,点一下全屏看。图在会话所在的那台电脑上,一张一张取(不一起抢同一条线);
// 取不到就说为什么,点一下再试。超过 INLINE_IMAGE_MAX_BYTES 的不自动取,点了才取。
import { useFocusEffect } from 'expo-router'
import { useCallback, useRef, useState } from 'react'
import { ActivityIndicator, Image, Pressable, View } from 'react-native'
import { t, type Lang } from '../i18n'
import { BackendError } from '../backend/types'
import { useBackendCtx } from '../state/BackendProvider'
import { downloadSessionImage, oneAtATime, type SessionPicture } from '../state/artifact-download'
import { bytesToBase64 } from '../state/image-upload'
import { INLINE_IMAGE_MAX_BYTES } from '../view/chat'
import { sessionPictureKey } from '../view/terminal'
import { sha256Hex, useFileOpener } from './FileViewer'
import { space } from './tokens'
import { Txt } from './Txt'
import { useTheme } from './useTheme'

export function SessionImages({ sessionId, stepId, count, lang }: { sessionId: string; stepId: string; count: number; lang: Lang }) {
  return (
    <View testID="terminal-pictures" style={{ flexDirection: 'row', flexWrap: 'wrap', gap: space.s }}>
      {Array.from({ length: count }, (_, i) => <Picture key={i} sessionId={sessionId} stepId={stepId} index={i} width={count > 1 ? 150 : 240} lang={lang} />)}
    </View>
  )
}

function Picture({ sessionId, stepId, index, width, lang }: { sessionId: string; stepId: string; index: number; width: number; lang: Lang }) {
  const { backend } = useBackendCtx()
  const { c } = useTheme()
  const id = `${sessionId}:${stepId}:${index}`
  const opener = useFileOpener(lang, id)
  const [got, setGot] = useState<(SessionPicture & { uri: string }) | null>(null)
  const [ratio, setRatio] = useState(3 / 4)
  const [failed, setFailed] = useState<string | null>(null)
  const [tries, setTries] = useState(0)
  // 页面在眼前才取:点进别的页面时它还在底下,剩下的不取了,回来再接着取
  const looking = useRef(false), have = useRef(false)
  useFocusEffect(useCallback(() => { looking.current = true; return () => { looking.current = false } }, []))
  useFocusEffect(useCallback(() => {
    if (have.current) return
    let alive = true
    setFailed(null)
    oneAtATime(() => downloadSessionImage(backend, { sessionId, stepId, index }, sha256Hex, INLINE_IMAGE_MAX_BYTES, () => alive), () => alive).then(
      picture => {
        if (!alive || !picture) return
        const uri = `data:${picture.mime};base64,${bytesToBase64(picture.bytes)}`
        have.current = true
        setGot({ ...picture, uri })
        Image.getSize(uri, (w, h) => { if (w > 0 && h > 0) setRatio(w / h) }, () => {})
      },
      e => { if (alive) setFailed(e && typeof e === 'object' && 'code' in e ? String((e as { code: unknown }).code) : '') },
    )
    return () => { alive = false }
  }, [backend, sessionId, stepId, index, tries]))
  const label = t(lang, 'terminal.picture', { n: index + 1 })
  const open = () => {
    if (got) void opener.open({ id, name: label, mime: got.mime }, async () => got.bytes)
    // 太大没自动取的:点了才整张取下来。类型要取到才知道,这里只用来决定「当图片看」
    else if (failed === 'too_large') void opener.open({ id, name: label, mime: 'image/png' }, async () => {
      const wanted = () => looking.current
      const picture = await oneAtATime(() => downloadSessionImage(backend, { sessionId, stepId, index }, sha256Hex, undefined, wanted), wanted)
      if (!picture) throw new BackendError('unknown')
      return picture.bytes
    })
    else if (failed !== null) setTries(n => n + 1)
  }
  const words = failed === null ? null : t(lang, sessionPictureKey(failed))
  return (
    <View style={{ width: words ? '100%' : width, maxWidth: '100%', gap: space.xs }}>
      <Pressable testID={`terminal-picture-${index}`} accessibilityRole={got ? 'imagebutton' : 'button'} accessibilityLabel={words ? `${label} · ${words}` : label}
        disabled={(!got && failed === null) || !!opener.busyId} onPress={open}
        style={{ width: '100%', minHeight: 44, overflow: 'hidden', alignItems: words ? 'flex-start' : 'center', justifyContent: 'center' }}>
        {got ? <Image testID="terminal-picture-content" source={{ uri: got.uri }} style={{ width: '100%', aspectRatio: ratio }} resizeMode="contain" />
          : words && !opener.busyId ? <Txt testID="terminal-picture-failed" role="meta" tone="inkSoft">{words}</Txt>
            : <ActivityIndicator size="small" color={c.inkSoft} accessibilityLabel={t(lang, 'progress.loading')} />}
      </Pressable>
      {opener.note ? <Txt testID="terminal-picture-note" role="meta" tone="inkSoft" accessibilityLiveRegion="polite">{opener.note}</Txt> : null}
      {opener.viewer}
    </View>
  )
}
