import { sha256 } from '@noble/hashes/sha2.js'

const B32 = 'abcdefghijklmnopqrstuvwxyz234567'

export function base32Lower(bytes: Uint8Array): string {
  let out = ''
  let bits = 0
  let value = 0
  for (const b of bytes) {
    value = ((value << 8) | b) & 0xffff
    bits += 8
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31]
      bits -= 5
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31]
  return out
}

export const RELAY_ID_RE = /^r[a-z2-7]{26}$/

export function relayIdFromPub(pub: Uint8Array): string {
  if (pub.length !== 32) throw new Error('relay_pub_length')
  return 'r' + base32Lower(sha256(pub)).slice(0, 26)
}
