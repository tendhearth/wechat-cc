import { describe, expect, it } from 'vitest'
import {
  b64uEncode, makePhoneJoinChannel, normalizePhoneJoinName, phoneJoinHelloMessage,
  phoneJoinDeviceId, phoneJoinRequestHash, PhoneJoinReply, PhoneJoinRequest, signPhoneJoinHello, verifyPhoneJoinHello, x25519KeyPair, type JoinHello,
} from './index'

const bytes = (length: number, value: number) => b64uEncode(new Uint8Array(length).fill(value))
const seed = new Uint8Array(32).fill(1)
const phone = x25519KeyPair(new Uint8Array(32).fill(2))
const eph = x25519KeyPair(new Uint8Array(32).fill(3))
const hello: JoinHello = { v: 1, type: 'hello', computerId: 'rgr2q7gf5lh6pzfdnurnkvputhp',
  nonce: 'BAQEBAQEBAQEBAQEBAQEBA', phonePub: 'zo060cy2M-x7cMF4FKXHbs0CloUFDTRHRboFhw5YfVk' }
const at = 1800000000
const reply = signPhoneJoinHello(seed, hello, b64uEncode(eph.pub), at)
const requestId = 'BQUFBQUFBQUFBQUFBQUFBQ'
const begin = { type: 'begin', requestId, phoneName: 'Café 手机', accessToken: 'fixture.jwt.sig' }
const pending = { type: 'status', requestId, state: 'pending', expiresAt: 1800000600, checkCode: 'PAB2CD' }
const client = () => makePhoneJoinChannel('phone', phone.priv, hello, reply)
const daemon = () => makePhoneJoinChannel('daemon', eph.priv, hello, reply)

