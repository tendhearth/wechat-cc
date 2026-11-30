import { b64uDecode, b64uEncode, derivePushKey, openPush, PushPlaintext, RELAY_ID_RE, pushDedupeKey, type SealedPush } from '@wechat-cc/protocol'
import { uuid } from '../net/uuid'
import type { PairingRecord } from '../net/pairing'
import { targetFromPlaintext, type PushTarget } from './target'

export type ComputerTarget = PushTarget & { computerId: string; deviceId: string; credentialTag: string }
export const credentialTag = (p: PairingRecord) => pushDedupeKey(0, p.deviceToken).slice(2)
export type DeliveryProof = { computerId?: string; deviceId?: string; proof: string; receivedAt: number }
export function authenticateDelivery(
  computers: readonly PairingRecord[], proof: unknown, receivedAt: number, hint?: Pick<DeliveryProof, 'computerId' | 'deviceId'>,
): { target: ComputerTarget; title: string; body: string; delivery: string } | null {
  if (!Number.isSafeInteger(receivedAt) || receivedAt <= 0) return null
  if (typeof proof === 'string') {
    if (proof.length > 4096) return null
    try { proof = JSON.parse(proof) } catch { return null }
  }
  for (const p of computers.slice(0, 10)) {
    if (hint?.computerId && (hint.computerId !== p.daemonId || hint.deviceId !== p.deviceId)) continue
    try {
      const plain = PushPlaintext.parse(openPush(derivePushKey(p.deviceToken), proof as SealedPush, receivedAt))
      const target = targetFromPlaintext(plain)
      if (target) {
        const tag = credentialTag(p)
        return {
          target: { ...target, computerId: p.daemonId, deviceId: p.deviceId, credentialTag: tag },
          title: plain.title, body: plain.body,
          delivery: `${p.daemonId}:${p.deviceId}:${tag}:${pushDedupeKey(0, b64uEncode(b64uDecode((proof as SealedPush).ct)))}`,
        }
      }
    } catch { /* No authenticated target for this credential. */ }
  }
  return null
}

export function computerNotification(n: unknown, computers: readonly PairingRecord[], receivedAt: number) {
  const request = (n as { request?: { content?: { data?: Record<string, unknown> }; trigger?: { payload?: Record<string, unknown> } } } | null)?.request
  const sources = [request?.content?.data, request?.trigger?.payload]
  for (const source of sources) {
    if (source?.wcc === undefined) continue
    const result = authenticateDelivery(computers, source.wcc, receivedAt)
    if (result) return { ...result, missing: false as const }
  }
  // Native extension routing metadata is only a hint if the original credential no longer opens the payload.
  const hint = request?.content?.data?.tendhearth as Partial<ComputerTarget> | undefined
  const missing = typeof hint?.computerId === 'string' && RELAY_ID_RE.test(hint.computerId)
  return { target: null, missing }
}

export function authenticatedPushHref(target: ComputerTarget) {
  const ticket = uuid()
  tickets.set(ticket, target)
  if (tickets.size > 16) tickets.delete(tickets.keys().next().value!)
  return `/push-open?ticket=${ticket}`
}

const tickets = new Map<string, ComputerTarget>()
export const pushTicket = (ticket: string) => tickets.get(ticket)
export const dropPushTicket = (ticket: string) => { tickets.delete(ticket) }
