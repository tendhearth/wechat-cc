// @ts-check
/// <reference lib="dom" />
// 对话里的图和表情直接画出来(手机一直这样,桌面原来只给「打开图片」)。
// 原件在家里的电脑上,这里按消息号和第几个附件去取:快滚到了才取,一次至多三张(一张卡住不耽误别的),取过的留着;点开放大用同一份,不再取一遍。
// 尺寸量好了才交出去画:旁边的字只让一次位置,正在读的那条由 converse-reading.js 稳住。

/** @typedef {{ bytes: Uint8Array<ArrayBuffer>, name: string, mime: string }} PictureFile */
/** wanted = 还没取;missing = 取不到 / 太大 / 不是图,照旧给名字和「打开」。 @typedef {{ src: string, width: number, height: number } | 'wanted' | 'missing'} Picture */

/** 直接画出来的至多这么大,和手机同一个数;更大的点开再看。 */
export const INLINE_PICTURE_MAX_BYTES = 4 * 1024 * 1024
const AT_ONCE = 3, KEEP = 60, KEEP_BYTES = 64 * 1024 * 1024
/** 说不清的失败多半是连线断了:隔这么久再试,都不成才算取不到。 */
const RETRY_MS = [5_000, 30_000, 120_000]
export const isPictureName = (/** @type {string} */ name) => /\.(png|jpe?g|gif|webp)$/i.test(name)
const isPictureMime = (/** @type {string} */ mime) => /^image\/(png|jpeg|gif|webp)$/.test(mime)

/** @param {string} src @returns {Promise<{ width: number, height: number }>} */
function measureImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.onload = () => resolve({ width: img.naturalWidth, height: img.naturalHeight })
    img.onerror = () => reject(Error('invalid_image'))
    img.src = src
  })
}

/** 还没取的图(带 data-picture-wanted):离看得见的地方不到一屏才去取。回来的函数每次重画后调一次。
 * @param {() => { root: Element | null, waiting: Element[] }} find @param {(node: HTMLElement) => void} want */
export function watchPictures(find, want) {
  /** @type {IntersectionObserver | null} */ let watcher = null
  return () => {
    watcher?.disconnect(); watcher = null
    const { root, waiting } = find()
    if (!waiting.length) return
    if (typeof IntersectionObserver !== 'function') { for (const node of waiting) want(/** @type {HTMLElement} */ (node)); return }
    const seen = watcher = new IntersectionObserver(entries => {
      for (const e of entries) if (e.isIntersecting) { seen.unobserve(e.target); want(/** @type {HTMLElement} */ (e.target)) }
    }, { root, rootMargin: '600px 0px' })
    for (const node of waiting) seen.observe(node)
  }
}

/**
 * @param {{ read: (messageId: string, index: number, maxBytes: number) => Promise<PictureFile>, changed: () => void,
 *   inUse?: () => Set<string>, measure?: typeof measureImage }} deps
 *   changed:取到了(或取不到),重画;inUse:画面上还有的那些消息号,腾地方时不动它们
 */
export function createChatPictures({ read, changed, inUse = () => new Set(), measure = measureImage }) {
  /** @type {Map<string, { messageId: string, picture: Exclude<Picture, 'wanted'>, file?: { blob: Blob, name: string, mime: string } }>} */ const kept = new Map()
  /** 后要的先取:主人眼前的总是最后要的。 @type {{ key: string, messageId: string, index: number }[]} */ const queue = []
  /** @type {Set<string>} */ const asked = new Set()
  /** @type {Map<string, number>} */ const tries = new Map()
  let running = 0, over = false
  const keyOf = (/** @type {string} */ messageId, /** @type {number} */ index) => messageId + ':' + index

  function makeRoom() {
    let bytes = 0
    for (const one of kept.values()) bytes += one.file?.blob.size ?? 0
    const enough = () => kept.size <= KEEP && bytes <= KEEP_BYTES
    if (enough()) return
    const used = inUse()
    for (const [key, one] of kept) {
      if (enough()) return
      if (used.has(one.messageId)) continue
      if (typeof one.picture === 'object') URL.revokeObjectURL(one.picture.src)
      bytes -= one.file?.blob.size ?? 0
      kept.delete(key); asked.delete(key); tries.delete(key)
    }
  }
  async function next() {
    if (over || running >= AT_ONCE) return
    const one = queue.pop()
    if (!one) return
    running++
    const { key, messageId, index } = one
    let src = ''
    try {
      const file = await read(messageId, index, INLINE_PICTURE_MAX_BYTES)
      if (!isPictureMime(file.mime)) throw Error('invalid_image')
      const blob = new Blob([file.bytes], { type: file.mime })
      src = URL.createObjectURL(blob)
      const size = await measure(src)
      if (over || !size.width || !size.height) throw Error('invalid_image')
      kept.set(key, { messageId, picture: { src, ...size }, file: { blob, name: file.name, mime: file.mime } })
      makeRoom(); changed()
    } catch (error) {
      if (src) URL.revokeObjectURL(src)
      if (over) return
      const tried = tries.get(key) ?? 0, wait = RETRY_MS[tried]
      // 说得清的(没了、太大、不是图)不再试
      const settled = wait === undefined || /not_found|too_large|invalid|HTTP 4/.test(String(error))
      if (settled || tried > 0) { kept.set(key, { messageId, picture: 'missing' }); changed() }
      if (!settled) { tries.set(key, tried + 1); setTimeout(() => { queue.push(one); void next() }, wait) }
    } finally { running--; void next() }
  }
  return {
    /** @param {string} messageId @param {number} index @returns {Picture} */
    get: (messageId, index) => kept.get(keyOf(messageId, index))?.picture ?? 'wanted',
    /** 点开放大用的原件;没取过 ⇒ undefined。 @param {string} messageId @param {number} index @returns {(() => Promise<PictureFile>) | undefined} */
    file(messageId, index) {
      const file = kept.get(keyOf(messageId, index))?.file
      return file && (async () => ({ name: file.name, mime: file.mime, bytes: new Uint8Array(await file.blob.arrayBuffer()) }))
    },
    /** 快滚到了。 @param {string} messageId @param {number} index */
    want(messageId, index) {
      const key = keyOf(messageId, index)
      if (asked.has(key)) return
      asked.add(key); queue.push({ key, messageId, index }); void next()
    },
    /** 这一页关了。 */
    dispose() {
      over = true; queue.length = 0
      for (const { picture } of kept.values()) if (typeof picture === 'object') URL.revokeObjectURL(picture.src)
      kept.clear()
    },
  }
}
