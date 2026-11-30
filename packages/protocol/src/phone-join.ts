import { gcm } from '@noble/ciphers/aes.js'
import { ed25519 } from '@noble/curves/ed25519.js'
import { hkdf } from '@noble/hashes/hkdf.js'
import { sha256 } from '@noble/hashes/sha2.js'
import z from 'zod'
import { b64uDecode, b64uEncode } from './b64u'
import { RELAY_ID_RE, relayIdFromPub } from './relay-id'
import { x25519Shared } from './x25519'

const DOMAIN = 'tendhearth/phone-join/v1/'
const encoder = new TextEncoder()
const json = (value: unknown) => encoder.encode(JSON.stringify(value))

export function decodeJoinBytes(value: string, length?: number): Uint8Array {
  const bytes = b64uDecode(value)
  if ((length !== undefined && bytes.length !== length) || b64uEncode(bytes) !== value) {
    throw new Error('invalid_join_frame')
  }
  return bytes
}

function encoded(length?: number, min = 1, max = 8192) {
  return z.string().min(min).max(max).refine(value => {
    try { decodeJoinBytes(value, length); return true } catch { return false }
  })
}

const id = encoded(16, 22, 22)
const pub = encoded(32, 43, 43)
const hash = pub
const computer = z.string().regex(RELAY_ID_RE)
const time = z.number().int().nonnegative()
const v = z.literal(1)

export const JOIN_MAX_FRAME_BYTES = 8192
export const JOIN_LIFETIME_SECONDS = 600
/** Assigned by the daemon and delivered in an authenticated pending reply. */
export const PHONE_JOIN_CODE_RE = /^P[A-HJ-NP-Z2-9]{5}$/
export const JoinHello = z.strictObject({ v, type: z.literal('hello'), computerId: computer, nonce: id, phonePub: pub })
export const JoinHelloOk = z.strictObject({
  v, type: z.literal('hello_ok'), computerId: computer, nonce: id, daemonPub: pub, daemonEph: pub,
  ts: time, sig: encoded(64, 86, 86),
})
export const JoinSealed = z.strictObject({ v, type: z.literal('sealed'), seq: z.number().int().positive(), ct: encoded(undefined, 22) })
export type JoinHello = z.infer<typeof JoinHello>
export type JoinHelloOk = z.infer<typeof JoinHelloOk>
export type JoinSealed = z.infer<typeof JoinSealed>

export const PhoneJoinInputFrame = z.union([JoinHello, JoinSealed])
export const PhoneJoinOutputFrame = z.union([JoinHelloOk, JoinSealed])
export const PhoneJoinCapability = z.strictObject({ join_cap: z.strictObject({ v }) })
export const PhoneJoinIn = z.strictObject({ join_in: z.strictObject({ flow: id, frame: PhoneJoinInputFrame }) })
export const PhoneJoinOut = z.strictObject({ join_out: z.strictObject({ flow: id, frame: PhoneJoinOutputFrame }) })
export const PhoneJoinClose = z.strictObject({ join_close: z.strictObject({ flow: id }) })
export const PhoneJoinToDaemon = z.union([PhoneJoinIn, PhoneJoinClose])
export const PhoneJoinFromDaemon = z.union([PhoneJoinCapability, PhoneJoinOut, PhoneJoinClose])
export type PhoneJoinToDaemon = z.infer<typeof PhoneJoinToDaemon>

export const PhoneJoinStatus = z.enum(['pending', 'approved', 'paired', 'denied', 'cancelled', 'expired', 'failed'])
export type PhoneJoinStatus = z.infer<typeof PhoneJoinStatus>
export const PhoneJoinsSnapshot = z.object({
  items: z.array(z.object({ requestId: id, computerId: computer, phoneName: z.string(),
    code: z.string().regex(PHONE_JOIN_CODE_RE), createdAt: time, expiresAt: time })),
})
export type PendingPhoneJoin = z.infer<typeof PhoneJoinsSnapshot>['items'][number]
export const PhoneJoinResolveRequest = z.object({ requestId: z.string().min(1).max(128), decision: z.enum(['allow', 'deny']) })
export const PhoneJoinResolveResponse = z.object({ state: z.enum(['approved', 'denied']) })

const request = { requestId: id, requestHash: hash }
const deviceId = z.string().regex(/^[a-f0-9]{8}$/)

export const PhoneJoinRequest = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('begin'), requestId: id, phoneName: z.string().min(1).max(480), accessToken: z.string().min(1).max(4096) }),
  z.strictObject({ type: z.literal('resume'), ...request }),
  z.strictObject({ type: z.literal('cancel'), ...request }),
  z.strictObject({ type: z.literal('received'), ...request, deviceId }),
  z.strictObject({ type: z.literal('ping') }),
])
export type PhoneJoinRequest = z.infer<typeof PhoneJoinRequest>

export const PhoneJoinReply = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('status'), requestId: id, state: PhoneJoinStatus, expiresAt: time.optional(),
    checkCode: z.string().regex(PHONE_JOIN_CODE_RE).optional(), error: z.string().max(64).optional() })
    .refine(value => value.state !== 'pending' || (value.expiresAt !== undefined && value.checkCode !== undefined)),
  z.strictObject({ type: z.literal('offer'), ...request, deviceId, deviceToken: z.string().regex(/^d[a-f0-9]{48}$/), expiresAt: time }),
  z.strictObject({ type: z.literal('pong') }),
])
export type PhoneJoinReply = z.infer<typeof PhoneJoinReply>

