import { describe, expect, it } from 'vitest'
import { Buffer } from 'node:buffer'
import { relayIdFromPub, relayKeyPair } from '@wechat-cc/protocol'
import { decodeYiHandUri, encodeYiHandUri, YI_HAND_URI_PREFIX, type YiHandInvitePayload } from './yi-hand-uri'

const hubId = relayIdFromPub(relayKeyPair().pub)
const base: YiHandInvitePayload = { v: 1, hubId, relayUrl: 'wss://relay.example', handId: 'home', token: 't'.repeat(32) }
const rawUri = (obj: unknown) => YI_HAND_URI_PREFIX + Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url')

describe('yi-hand-uri', () => {
  it('round-trips a minimal payload', () => {
    const uri = encodeYiHandUri(base)
    expect(uri.startsWith('wcc-hand://v1#')).toBe(true)
    expect(decodeYiHandUri(uri)).toEqual(base)
  })

  it('round-trips name + directUrl and trims the name', () => {
    const full = { ...base, name: '  家里  ', directUrl: 'ws://100.1.2.3:8718/yi' }
    expect(decodeYiHandUri(encodeYiHandUri(full))).toEqual({ ...base, name: '家里', directUrl: 'ws://100.1.2.3:8718/yi' })
  })

  it('tolerates surrounding whitespace', () => {
    expect(decodeYiHandUri(`  ${encodeYiHandUri(base)}\n`)).toEqual(base)
  })

  it.each([
    ['wrong prefix', 'wcc-hand://v2#abc', /must start with/],
    ['empty payload', YI_HAND_URI_PREFIX, /empty payload/],
    ['non-base64url', `${YI_HAND_URI_PREFIX}a+b/c=`, /base64url/],
    ['not json', YI_HAND_URI_PREFIX + Buffer.from('nope').toString('base64url'), /JSON/],
  ])('rejects %s', (_label, uri, re) => {
    expect(() => decodeYiHandUri(uri)).toThrow(re)
  })

  it.each([
    ['array payload', [], /JSON object/],
    ['bad version', { ...base, v: 2 }, /version/],
    ['bad hubId', { ...base, hubId: 'hub-1' }, /hubId/],
    ['http relayUrl', { ...base, relayUrl: 'https://relay.example' }, /relayUrl/],
    ['missing relayUrl', { ...base, relayUrl: undefined }, /relayUrl/],
    ['uppercase handId', { ...base, handId: 'Home' }, /handId/],
    ['short token', { ...base, token: 'short' }, /token/],
    ['blank name', { ...base, name: '   ' }, /name/],
    ['long name', { ...base, name: 'x'.repeat(65) }, /name/],
    ['non-string name', { ...base, name: 7 }, /name/],
    ['http directUrl', { ...base, directUrl: 'http://x/yi' }, /directUrl/],
  ])('rejects payload with %s', (_label, obj, re) => {
    expect(() => decodeYiHandUri(rawUri(obj))).toThrow(re)
  })

  it('encode refuses an invalid payload', () => {
    expect(() => encodeYiHandUri({ ...base, token: 'x' })).toThrow(/token/)
  })
})
