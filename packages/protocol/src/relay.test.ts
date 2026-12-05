import { describe, it, expect } from 'vitest'
import {
  base32Lower, relayIdFromPub, relayKeyPair, signRelayLogin, verifyRelayLogin, RELAY_ID_RE,
  pushTokenValid, DaemonControl, RoomControl, relayIdProtocol, RELAY_SUBPROTOCOL,
  relayLoginMessage, RELAY_ERRORS, HubRole, PrimaryStatusFrame, PrimaryOfflineFrame,
} from './relay'

describe('base32Lower', () => {
  it('RFC 4648 向量(小写、无填充)', () => {
    const e = (s: string) => base32Lower(new TextEncoder().encode(s))
    expect(e('')).toBe('')
    expect(e('f')).toBe('my')
    expect(e('fo')).toBe('mzxq')
    expect(e('foo')).toBe('mzxw6')
    expect(e('foob')).toBe('mzxw6yq')
    expect(e('fooba')).toBe('mzxw6ytb')
    expect(e('foobar')).toBe('mzxw6ytboi')
  })
})

describe('daemon id', () => {
  it('由公钥派生:r + 26 个 base32 字符,同一把钥匙永远同一个 id', () => {
    const { seed, pub } = relayKeyPair()
    const id = relayIdFromPub(pub)
    expect(id).toMatch(RELAY_ID_RE)
    expect(relayIdFromPub(relayKeyPair(seed).pub)).toBe(id)
  })
  it('公钥不是 32 字节 ⇒ 抛', () => {
    expect(() => relayIdFromPub(new Uint8Array(31))).toThrow()
  })
  it('子协议名', () => {
    expect(RELAY_SUBPROTOCOL).toBe('wcc.relay.v2')
    expect(relayIdProtocol('rabc')).toBe('id.rabc')
  })
})

describe('登录签名', () => {
  const { seed, pub } = relayKeyPair()
  const id = relayIdFromPub(pub)
  it('正确签名通过', () => {
    const r = signRelayLogin(seed, 'chal-1', id)
    expect(verifyRelayLogin(id, 'chal-1', r.pub, r.sig)).toBe(true)
  })
  it('挑战不同 ⇒ 不通过', () => {
    const r = signRelayLogin(seed, 'chal-1', id)
    expect(verifyRelayLogin(id, 'chal-2', r.pub, r.sig)).toBe(false)
  })
  it('id 不是这把公钥派生的 ⇒ 不通过(哪怕签名本身对)', () => {
    const other = relayKeyPair()
    const otherId = relayIdFromPub(other.pub)
    const r = signRelayLogin(seed, 'c', otherId)   // 用自己的钥匙签别人的 id
    expect(verifyRelayLogin(otherId, 'c', r.pub, r.sig)).toBe(false)
  })
  it('畸形输入 ⇒ false,不抛', () => {
    expect(verifyRelayLogin(id, 'c', '!!', '??')).toBe(false)
    expect(verifyRelayLogin(id, 'c', '', '')).toBe(false)
  })
})

