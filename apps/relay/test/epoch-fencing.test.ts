import { describe, it, expect } from 'vitest'
import { env, runInDurableObject } from 'cloudflare:test'
import { signRelayLogin, type HubRoleT } from '@wechat-cc/protocol'
import type { Room } from '../src/room'
import { connectDaemon, connectPhone, newIdentity, openDaemonSocket, type Ident, type Sock } from './helpers'

/** 签纪元登录,返回 socket 与登录后的第一帧(login_ok 或 error)。 */
async function loginEpoch(ident: Ident, opts?: { epoch: number; hubRole?: HubRoleT }): Promise<{ s: Sock; first: any }> {
  const s = await openDaemonSocket(ident.id)
  const ch = await s.next()
  s.ws.send(JSON.stringify(signRelayLogin(ident.seed, ch.challenge, ident.id, opts)))
  return { s, first: await s.next() }
}

async function storedEpoch(id: string): Promise<number | undefined> {
  const stub = env.ROOM.get(env.ROOM.idFromName(id))
  return runInDurableObject(stub, async (_room: Room, state) => state.storage.get<number>('hub_epoch'))
}

/** 手机发一帧,断言它到了 want(并顺手拿回流号)。 */
async function phoneReaches(id: string, want: Sock, tag: string): Promise<Sock> {
  const p = await connectPhone(id)
  p.ws.send(JSON.stringify({ hs: tag }))
  expect(await want.next()).toMatchObject({ frame: { hs: tag } })
  return p
}

