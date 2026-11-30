import type { PairingRecord } from '../net/pairing'
import type { PushDeps, PushStatus } from './register'
import { syncPush } from './register'

/** Each authenticated short connection receives the same current native token. */
export async function syncComputerPush(
  computers: readonly PairingRecord[],
  deps: Omit<PushDeps, 'deviceId' | 'deviceToken' | 'keys' | 'register'>,
  scoped: (p: PairingRecord) => Pick<PushDeps, 'keys' | 'register'>,
  signal: AbortSignal,
): Promise<Map<string, PushStatus>> {
  let token: Promise<string> | undefined
  const status = new Map<string, PushStatus>()
  for (const p of computers) {
    if (signal.aborted) break
    try {
      const result = await syncPush({
        ...deps, ...scoped(p), deviceId: p.deviceId, deviceToken: p.deviceToken,
        nativeToken: () => token ??= deps.nativeToken(),
      })
      if (!signal.aborted) status.set(p.daemonId, result)
    } catch {
      if (!signal.aborted) status.set(p.daemonId, 'failed')
    }
  }
  return status
}