describe('带纪元的登录签名(多机 hub)', () => {
  const { seed, pub } = relayKeyPair()
  const id = relayIdFromPub(pub)
  const text = (b: Uint8Array) => new TextDecoder().decode(b)

  it('不带 epoch ⇒ 老格式字节一字不差', () => {
    const legacy = new TextEncoder().encode(`wechat-cc/relay/v2/login:c1:${id}`)
    expect(relayLoginMessage('c1', id)).toEqual(legacy)
    expect(relayLoginMessage('c1', id, {})).toEqual(legacy)
    expect(relayLoginMessage('c1', id, { hubRole: 'standby' })).toEqual(legacy)
  })
  it('带 epoch ⇒ login-epoch 前缀,角色默认 primary', () => {
    expect(text(relayLoginMessage('c1', id, { epoch: 3 }))).toBe(`wechat-cc/relay/v2/login-epoch:c1:${id}:3:primary`)
    expect(text(relayLoginMessage('c1', id, { epoch: 7, hubRole: 'standby' }))).toBe(`wechat-cc/relay/v2/login-epoch:c1:${id}:7:standby`)
  })
  it('epoch 非法 ⇒ 抛', () => {
    for (const epoch of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => relayLoginMessage('c', id, { epoch })).toThrow()
      expect(() => signRelayLogin(seed, 'c', id, { epoch })).toThrow()
    }
    expect(() => relayLoginMessage('c', id, { epoch: 1, hubRole: 'boss' as never })).toThrow()
  })
  it('老调用(3 参 / 4 参)不变:回包只有 pub / sig', () => {
    const r = signRelayLogin(seed, 'c', id)
    expect(Object.keys(r).sort()).toEqual(['pub', 'sig'])
    expect(verifyRelayLogin(id, 'c', r.pub, r.sig)).toBe(true)
  })
  it('带纪元签、带同样纪元验 ⇒ 通过;回包带 epoch / hubRole', () => {
    const r = signRelayLogin(seed, 'c', id, { epoch: 2 })
    expect(r).toMatchObject({ epoch: 2, hubRole: 'primary' })
    expect(verifyRelayLogin(id, 'c', r.pub, r.sig, { epoch: 2 })).toBe(true)
    expect(verifyRelayLogin(id, 'c', r.pub, r.sig, { epoch: 2, hubRole: 'primary' })).toBe(true)
    const s = signRelayLogin(seed, 'c', id, { epoch: 2, hubRole: 'standby' })
    expect(verifyRelayLogin(id, 'c', s.pub, s.sig, { epoch: 2, hubRole: 'standby' })).toBe(true)
  })
  it('纪元 / 角色 / 格式对不上 ⇒ 不通过', () => {
    const r = signRelayLogin(seed, 'c', id, { epoch: 2 })
    expect(verifyRelayLogin(id, 'c', r.pub, r.sig, { epoch: 3 })).toBe(false)
    expect(verifyRelayLogin(id, 'c', r.pub, r.sig, { epoch: 2, hubRole: 'standby' })).toBe(false)
    expect(verifyRelayLogin(id, 'c', r.pub, r.sig)).toBe(false)   // 带纪元的签名当老格式验
    const legacy = signRelayLogin(seed, 'c', id)
    expect(verifyRelayLogin(id, 'c', legacy.pub, legacy.sig, { epoch: 1 })).toBe(false)
  })
  it('验签时纪元非法 ⇒ false,不抛', () => {
    const r = signRelayLogin(seed, 'c', id, { epoch: 1 })
    expect(verifyRelayLogin(id, 'c', r.pub, r.sig, { epoch: 0 })).toBe(false)
  })
  it('epoch_stale 在错误表里;HubRole 只有 primary / standby', () => {
    expect(RELAY_ERRORS).toContain('epoch_stale')
    expect(HubRole.options).toEqual(['primary', 'standby'])
    expect(HubRole.safeParse('fenced').success).toBe(false)
  })
})

describe('推送 token 校验', () => {
  it('APNs:64–200 位十六进制', () => {
    expect(pushTokenValid('apns', 'a'.repeat(64))).toBe(true)
    expect(pushTokenValid('apns_sandbox', 'F'.repeat(64))).toBe(true)
    expect(pushTokenValid('apns', 'g'.repeat(64))).toBe(false)
    expect(pushTokenValid('apns', 'a'.repeat(63))).toBe(false)
  })
  it('FCM:20–4096 个 [A-Za-z0-9:_-]', () => {
    expect(pushTokenValid('fcm', 'abc:DEF_ghi-' + 'x'.repeat(20))).toBe(true)
    expect(pushTokenValid('fcm', 'short')).toBe(false)
    expect(pushTokenValid('fcm', 'has space ' + 'x'.repeat(20))).toBe(false)
  })
})