describe('account phone join wire vectors', () => {
  it('pins the identity transcript, signature and request hash', () => {
    expect(b64uEncode(phone.pub)).toBe(hello.phonePub)
    expect(new TextDecoder().decode(phoneJoinHelloMessage(hello, reply))).toBe(
      '["tendhearth/phone-join/v1/hello","rgr2q7gf5lh6pzfdnurnkvputhp","BAQEBAQEBAQEBAQEBAQEBA","zo060cy2M-x7cMF4FKXHbs0CloUFDTRHRboFhw5YfVk","iojj3XQJ8ZX9UtstPLpdcspnCb8dlBIb83SIAbQPb1w","Xf7dO2vUf2-ijuFdlp1bsOpTd01Ii9r53xxuASSz7yI",1800000000]',
    )
    expect(reply.sig).toBe('0hBjZ9WVFqnN2Mn7OmujBEwCwZ8CN3iu6z70kDE83agSwBQ67SIfnye2_CbzHUGRBfc82EXmFRib-oB4HO4XAw')
    expect(verifyPhoneJoinHello(hello, reply, at + 60)).toBe(true)
    const hash = phoneJoinRequestHash({ ...hello, requestId, phoneName: '  Cafe\u0301 手\u202e机\n', accountId: 'u' + 'A'.repeat(24) })
    expect(hash).toBe('tUOcqrAiAh4ZwIVQuRLqESbXXRb8xuWPJoC1OuckH0s')
    expect(normalizePhoneJoinName('e\u202e\u0301')).toBe('é')
    expect(() => normalizePhoneJoinName('🐱'.repeat(61))).toThrow()
    expect(PhoneJoinRequest.safeParse({ ...begin, permit: 'unexpected' }).success).toBe(false)
  })

  it('matches the ordinary device registry SHA-256 identifier', () => {
    expect(phoneJoinDeviceId('d' + 'c'.repeat(48))).toBe('3c803148')
  })

  it('pins both ciphertexts and advances the directional counters independently', () => {
    const phone = client(), server = daemon()
    const c2s = phone.seal(begin), s2c = server.seal(pending)
    expect(c2s).toEqual({ v: 1, type: 'sealed', seq: 1,
      ct: '3jtl7x6kpMswCUfCydFvse18ITIAe1kDjvlx4M3dXTmRB3NBljYW64RRUXPHz5p6235fCg3b0UVYmD53_94NRAOUc7vpyy-JAQebstITAs3UC3tyitMt5CHHel_7Eb06O1nIZlHjImPZeJyM5DXwufTZ4tuRmQZAFhOOO0fBfu4' })
    expect(s2c).toEqual({ v: 1, type: 'sealed', seq: 1,
      ct: 'CP7Y45GjmiDkTsLq2v4viJEqBVmV4OuI1OOIcVy12dd5djC2Nlq8OBQyt5NaWA-fwHBWvEz3pCU64Nx6dnQtdz7RWfYC3OZGPbWQZ1x6WTEdw35ZQix-7JQFAld5PZzpJiKH_CWAOcfOg9aDwAonMgKoj94Q8X486ptuMAYtSI4M_2a0' })
    expect(server.open(c2s)).toEqual(begin)
    expect(PhoneJoinReply.parse(phone.open(s2c))).toEqual(pending)
    expect(PhoneJoinReply.safeParse({ ...pending, checkCode: undefined }).success).toBe(false)
    expect(server.open(phone.seal({ type: 'ping' }))).toEqual({ type: 'ping' })
  })

  it('rejects changed keys, computer, nonce, expiration and noncanonical encodings', () => {
    expect(verifyPhoneJoinHello({ ...hello, phonePub: bytes(32, 7) }, reply, at)).toBe(false)
    const computerId = 'r' + 'a'.repeat(26)
    expect(verifyPhoneJoinHello({ ...hello, computerId }, { ...reply, computerId }, at)).toBe(false)
    const nonce = bytes(16, 7)
    expect(verifyPhoneJoinHello({ ...hello, nonce }, { ...reply, nonce }, at)).toBe(false)
    expect(verifyPhoneJoinHello(hello, { ...reply, daemonPub: bytes(32, 5) }, at)).toBe(false)
    expect(verifyPhoneJoinHello(hello, { ...reply, daemonEph: bytes(32, 7) }, at)).toBe(false)
    expect(verifyPhoneJoinHello(hello, { ...reply, sig: reply.sig + '=' }, at)).toBe(false)
    expect(verifyPhoneJoinHello(hello, { ...reply, nonce: hello.nonce.slice(0, -1) + 'B' }, at)).toBe(false)
    expect(verifyPhoneJoinHello(hello, reply, at + 61)).toBe(false)
    expect(verifyPhoneJoinHello(hello, reply, at - 61)).toBe(false)
    expect(() => makePhoneJoinChannel('daemon', eph.priv, { ...hello, phonePub: bytes(32, 0) }, reply)).toThrow()
    const highBit = phone.pub.slice()
    highBit[31] = highBit[31]! | 0x80
    expect(() => makePhoneJoinChannel('daemon', eph.priv, { ...hello, phonePub: b64uEncode(highBit) }, reply)).toThrow()
  })

  it('closes on replay, wrong sequence, reflection, ciphertext changes and cross-flow replay', () => {
    const sender = client(), sealed = sender.seal(begin), receiver = daemon()
    expect(receiver.open(sealed)).toEqual(begin)
    expect(() => receiver.open(sealed)).toThrow()
    expect(() => receiver.open(sender.seal({ type: 'ping' }))).toThrow()
    expect(() => daemon().open({ ...sealed, seq: 2 })).toThrow()
    expect(() => daemon().open({ ...sealed, seq: Number.MAX_SAFE_INTEGER + 1 })).toThrow()
    expect(() => client().open(sealed)).toThrow()
    expect(() => daemon().open({ ...sealed, ct: 'A' + sealed.ct.slice(1) })).toThrow()
    const fresh = { ...hello, nonce: bytes(16, 6) }
    const freshReply = signPhoneJoinHello(seed, fresh, b64uEncode(eph.pub), at)
    expect(() => makePhoneJoinChannel('daemon', eph.priv, fresh, freshReply).open(sealed)).toThrow()
  })
})
