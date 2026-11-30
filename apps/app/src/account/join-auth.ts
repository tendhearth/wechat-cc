import { PHONE_API_SCHEMAS, PHONE_CALLS, phoneCallRequest, toProtocolRequest, type ProtocolClient } from '@wechat-cc/protocol'
import type { PairingRecord } from '../net/pairing'

export type JoinAuthentication = 'accepted' | 'rejected' | 'unknown'

export async function authenticateJoinedDevice(
  record: PairingRecord,
  connect: (url: string, token: string) => ProtocolClient,
  signal: AbortSignal,
): Promise<JoinAuthentication> {
  if (signal.aborted) return 'unknown'
  const client = connect(record.relayUrl, record.deviceToken)
  const close = () => client.close()
  signal.addEventListener('abort', close, { once: true })
  try {
    /* link-scan: device-only */
    const res = await client.request(toProtocolRequest(phoneCallRequest(PHONE_CALLS.set.state)))
    if (client.version() !== 2) return 'unknown'
    if (res.status === 401) return 'rejected'
    if (res.status !== 200) return 'unknown'
    const result = PHONE_API_SCHEMAS[PHONE_CALLS.set.state.key]!.safeParse(res.json())
    const state = result.success ? result.data as { ok: boolean; remote?: { devices: Array<{ id: string; current: boolean }> } } : null
    return state?.ok && state.remote?.devices.some(d => d.current && d.id === record.deviceId) ? 'accepted' : 'unknown'
  } catch {
    // An unrecognized device receives a plaintext auth_failed, which the relay can also send.
    return 'unknown'
  } finally {
    signal.removeEventListener('abort', close)
    close()
  }
}
