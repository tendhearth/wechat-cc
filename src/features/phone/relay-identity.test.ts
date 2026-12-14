import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { b64uEncode, verifyPhoneJoinHello, verifyRelayLogin, RELAY_ID_RE, x25519KeyPair, type JoinHello } from '@wechat-cc/protocol'
import * as protocol from '@wechat-cc/protocol'
import { FAKE_ACCOUNT_ID, FAKE_NONCE, verifyFakeComputerJoin } from '../../test-support/fake-account-service'
import { loadOrCreateRelayIdentity } from './relay-identity'

let dir: string
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'relay-ident-')) })
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

describe('relay-identity', () => {
  it('首次生成:id 形状对、文件 0600、再读是同一个 id', () => {
    const a = loadOrCreateRelayIdentity(dir)
    expect(a.id).toMatch(RELAY_ID_RE)
    if (process.platform !== 'win32') expect(statSync(join(dir, 'relay-identity.json')).mode & 0o777).toBe(0o600)
    expect(loadOrCreateRelayIdentity(dir).id).toBe(a.id)
  })
  it('签名能被中继验过', () => {
    const a = loadOrCreateRelayIdentity(dir)
    const { pub, sig } = a.sign('chal')
    expect(verifyRelayLogin(a.id, 'chal', pub, sig)).toBe(true)
  })
  it('带纪元 / 角色的登录:签进消息里,原样带回;没带 opts 照旧是老式登录', () => {
    const a = loadOrCreateRelayIdentity(dir)
    const primary = a.sign('chal', { epoch: 7, hubRole: 'primary' })
    expect(primary).toMatchObject({ epoch: 7, hubRole: 'primary' })
    expect(verifyRelayLogin(a.id, 'chal', primary.pub, primary.sig, { epoch: 7, hubRole: 'primary' })).toBe(true)
    // 纪元被签进去了:换个纪元 / 角色,或者当老式登录去验,都验不过
    expect(verifyRelayLogin(a.id, 'chal', primary.pub, primary.sig, { epoch: 8, hubRole: 'primary' })).toBe(false)
    expect(verifyRelayLogin(a.id, 'chal', primary.pub, primary.sig, { epoch: 7, hubRole: 'standby' })).toBe(false)
    expect(verifyRelayLogin(a.id, 'chal', primary.pub, primary.sig)).toBe(false)

    const standby = a.sign('chal', { epoch: 3, hubRole: 'standby' })
    expect(standby).toMatchObject({ epoch: 3, hubRole: 'standby' })
    expect(verifyRelayLogin(a.id, 'chal', standby.pub, standby.sig, { epoch: 3, hubRole: 'standby' })).toBe(true)

    const legacy = a.sign('chal', undefined)
    expect(Object.keys(legacy).sort()).toEqual(['pub', 'sig'])
    expect(verifyRelayLogin(a.id, 'chal', legacy.pub, legacy.sig)).toBe(true)
  })
  it('exposes only the three protocol-specific signing operations', async () => {
    const identity = loadOrCreateRelayIdentity(dir)
    expect(Object.keys(identity).sort()).toEqual(['id', 'sign', 'signAccountJoin', 'signPhoneJoinHello'])
    expect(protocol).not.toHaveProperty('signRelayMessage')
    const name = '书房 🌿'
    const join = identity.signAccountJoin({ accountId: FAKE_ACCOUNT_ID, nonce: FAKE_NONCE, name })
    expect(await verifyFakeComputerJoin({ computerId: identity.id, name, nonce: FAKE_NONCE, ...join })).toBe(true)
    expect(verifyRelayLogin(identity.id, FAKE_NONCE, join.pub, join.sig)).toBe(false)
    const hello: JoinHello = { v: 1, type: 'hello', computerId: identity.id,
      nonce: b64uEncode(new Uint8Array(16)), phonePub: b64uEncode(x25519KeyPair().pub) }
    const now = Math.floor(Date.now() / 1000)
    const signed = identity.signPhoneJoinHello(hello, b64uEncode(x25519KeyPair().pub), now)
    expect(verifyPhoneJoinHello(hello, signed, now)).toBe(true)
    expect(verifyRelayLogin(identity.id, hello.nonce, signed.daemonPub, signed.sig)).toBe(false)
  })
  it('文件损坏 ⇒ 抛,绝不悄悄换一台「新电脑」', () => {
    writeFileSync(join(dir, 'relay-identity.json'), '{"v":1,"seed":"短"}')
    expect(() => loadOrCreateRelayIdentity(dir)).toThrow('relay_identity_corrupt')
    expect(readFileSync(join(dir, 'relay-identity.json'), 'utf8')).toBe('{"v":1,"seed":"短"}')
  })
})