describe('房间:hub 纪元护栏', () => {
  it('纪元为 0:老 daemon 登录、替换、收手机帧一切照旧,不写 hub_epoch', async () => {
    const first = await connectDaemon()
    const second = await connectDaemon(first.ident)
    expect(await first.closed).toBe(4000)
    await phoneReaches(first.ident.id, second, 'legacy')
    expect(await storedEpoch(first.ident.id)).toBeUndefined()
  })

  it('主机 epoch=1 → epoch=2 顶掉旧的;旧纪元重连收 epoch_stale(4009),在线的 epoch=2 不受影响', async () => {
    const ident = newIdentity()
    const p1 = await loginEpoch(ident, { epoch: 1 })
    expect(p1.first).toEqual({ login_ok: true })
    expect(await storedEpoch(ident.id)).toBe(1)

    const p2 = await loginEpoch(ident, { epoch: 2, hubRole: 'primary' })
    expect(p2.first).toEqual({ login_ok: true })
    expect(await p1.s.next()).toEqual({ error: 'epoch_stale' })   // 被更高纪元顶掉:直接告诉它过期了
    expect(await p1.s.closed).toBe(4009)
    expect(await storedEpoch(ident.id)).toBe(2)

    const phone = await phoneReaches(ident.id, p2.s, 'a')
    const stale = await loginEpoch(ident, { epoch: 1 })
    expect(stale.first).toEqual({ error: 'epoch_stale' })
    expect(await stale.s.closed).toBe(4009)
    expect(await storedEpoch(ident.id)).toBe(2)

    // epoch=2 还是当前主机:手机帧照常到,同一条手机流没被踢
    phone.ws.send(JSON.stringify({ hs: 'b' }))
    expect(await p2.s.next()).toMatchObject({ frame: { hs: 'b' } })
    expect(phone.msgs).toEqual([])
  })

  it('同纪元重连照旧 replaced(4000),不算过期', async () => {
    const ident = newIdentity()
    const a = await loginEpoch(ident, { epoch: 3 })
    const b = await loginEpoch(ident, { epoch: 3 })
    expect(b.first).toEqual({ login_ok: true })
    expect(await a.s.closed).toBe(4000)
    await phoneReaches(ident.id, b.s, 'same')
  })

  it('纪元非法 / 签名纪元对不上 / 只带角色不带纪元 ⇒ login_failed', async () => {
    const ident = newIdentity()
    for (const tamper of [
      (r: any) => ({ ...r, epoch: 0 }),
      (r: any) => ({ ...r, epoch: 1.5 }),
      (r: any) => ({ ...r, epoch: 9 }),                 // 签的是 2,报的是 9
      (r: any) => ({ ...r, hubRole: 'standby' }),       // 签的是 primary
      (r: any) => ({ pub: r.pub, sig: r.sig, hubRole: 'standby' }),
    ]) {
      const s = await openDaemonSocket(ident.id)
      const ch = await s.next()
      s.ws.send(JSON.stringify(tamper(signRelayLogin(ident.seed, ch.challenge, ident.id, { epoch: 2 }))))
      expect(await s.next()).toEqual({ error: 'login_failed' })
      expect(await s.closed).toBe(4001)
    }
    expect(await storedEpoch(ident.id)).toBeUndefined()
  })

  it('备机:收 primary_status,不顶主机、不接手机流;主机断开收 primary_offline', async () => {
    const ident = newIdentity()
    const primary = await loginEpoch(ident, { epoch: 1 })
    const phone = await phoneReaches(ident.id, primary.s, 'before')

    const standby = await loginEpoch(ident, { epoch: 1, hubRole: 'standby' })
    expect(standby.first).toEqual({ login_ok: true })
    expect(await standby.s.next()).toEqual({ primary_status: { online: true, epoch: 1 } })
    expect(await storedEpoch(ident.id)).toBe(1)

    // 主机还在、手机流还走主机
    phone.ws.send(JSON.stringify({ hs: 'after' }))
    expect(await primary.s.next()).toMatchObject({ frame: { hs: 'after' } })
    const fresh = await phoneReaches(ident.id, primary.s, 'fresh')

    // 备机想往手机流里写、想动推送 ⇒ 什么也不发生;心跳照回
    const stream = (await (async () => { fresh.ws.send(JSON.stringify({ hs: 'x' })); return primary.s.next() })()).stream
    standby.s.ws.send(JSON.stringify({ stream, frame: { hijack: true } }))
    standby.s.ws.send(JSON.stringify({ push_reg: { device: 'dev1', platform: 'apns', token: 'a'.repeat(64) } }))
    standby.s.ws.send(JSON.stringify({ ping: 7 }))
    expect(await standby.s.next()).toEqual({ pong: 7 })
    expect(fresh.msgs).toEqual([])
    const regs = await runInDurableObject(env.ROOM.get(env.ROOM.idFromName(ident.id)), async (_r: Room, state) => state.storage.list({ prefix: 'reg:' }))
    expect(regs.size).toBe(0)

    // 主机断开 ⇒ 手机 daemon_offline;备机收 primary_offline,手机不会被路由到备机
    primary.s.ws.close(1000)
    expect(await phone.next()).toEqual({ error: 'daemon_offline' })
    const off = await standby.s.next()
    expect(off).toMatchObject({ primary_offline: { epoch: 1 } })
    expect(typeof off.primary_offline.at).toBe('number')
    const orphan = await connectPhone(ident.id)
    expect(await orphan.next()).toEqual({ error: 'daemon_offline' })

    // 备机断开不触发任何东西(没有主机也不会重复发 offline)
    const standby2 = await loginEpoch(ident, { epoch: 1, hubRole: 'standby' })
    expect(await standby2.s.next()).toEqual({ primary_status: { online: false, epoch: 1 } })
    standby.s.ws.close(1000)
    await standby.s.closed

    // 备机升主(epoch+1):其余备机收 primary_status online,手机流走新主机
    const promoted = await loginEpoch(ident, { epoch: 2 })
    expect(promoted.first).toEqual({ login_ok: true })
    expect(await standby2.s.next()).toEqual({ primary_status: { online: true, epoch: 2 } })
    await phoneReaches(ident.id, promoted.s, 'promoted')
    expect(await storedEpoch(ident.id)).toBe(2)
  })

  it('备机登录时没有主机 ⇒ primary_status online=false', async () => {
    const ident = newIdentity()
    const standby = await loginEpoch(ident, { epoch: 4, hubRole: 'standby' })
    expect(standby.first).toEqual({ login_ok: true })
    expect(await standby.s.next()).toEqual({ primary_status: { online: false, epoch: 0 } })
    expect(await storedEpoch(ident.id)).toBeUndefined()   // 备机不写纪元
    const phone = await connectPhone(ident.id)
    expect(await phone.next()).toEqual({ error: 'daemon_offline' })
  })

  it('房间纪元 ≥ 1 之后,不带纪元的老登录 ⇒ epoch_stale,在线主机不动', async () => {
    const ident = newIdentity()
    const primary = await loginEpoch(ident, { epoch: 1 })
    expect(primary.first).toEqual({ login_ok: true })
    const legacy = await loginEpoch(ident)
    expect(legacy.first).toEqual({ error: 'epoch_stale' })
    expect(await legacy.s.closed).toBe(4009)
    await phoneReaches(ident.id, primary.s, 'still-primary')

    // 主机下线后也一样:纪元记在 storage 里,老 daemon 回不来
    primary.s.ws.close(1000)
    await primary.s.closed
    const again = await loginEpoch(ident)
    expect(again.first).toEqual({ error: 'epoch_stale' })
  })

  it('老 daemon 在线时,带纪元的主机登录顶掉它(老的收 epoch_stale)', async () => {
    const legacy = await connectDaemon()
    const p = await loginEpoch(legacy.ident, { epoch: 1 })
    expect(p.first).toEqual({ login_ok: true })
    expect(await legacy.next()).toEqual({ error: 'epoch_stale' })
    expect(await legacy.closed).toBe(4009)
    await phoneReaches(legacy.ident.id, p.s, 'upgraded')
  })
})
