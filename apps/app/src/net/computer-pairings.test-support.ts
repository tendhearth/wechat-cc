import type { PairingRecord } from './pairing'

export function testPairing(letter: string, generation = letter): PairingRecord {
  const daemonId = 'r' + letter.repeat(26)
  return { v: 1, daemonId, relayHost: 'example.test', relayUrl: `wss://example.test/v2/phone?id=${daemonId}`,
    deviceToken: 'd' + generation.repeat(48), deviceId: generation.repeat(8), pairedAt: 1 }
}
