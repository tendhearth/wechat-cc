import { makeProtocolClient } from '@wechat-cc/protocol'
import { describe, expect, it } from 'vitest'
import { testPairing } from '../net/computer-pairings.test-support'
import { testTunnel } from '../net/tunnel.test-support'
import { authenticateJoinedDevice } from './join-auth'

describe('pending join authentication on a real v2 client', () => {
  it('keeps a pending credential when the relay sends plaintext auth_failed after hello', async () => {
    const record = testPairing('a')
    const peer = testTunnel(record.deviceToken)
    const result = authenticateJoinedDevice(record, (_, token) => makeProtocolClient({ open: () => peer.socket, token }), new AbortController().signal)
    await Promise.resolve()
    peer.hello()
    expect(peer.messages.some(message => message.t === 'req')).toBe(true)
    peer.plain({ error: 'auth_failed' })
    await expect(result).resolves.toBe('unknown')
  })

  it('accepts a 401 rejection sealed for the probe request and device token', async () => {
    const record = testPairing('a')
    const peer = testTunnel(record.deviceToken)
    const result = authenticateJoinedDevice(record, (_, token) => makeProtocolClient({ open: () => peer.socket, token }), new AbortController().signal)
    await Promise.resolve()
    peer.hello()
    const request = peer.messages.find(message => message.t === 'req')!
    peer.sealed({ t: 'res', rid: request.rid, status: 401, headers: {}, body: '{}', bodyEncoding: 'utf8' })
    await expect(result).resolves.toBe('rejected')
  })
})
