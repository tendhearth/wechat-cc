import type { YiFrameStream } from '../daemon/yi-stream-transport'

/** 内存里的一对流，和套接字一样异步收发。 */
export function streamPair(): [YiFrameStream & { closedFlag: () => boolean }, YiFrameStream & { closedFlag: () => boolean }] {
  type End = { msg: Array<(raw: string) => void>; close: Array<() => void>; closed: boolean }
  const a: End = { msg: [], close: [], closed: false }
  const b: End = { msg: [], close: [], closed: false }
  const closeBoth = () => {
    for (const e of [a, b]) { if (!e.closed) { e.closed = true; queueMicrotask(() => e.close.forEach((cb) => cb())) } }
  }
  const mk = (self: End, peer: End) => ({
    send(raw: string) { if (self.closed) throw new Error('已断开'); queueMicrotask(() => peer.msg.forEach((cb) => cb(raw))) /* 关闭前已经发出的帧照常送达 */ },
    close: closeBoth,
    onMessage(cb: (raw: string) => void) { self.msg.push(cb) },
    onClose(cb: () => void) { self.close.push(cb) },
    closedFlag: () => self.closed,
  })
  return [mk(a, b), mk(b, a)]
}