/** The ordinary device registry identifies a token by the first four SHA-256 bytes. */
export function phoneJoinDeviceId(token: string): string {
  return Array.from(sha256(encoder.encode(token)).subarray(0, 4), byte => byte.toString(16).padStart(2, '0')).join('')
}

export function normalizePhoneJoinName(value: string): string {
  // eslint-disable-next-line no-control-regex
  const name = value.replace(/[\p{Cc}\p{Bidi_Control}]/gu, '').normalize('NFC').trim()
  if (!name || [...name].length > 60 || /\p{Cs}/u.test(name)) throw new Error('invalid_join_frame')
  return name
}

export function phoneJoinRequestHash(input: {
  accountId: string; computerId: string; requestId: string; phonePub: string; phoneName: string
}): string {
  return b64uEncode(sha256(json([
    DOMAIN + 'request', input.accountId, input.computerId, input.requestId, input.phonePub,
    normalizePhoneJoinName(input.phoneName),
  ])))
}

export function phoneJoinHelloMessage(hello: JoinHello, reply: Omit<JoinHelloOk, 'sig'>): Uint8Array {
  return json([DOMAIN + 'hello', hello.computerId, hello.nonce, hello.phonePub, reply.daemonPub, reply.daemonEph, reply.ts])
}

export function signPhoneJoinHello(seed: Uint8Array, hello: JoinHello, daemonEph: string, ts: number): JoinHelloOk {
  const reply = {
    v: 1, type: 'hello_ok', computerId: hello.computerId, nonce: hello.nonce,
    daemonPub: b64uEncode(ed25519.getPublicKey(seed)), daemonEph, ts,
  } as const
  return { ...reply, sig: b64uEncode(ed25519.sign(phoneJoinHelloMessage(hello, reply), seed)) }
}

export function verifyPhoneJoinHello(hello: JoinHello, reply: unknown, now: number): reply is JoinHelloOk {
  const parsed = JoinHelloOk.safeParse(reply)
  if (!Number.isSafeInteger(now) || !parsed.success || !JoinHello.safeParse(hello).success) return false
  const signed = parsed.data
  if (signed.computerId !== hello.computerId || signed.nonce !== hello.nonce || Math.abs(signed.ts - now) > 60) return false
  try {
    const pub = decodeJoinBytes(signed.daemonPub, 32)
    return relayIdFromPub(pub) === hello.computerId &&
      ed25519.verify(decodeJoinBytes(signed.sig, 64), phoneJoinHelloMessage(hello, signed), pub, { zip215: false })
  } catch { return false }
}

type Direction = 'c2s' | 's2c'

function nonce(direction: Direction, sequence: number) {
  const bytes = new Uint8Array(12)
  bytes[3] = direction === 'c2s' ? 1 : 2
  let counter = sequence
  for (let i = 11; i >= 4; i--) {
    bytes[i] = counter % 256
    counter = Math.floor(counter / 256)
  }
  return bytes
}

/** The phone uses this only after verifying the signed hello. A rejected envelope invalidates the channel. */
export function makePhoneJoinChannel(side: 'phone' | 'daemon', privateKey: Uint8Array, hello: JoinHello, reply: JoinHelloOk) {
  const peer = decodeJoinBytes(side === 'phone' ? reply.daemonEph : hello.phonePub, 32)
  // X25519 implementations may reduce noncanonical u-coordinates. The join wire uses canonical keys.
  if (peer[31]! > 0x7f || (peer[31] === 0x7f && peer[0]! >= 0xed && peer.subarray(1, 31).every(byte => byte === 0xff))) {
    throw new Error('invalid_join_frame')
  }
  const shared = x25519Shared(privateKey, peer)
  if (!shared.some(byte => byte !== 0)) throw new Error('invalid_join_frame')
  const salt = sha256(phoneJoinHelloMessage(hello, reply))
  const helloHash = b64uEncode(salt)
  const seal: Direction = side === 'phone' ? 'c2s' : 's2c'
  const open: Direction = side === 'phone' ? 's2c' : 'c2s'
  const key = (direction: Direction) => hkdf(sha256, shared, salt, encoder.encode(DOMAIN + direction), 32)
  const sealKey = key(seal)
  const openKey = key(open)
  let sent = 0
  let received = 0
  let closed = false
  const aad = (direction: Direction, seq: number) => json([DOMAIN + 'sealed', helloHash, direction, seq])
  return {
    seal(value: unknown): JoinSealed {
      if (closed || sent === Number.MAX_SAFE_INTEGER) throw new Error('invalid_join_frame')
      const seq = ++sent
      const ct = gcm(sealKey, nonce(seal, seq), aad(seal, seq)).encrypt(json(value))
      return { v: 1, type: 'sealed', seq, ct: b64uEncode(ct) }
    },
    open(value: unknown): unknown {
      if (closed) throw new Error('invalid_join_frame')
      try {
        const { seq, ct } = JoinSealed.parse(value)
        if (seq !== received + 1) throw new Error('invalid_join_frame')
        const plain = gcm(openKey, nonce(open, seq), aad(open, seq)).decrypt(decodeJoinBytes(ct))
        const result: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(plain))
        received = seq
        return result
      } catch {
        closed = true
        throw new Error('invalid_join_frame')
      }
    },
  }
}
