import { describe, expect, it, vi } from 'vitest'
import { createYiHand } from '../../app/yi-hand'
import { createYiHub, type YiCliSayResult } from '../../app/yi-hub'
import { buildCliImage, buildResponse, parseReconcileInfo } from '../../domain/yi-protocol'
import { makeAwayImage, makeAwayImageHandler } from './away-picture'

const session = { session_id: 's1', origin_agent: 'laptop' }
const sha256 = 'a'.repeat(64)
const chunk = { mime: 'image/png', size: 3, sha256, offset: 0, nextOffset: 3, contentBase64: Buffer.from('abc').toString('base64') }

describe('家里去那台取图', () => {
  const ask = (reply: YiCliSayResult, mine: () => boolean = () => true) => makeAwayImage({ hub: { cliImage: async () => reply }, mine })(session, 't:0:0:0', 0, 0)
  const said = (result: unknown) => ask({ sent: true, result })
  it('对得上的一块原样给', async () => { expect(await said({ ok: true, ...chunk })).toEqual({ ok: true, chunk }) })
  it('没连上、老版本、没回音、那台说没有 / 太大:各说各的', async () => {
    expect(await ask({ sent: false, why: 'offline' })).toEqual({ ok: false, error: 'cli_computer_offline' })
    expect(await ask({ sent: false, why: 'unsupported' })).toEqual({ ok: false, error: 'cli_session_remote' })
    expect(await said(null)).toEqual({ ok: false, error: 'unavailable' })
    expect(await said({ ok: false, error: 'not_found' })).toEqual({ ok: false, error: 'not_found' })
    for (const error of ['not_ready', 'failed']) expect(await said({ ok: false, error })).toEqual({ ok: false, error: 'unavailable' })
    expect(await said({ ok: false, error: 'too_large' })).toEqual({ ok: false, error: 'too_large' })
  })
  it('不是图、大小或位置对不上、空块:不往手机送', async () => {
    for (const bad of [{ mime: 'text/html' }, { mime: 'image/svg+xml' }, { nextOffset: 2 }, { offset: 1, nextOffset: 4, size: 4 }, { size: 2 }, { sha256: 'x' }, { contentBase64: '', nextOffset: 0 }, { size: 21 * 1024 * 1024 }])
      expect(await said({ ok: true, ...chunk, ...bad }), JSON.stringify(bad)).toEqual({ ok: false, error: 'unavailable' })
  })
  it('等的时候主人不认这台了:拿到也不给', async () => {
    let asked = 0
    expect(await ask({ sent: true, result: { ok: true, ...chunk } }, () => asked++ === 0)).toEqual({ ok: false, error: 'cli_session_remote' })
  })
})

describe('那台答不答', () => {
  const image = { mime: 'image/png', bytes: Buffer.from('abc'), sha256 }
  it('先问这句还送不送;问得不对、不许给:不去读记录', async () => {
    const read = vi.fn(() => ({ ok: true as const, image }))
    const no = makeAwayImageHandler({ image: read, ready: async () => true, allowed: async () => false })
    expect(await no({ session_id: 's1', key: 't:0:0:0', i: 0, offset: 0 })).toEqual({ ok: false, error: 'not_found' })
    const yes = makeAwayImageHandler({ image: read, ready: async () => true, allowed: async () => true })
    expect(await makeAwayImageHandler({ image: read, ready: async () => false, allowed: async () => true })({ session_id: 's1', key: 't:0:0:0', i: 0, offset: 0 })).toEqual({ ok: false, error: 'not_ready' })
    for (const bad of [null, {}, { session_id: 's1', key: 'x', i: 0, offset: 0 }, { session_id: 's1', key: 't:0:0:0', i: -1, offset: 0 }, { session_id: 's1', key: 't:0:0:0', i: 0, offset: 1.5 }]) expect(await yes(bad)).toEqual({ ok: false, error: 'invalid' })
    expect(read).not.toHaveBeenCalled()
    expect(await yes({ session_id: 's1', key: 't:0:0:0', i: 0, offset: 0 })).toEqual({ ok: true, ...chunk })
    expect(read).toHaveBeenCalledWith('s1', { key: 't:0:0:0' }, 0)
    expect(await yes({ session_id: 's1', key: 't:0:0:0', i: 0, offset: 4 })).toEqual({ ok: false, error: 'invalid' })
  })
})

it('老版本的手没说接得住:一个字都不送', async () => {
  const hub = createYiHub(), send = vi.fn()
  hub.attach('laptop', send)
  const hello = (more: object) => hub.reconcileHand('laptop', parseReconcileInfo({ handId: 'laptop', clientName: 'x', capabilities: [], authToken: '', ...more })!)
  hello({ cliSay: true }); send.mockClear()
  const params = { session_id: 's1', key: 't:0:0:0', i: 0, offset: 0 }
  expect(await hub.cliImage('laptop', params, 50)).toEqual({ sent: false, why: 'unsupported' })
  expect(send).not.toHaveBeenCalled()
  hello({ cliSay: true, cliImage: true })
  expect(await hub.cliImage('laptop', params, 20)).toEqual({ sent: true, result: null })
  expect(JSON.parse(send.mock.calls.at(-1)![0])).toMatchObject({ method: 'cli/image', params })
  hub.dispose()
})

it('等图的时候断线重连过:旧连接要的图不往新连接上发', async () => {
  const hand = createYiHand({ handId: 'laptop', authToken: '', capabilities: [], onExec: vi.fn() })
  const ask = async (during: () => void) => {
    hand.setOutbound(() => {}, 'relay'); hand.helloFrame()
    await hand.onMessage(buildResponse(1, { sessionId: 's', cli: true }))
    hand.cli.onImage!(async () => { during(); return { ok: true, ...chunk } })
    return hand.onMessage(buildCliImage(7, { session_id: 's1', key: 't:0:0:0', i: 0, offset: 0 }))
  }
  expect(await ask(() => {})).toHaveLength(1)
  expect(await ask(() => { hand.setOutbound(null); hand.setOutbound(() => {}, 'direct') })).toEqual([])
})
