import {
  b64uEncode, JoinHello, makePhoneJoinChannel, PhoneJoinRequest, relayIdFromPub, relayKeyPair, signPhoneJoinHello,
  x25519KeyPair, type PhoneJoinReply, type ProtocolSocket,
} from '@wechat-cc/protocol'

export const JOIN_FIXTURE_SEED = new Uint8Array(32).fill(7)
export const JOIN_FIXTURE_COMPUTER = relayIdFromPub(relayKeyPair(JOIN_FIXTURE_SEED).pub)

/** Offline protocol peer used by the App UI fixture and the client tests. */
export function joinFixtureSocket({
  seed = JOIN_FIXTURE_SEED, now = Date.now,
  onRequest, helloReply = reply => reply,
}: {
  seed?: Uint8Array; now?: () => number
  onRequest(request: PhoneJoinRequest, reply: (message: PhoneJoinReply) => void, hello: JoinHello): void
  helloReply?: (reply: ReturnType<typeof signPhoneJoinHello>) => unknown
}) {
  let onMessage: (raw: string) => void = () => {}
  let onClose: () => void = () => {}
  let hello: JoinHello | undefined
  let channel: ReturnType<typeof makePhoneJoinChannel>
  const deliver = (frame: unknown) => queueMicrotask(() => onMessage(JSON.stringify(frame)))
  const reply = (message: PhoneJoinReply) => deliver(channel.seal(message))
  const socket: ProtocolSocket = {
    onOpen: cb => queueMicrotask(cb),
    onMessage: cb => { onMessage = cb },
    onClose: cb => { onClose = cb },
    close: () => {},
    send(raw) {
      const frame = JSON.parse(raw)
      if (!hello) {
        hello = JoinHello.parse(frame)
        const key = x25519KeyPair()
        const signed = signPhoneJoinHello(seed, hello, b64uEncode(key.pub), Math.floor(now() / 1000))
        channel = makePhoneJoinChannel('daemon', key.priv, hello, signed)
        deliver(helloReply(signed))
        return
      }
      onRequest(PhoneJoinRequest.parse(channel.open(frame)), reply, hello)
    },
  }
  return { socket, reply, disconnect: () => onClose(), deliver }
}

export function offlineWaitingSocket() {
  return joinFixtureSocket({
    onRequest(request, reply) {
      if (request.type === 'ping') return reply({ type: 'pong' })
      if (request.type === 'resume') return reply({ type: 'status', requestId: request.requestId, state: 'failed', error: 'not_found' })
      if (request.type === 'cancel') return reply({ type: 'status', requestId: request.requestId, state: 'cancelled' })
      if (request.type !== 'begin') return
      reply({ type: 'status', requestId: request.requestId, state: 'pending', checkCode: 'PAB2CD', expiresAt: Math.floor(Date.now() / 1000) + 600 })
    },
  }).socket
}
