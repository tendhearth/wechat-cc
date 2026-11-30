import { b64uDecode, b64uEncode, deriveV2Keys, makeV2Channel, x25519KeyPair, x25519Shared, type ProtocolSocket, type V2ClientMessageT, type V2ServerMessageT } from '@wechat-cc/protocol'

export function testTunnel(token: string) {
  let onMessage: (text: string) => void
  let helloKey: string | undefined
  let channel: ReturnType<typeof makeV2Channel>
  const messages: V2ClientMessageT[] = []
  const encoder = new TextEncoder()
  const decoder = new TextDecoder()
  const socket: ProtocolSocket = {
    onOpen: fn => queueMicrotask(fn),
    onClose: () => {},
    onMessage: fn => { onMessage = fn },
    close: () => {},
    send(text) {
      const frame = JSON.parse(text)
      if (typeof frame.hs === 'string') helloKey = frame.hs
      else messages.push(JSON.parse(decoder.decode(channel.open(frame))))
    },
  }
  return {
    socket, messages,
    hello() {
      const key = x25519KeyPair()
      channel = makeV2Channel(deriveV2Keys(x25519Shared(key.priv, b64uDecode(helloKey!)), token), 'server')
      onMessage(JSON.stringify({ v: 2, hs: b64uEncode(key.pub), routes: 'v1', topics: 'v1' }))
    },
    plain(message: unknown) { onMessage(JSON.stringify(message)) },
    sealed(message: V2ServerMessageT) {
      onMessage(JSON.stringify(channel.seal(encoder.encode(JSON.stringify(message)))))
    },
  }
}
