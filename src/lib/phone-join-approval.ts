import { PhoneJoinResolveRequest, workbenchErrorHttp, type PendingPhoneJoin, type PhoneJoinStatus } from '@wechat-cc/protocol'

export type PhoneJoinDecision = { ok: true; state: 'approved' | 'denied'; phoneName: string } |
  { ok: false; error: 'join_unavailable' | 'phone_join_device_only' | 'not_found' | 'expired' | 'already_resolved' | 'device_limit' | 'device_storage_failed'; state?: PhoneJoinStatus }

export interface PhoneJoinApprovals {
  pending(): { items: PendingPhoneJoin[] }
  resolve(requestId: string, decision: 'allow' | 'deny', authorized?: () => boolean): Promise<PhoneJoinDecision>
}

export function phoneJoinHttpError(code: string, state?: PhoneJoinStatus) {
  const { status, error } = workbenchErrorHttp(code, 'phoneJoin')
  return { status, body: { error, ...(state ? { state } : {}) } }
}

export async function resolvePhoneJoin(approvals: PhoneJoinApprovals, body: unknown, authorized?: () => boolean) {
  const input = PhoneJoinResolveRequest.safeParse(body)
  if (!input.success) return { status: 400, body: { error: 'bad_request' } }
  const result = await approvals.resolve(input.data.requestId, input.data.decision, authorized)
  return result.ok ? { status: 200, body: { state: result.state } } :
    phoneJoinHttpError(result.error === 'expired' ? 'phone_join_expired' : result.error, result.state)
}
