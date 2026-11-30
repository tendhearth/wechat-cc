import { describe, expect, it, vi } from 'vitest'
import type { ProtocolResponse } from '@wechat-cc/protocol'
import { resolvePhoneJoin } from './join-approval'

describe('paired phone join decisions', () => {
  it.each([
    [200, { state: 'approved' }, 'approved'],
    [200, { state: 'denied' }, 'denied'],
    [409, { error: 'already_resolved', state: 'approved' }, 'alreadyResolved'],
    [409, { error: 'device_limit' }, 'deviceLimit'],
    [410, { error: 'expired' }, 'expired'],
    [404, { error: 'not_found' }, 'missing'],
    [500, { error: 'device_storage_failed' }, 'storage'],
    [403, { error: 'route_not_allowed' }, 'unavailable'],
    [200, { state: 'pending' }, 'unavailable'],
  ])('maps daemon status %i and %j to %s', async (status, body, expected) => {
    const request = vi.fn(async () => ({ status, json: () => body }) as ProtocolResponse)
    const input = { requestId: 'A'.repeat(22), decision: 'allow' as const }
    expect(await resolvePhoneJoin({ request }, input)).toBe(expected)
    expect(request).toHaveBeenCalledExactlyOnceWith({
      method: 'POST', path: '/v1/phone/joins/resolve', body: JSON.stringify(input),
    })
  })
})
