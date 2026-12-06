/**
 * yi-hand-uri — 乙 zero-VPN 邀请链接 `wcc-hand://v1#<base64url(JSON)>`。
 *
 * BRAIN 跑 `hand relay-invite` 出一条;HAND 跑 `hand relay-join <uri>` 吃进去,就知道经哪个中继、找哪个 hub、
 * 自己叫什么、拿什么 token —— 不开端口、不要 VPN。链接里带着共享 token,本身就是秘密:只经可信渠道传。
 *
 * 解码是**严格**的:任何字段不对就抛一条说得清楚的错(而不是存一个半残的 yi_brain、连不上还看不出为什么)。
 */
import { Buffer } from 'node:buffer'
import { RELAY_ID_RE } from '@wechat-cc/protocol'

export const YI_HAND_URI_PREFIX = 'wcc-hand://v1#'

export interface YiHandInvitePayload {
  v: 1
  /** BRAIN's relay daemon id (`r…`, derived from its Ed25519 relay identity). */
  hubId: string
  /** Relay the hand dials (`ws://` / `wss://`). */
  relayUrl: string
  /** Hand id — lowercase slug. */
  handId: string
  /** Display name the brain knows this hand by (e.g. 家里). */
  name?: string
  /** Shared auth token (≥16 chars). */
  token: string
  /** Optional direct ws url to try before the relay. */
  directUrl?: string
}

const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/
const WS_URL_RE = /^wss?:\/\/\S+$/
const MIN_TOKEN = 16
const MAX_NAME = 64

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

function fail(why: string): never {
  throw new Error(`invalid wcc-hand invite: ${why}`)
}

function validWsUrl(v: unknown): v is string {
  if (typeof v !== 'string' || !WS_URL_RE.test(v)) return false
  try { new URL(v); return true } catch { return false }
}

/** Validate + normalize (name trimmed). Throws a clear Error on anything malformed. */
function validate(raw: unknown): YiHandInvitePayload {
  if (!isRecord(raw)) fail('payload is not a JSON object')
  if (raw.v !== 1) fail(`unsupported version ${JSON.stringify(raw.v)} (expected 1)`)
  if (typeof raw.hubId !== 'string' || !RELAY_ID_RE.test(raw.hubId)) fail(`hubId must be a relay id like r… (got ${JSON.stringify(raw.hubId)})`)
  if (!validWsUrl(raw.relayUrl)) fail(`relayUrl must be a ws:// or wss:// url (got ${JSON.stringify(raw.relayUrl)})`)
  if (typeof raw.handId !== 'string' || !SLUG_RE.test(raw.handId)) fail(`handId must be a lowercase slug ^[a-z0-9][a-z0-9-]{0,63}$ (got ${JSON.stringify(raw.handId)})`)
  if (typeof raw.token !== 'string' || raw.token.length < MIN_TOKEN) fail(`token must be a string of at least ${MIN_TOKEN} chars`)
  let name: string | undefined
  if (raw.name !== undefined) {
    if (typeof raw.name !== 'string') fail('name must be a string')
    name = raw.name.trim()
    if (!name) fail('name must not be empty')
    if (name.length > MAX_NAME) fail(`name must be at most ${MAX_NAME} chars`)
  }
  if (raw.directUrl !== undefined && !validWsUrl(raw.directUrl)) fail(`directUrl must be a ws:// or wss:// url (got ${JSON.stringify(raw.directUrl)})`)
  return {
    v: 1,
    hubId: raw.hubId,
    relayUrl: raw.relayUrl,
    handId: raw.handId,
    ...(name !== undefined ? { name } : {}),
    token: raw.token,
    ...(raw.directUrl !== undefined ? { directUrl: raw.directUrl as string } : {}),
  }
}

/** Encode an invite. Validates first — never mints a link the hand would reject. */
export function encodeYiHandUri(payload: YiHandInvitePayload): string {
  const p = validate(payload)
  return YI_HAND_URI_PREFIX + Buffer.from(JSON.stringify(p), 'utf8').toString('base64url')
}

/** Decode + validate an invite link. Throws a clear Error on malformed input. */
export function decodeYiHandUri(uri: string): YiHandInvitePayload {
  if (typeof uri !== 'string') fail('not a string')
  const s = uri.trim()
  if (!s.startsWith(YI_HAND_URI_PREFIX)) fail(`must start with ${YI_HAND_URI_PREFIX}`)
  const body = s.slice(YI_HAND_URI_PREFIX.length)
  if (!body) fail('empty payload')
  if (!/^[A-Za-z0-9_-]+$/.test(body)) fail('payload is not base64url')
  let raw: unknown
  try {
    raw = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'))
  } catch {
    fail('payload is not valid base64url JSON')
  }
  return validate(raw)
}
