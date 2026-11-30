import { PUSH_DEDUPE_TTL_MS, PUSH_MAX_SKEW_MS, RELAY_ID_RE } from '@wechat-cc/protocol'
import type { PairingRecord } from '../net/pairing'
import { authenticateDelivery, type DeliveryProof } from './computer-target'

export const DELIVERY_FILE = 'tendhearth-push-deliveries.json'
const ID = /^[a-f0-9-]{36}$/

export function deliveryId(value: unknown): string | null {
  return typeof value === 'string' && ID.test(value) ? value : null
}

export function deliveryHref(id: string) {
  return '/push-open?deliveryId=' + id
}

export function readDelivery(raw: string | null, id: string): DeliveryProof | null {
  if (!raw || raw.length > 160_000 || !deliveryId(id)) return null
  try {
    const value = JSON.parse(raw)?.[id] as Partial<DeliveryProof> | undefined
    if (!value || typeof value.computerId !== 'string' || !RELAY_ID_RE.test(value.computerId) ||
        typeof value.deviceId !== 'string' || !/^[a-f0-9]{8}$/.test(value.deviceId) ||
        typeof value.proof !== 'string' || value.proof.length > 4096 ||
        typeof value.receivedAt !== 'number' || !Number.isSafeInteger(value.receivedAt) || value.receivedAt <= 0) return null
    return { computerId: value.computerId, deviceId: value.deviceId, proof: value.proof, receivedAt: value.receivedAt }
  } catch { return null }
}

export function authenticateStoredDelivery(computers: readonly PairingRecord[], record: DeliveryProof, now: number) {
  if (record.receivedAt < now - PUSH_DEDUPE_TTL_MS || record.receivedAt > now + PUSH_MAX_SKEW_MS) return null
  // Check the authenticated plaintext timestamp at click time as well as the native receipt's retention.
  return authenticateDelivery(computers, record.proof, now, record)
}

export function notificationDeliveryId(notification: unknown) {
  const request = (notification as { request?: {
    content?: { data?: Record<string, unknown> }; trigger?: { payload?: Record<string, unknown> };
  } } | null)?.request
  return deliveryId(request?.content?.data?.tendhearthDeliveryId ?? request?.trigger?.payload?.tendhearthDeliveryId)
}