describe('控制帧 schema', () => {
  it('daemon → 房间', () => {
    expect(DaemonControl.safeParse({ pub: 'p', sig: 's' }).success).toBe(true)
    expect(DaemonControl.safeParse({ push_reg: { device: 'ab12cd34', platform: 'apns', token: 'a'.repeat(64) } }).success).toBe(true)
    expect(DaemonControl.safeParse({ push_unreg: { device: 'ab12cd34' } }).success).toBe(true)
    expect(DaemonControl.safeParse({ push: { device: 'ab12cd34', sealed: { v: 1, iv: 'i', ct: 'c' }, collapseId: 't1', ref: 'r1' } }).success).toBe(true)
    expect(DaemonControl.safeParse({ push: { device: '../x', sealed: { v: 1, iv: 'i', ct: 'c' } } }).success).toBe(false)
    expect(DaemonControl.safeParse({ push: { device: 'ab12cd34', sealed: { v: 1, iv: 'i', ct: 'c'.repeat(3501) } } }).success).toBe(false)
    expect(DaemonControl.safeParse({ push_sync: { devices: [] } }).success).toBe(true)
    expect(DaemonControl.safeParse({ push_sync: { devices: ['ab12cd34', 'dev_2'] } }).success).toBe(true)
    expect(DaemonControl.safeParse({ push_sync: { devices: ['../x'] } }).success).toBe(false)
    expect(DaemonControl.safeParse({ push_sync: { devices: Array.from({ length: 64 }, (_, i) => `d${i}`) } }).success).toBe(true)
    expect(DaemonControl.safeParse({ push_sync: { devices: Array.from({ length: 65 }, (_, i) => `d${i}`) } }).success).toBe(false)
    expect(DaemonControl.safeParse({ push_sync: {} }).success).toBe(false)
  })
  it('daemon → 房间:登录帧可带 epoch / hubRole(不会被剥掉)', () => {
    const m = DaemonControl.safeParse({ pub: 'p', sig: 's', epoch: 3, hubRole: 'standby' })
    expect(m.success && m.data).toEqual({ pub: 'p', sig: 's', epoch: 3, hubRole: 'standby' })
    expect(DaemonControl.safeParse({ pub: 'p', sig: 's', hubRole: 'boss' }).success).toBe(false)
  })
  it('房间 → 备机:primary_status / primary_offline', () => {
    expect(PrimaryStatusFrame.safeParse({ primary_status: { online: true, epoch: 2 } }).success).toBe(true)
    expect(PrimaryStatusFrame.safeParse({ primary_status: { online: false, epoch: 0 } }).success).toBe(true)
    expect(PrimaryStatusFrame.safeParse({ primary_status: { online: 'yes', epoch: 2 } }).success).toBe(false)
    expect(PrimaryOfflineFrame.safeParse({ primary_offline: { epoch: 2, at: 1_700_000_000_000 } }).success).toBe(true)
    expect(PrimaryOfflineFrame.safeParse({ primary_offline: { epoch: 2 } }).success).toBe(false)
    expect(RoomControl.safeParse({ primary_status: { online: true, epoch: 2 } }).success).toBe(true)
    expect(RoomControl.safeParse({ primary_offline: { epoch: 2, at: 1 } }).success).toBe(true)
  })
  it('房间 → daemon', () => {
    expect(RoomControl.safeParse({ challenge: 'c', ts: 1 }).success).toBe(true)
    expect(RoomControl.safeParse({ login_ok: true }).success).toBe(true)
    expect(RoomControl.safeParse({ push_result: { device: 'ab12cd34', ok: false, code: 'BadDeviceToken', ref: 'r' } }).success).toBe(true)
    expect(RoomControl.safeParse({ push_invalid: { device: 'ab12cd34' } }).success).toBe(true)
    expect(RoomControl.safeParse({ error: 'rate_limited' }).success).toBe(true)
  })
})
