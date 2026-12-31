import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createChatPictures, INLINE_PICTURE_MAX_BYTES, isPictureName } from './chat-pictures.js'

const file = (name = 'a.png', mime = 'image/png', size = 3) => ({ name, mime, bytes: new Uint8Array(size) })
const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve() }

describe('对话里直接画出来的图', () => {
  let made
  beforeEach(() => {
    vi.useFakeTimers(); made = 0
    URL.createObjectURL = vi.fn(() => `blob:${++made}`); URL.revokeObjectURL = vi.fn()
  })
  afterEach(() => { vi.useRealTimers() })
  const pictures = (read, more = {}) => {
    const changed = vi.fn()
    return { changed, read, it: createChatPictures({ read, changed, measure: async () => ({ width: 30, height: 20 }), ...more }) }
  }

  it('要了才取,量好尺寸才交出去,同一张只取一次', async () => {
    const p = pictures(vi.fn(async () => file()))
    expect(p.it.get('m', 1)).toBe('wanted')
    expect(p.read).not.toHaveBeenCalled()
    p.it.want('m', 1); p.it.want('m', 1)
    await settle()
    expect(p.read.mock.calls).toEqual([['m', 1, INLINE_PICTURE_MAX_BYTES]])
    expect(p.it.get('m', 1)).toEqual({ src: 'blob:1', width: 30, height: 20 })
    expect(p.changed).toHaveBeenCalledTimes(1)
    expect(p.it.file('m', 1)).toBeTypeOf('function')
    expect(p.it.file('m', 2)).toBeUndefined()
  })
  it('没了、太大、其实不是图 ⇒ 不再试,退回名字和「打开」', async () => {
    for (const read of [async () => { throw Error('not_found') }, async () => { throw Error('too_large') }, async () => file('a.png', 'text/plain')]) {
      const p = pictures(vi.fn(read))
      p.it.want('m', 0); await settle()
      expect(p.it.get('m', 0)).toBe('missing')
      await vi.advanceTimersByTimeAsync(300_000)
      expect(p.read).toHaveBeenCalledTimes(1)
    }
  })
  it('家里一时连不上 ⇒ 过一会儿自己再取', async () => {
    let up = false
    const p = pictures(vi.fn(async () => { if (!up) throw Error('home_disconnected'); return file() }))
    p.it.want('m', 0); await settle()
    expect(p.it.get('m', 0)).toBe('wanted')
    await vi.advanceTimersByTimeAsync(5_000)
    expect(p.it.get('m', 0)).toBe('missing')
    up = true
    await vi.advanceTimersByTimeAsync(30_000)
    expect(p.it.get('m', 0)).toMatchObject({ width: 30 })
  })
  it('一次至多三张,一张卡住不耽误别的;最后要的先取', async () => {
    const waiting = []
    const p = pictures(vi.fn(() => new Promise(done => waiting.push(() => done(file())))))
    for (const id of ['a', 'b', 'c', 'd', 'e']) p.it.want(id, 0)
    expect(p.read).toHaveBeenCalledTimes(3)
    waiting[1](); await settle()
    expect(p.read.mock.calls.map(c => c[0])).toEqual(['a', 'b', 'c', 'e'])
  })
  it('留得太多 ⇒ 放掉画面上已经没有的,还在的不动', async () => {
    const p = pictures(vi.fn(async () => file()), { inUse: () => new Set(['m0']) })
    for (let i = 0; i < 61; i++) { p.it.want(`m${i}`, 0); await settle() }
    expect(p.it.get('m0', 0)).toMatchObject({ src: 'blob:1' })
    expect(p.it.get('m1', 0)).toBe('wanted')
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:2')
  })
  it('看名字认图', () => {
    expect(['page-1.png', 'A.JPG', 'b.jpeg', 'c.webp', 'd.gif', 'e.pdf', 'png'].map(isPictureName)).toEqual([true, true, true, true, true, false, false])
  })
})
