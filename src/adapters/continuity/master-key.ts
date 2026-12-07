/**
 * master-key — the owner's 32-byte continuity master key, as a base64url text file (0600).
 *
 * The key never goes into a bundle (the backup set is an allowlist that doesn't name it) and
 * never goes to the sync target. Losing it = losing every sealed bundle; that's the point.
 */
import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { writeFileAtomic } from '../../lib/json-file'

export const CONTINUITY_KEY_FILENAME = 'continuity.key'
export const CONTINUITY_KEY_ENV = 'WECHAT_CONTINUITY_KEY'
export const MASTER_KEY_BYTES = 32

const B64URL_KEY = /^[A-Za-z0-9_-]{43}=?$/

export function generateMasterKey(): Uint8Array {
  return new Uint8Array(randomBytes(MASTER_KEY_BYTES))
}

export function encodeMasterKey(key: Uint8Array): string {
  if (key.length !== MASTER_KEY_BYTES) throw new RangeError(`continuity: master key must be ${MASTER_KEY_BYTES} bytes`)
  return Buffer.from(key).toString('base64url')
}

/** Parse base64url key text (surrounding whitespace allowed). Throws on anything that isn't exactly 32 bytes. */
export function parseMasterKey(text: string, source: string): Uint8Array {
  const s = text.trim()
  if (!B64URL_KEY.test(s)) throw new Error(`continuity: ${source} is not a ${MASTER_KEY_BYTES}-byte base64url key`)
  const bytes = Buffer.from(s.replace(/=$/, ''), 'base64url')
  if (bytes.length !== MASTER_KEY_BYTES) throw new Error(`continuity: ${source} is not a ${MASTER_KEY_BYTES}-byte base64url key`)
  return new Uint8Array(bytes)
}

export function readMasterKeyFile(path: string): Uint8Array {
  return parseMasterKey(readFileSync(path, 'utf8'), path)
}

/** Write a key file (0600). Refuses to replace an existing one unless `force`. */
export function writeMasterKeyFile(path: string, key: Uint8Array, opts: { force?: boolean } = {}): void {
  if (existsSync(path) && opts.force !== true) throw new Error(`continuity: ${path} already exists (refusing to overwrite a master key)`)
  writeFileAtomic(path, encodeMasterKey(key) + '\n', { mode: 0o600 })
}
