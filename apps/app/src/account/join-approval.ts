import { PhoneJoinResolveRequest, PhoneJoinResolveResponse, type ProtocolClient } from '@wechat-cc/protocol'
import type { z } from 'zod'

export type JoinDecision = z.infer<typeof PhoneJoinResolveRequest>
export type JoinDecisionResult = 'approved' | 'denied' | 'alreadyResolved' | 'deviceLimit' | 'expired' | 'missing' | 'storage' | 'unavailable'

export async function resolvePhoneJoin(client: Pick<ProtocolClient, 'request'>, input: JoinDecision): Promise<JoinDecisionResult> {
  try {
    /* link-scan: device-only */
    const res = await client.request({ method: 'POST', path: '/v1/phone/joins/resolve', body: JSON.stringify(PhoneJoinResolveRequest.parse(input)) })
    if (res.status === 404) return 'missing'
    const body = res.json<{ error?: unknown }>()
    if (res.status === 200) {
      const result = PhoneJoinResolveResponse.safeParse(body)
      return result.success ? result.data.state : 'unavailable'
    }
    if (res.status === 409 && body.error === 'already_resolved') return 'alreadyResolved'
    if (res.status === 409 && body.error === 'device_limit') return 'deviceLimit'
    if (res.status === 410 && body.error === 'expired') return 'expired'
    if (res.status === 500 && body.error === 'device_storage_failed') return 'storage'
  } catch { /* The decision may have reached the computer. The next snapshot is authoritative. */ }
  return 'unavailable'
}
