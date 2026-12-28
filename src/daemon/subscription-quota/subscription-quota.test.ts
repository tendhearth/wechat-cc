import { mkdirSync, mkdtempSync, renameSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DeskHttpHandResult } from '../../domain/yi-protocol'
import { makeHandEntryHome } from '../../features/phone/hand-entry'
import { removeTempDir } from '../../lib/test-temp'
import { startQuotaReport } from './report-home'
import { accountId, makeSubscriptionQuota, usesSubscription } from './service'

let dir: string, aimeterPath: string
const write = (usedPct: number, version = 1) => {
  const now = Date.now()
  writeFileSync(`${aimeterPath}.tmp`, JSON.stringify({ version, updatedAt: now, providers: [{ id: 'codex', accounts: [{ id: 'codex:a@example.com', email: 'a@example.com', label: 'a', home: '~/.codex', active: true, readingAt: now, stale: false,
    windows: [{ id: 'five_hour', label: '5h', usedPct, resetAt: now + 3_600_000, windowMs: 18_000_000 }] }] }] }))
  renameSync(`${aimeterPath}.tmp`, aimeterPath)
}
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'cc-quota-')); aimeterPath = join(dir, 'aimeter', 'state.json'); mkdirSync(join(dir, 'aimeter')) })
afterEach(() => removeTempDir(dir))
const make = (over = {}) => makeSubscriptionQuota({ stateDir: dir, aimeterPath, eligible: () => true, ...over })

describe('读本机 AI Meter', () => {
  it('没给路径、文件不在、坏了、太大、版本不认识 ⇒ 什么都不显示,不报错', () => {
    expect(makeSubscriptionQuota({ stateDir: dir }).connection()).toEqual({})
    expect(make().connection()).toEqual({})
    write(40, 2); expect(make().connection()).toEqual({})
    writeFileSync(aimeterPath, '{"version":1,'); expect(make().connection()).toEqual({})
    writeFileSync(aimeterPath, ' '.repeat(2 * 1024 * 1024 + 1)); expect(make().connection()).toEqual({})
    write(40); expect(make().connection().quotaAccounts).toHaveLength(1)
  })

  it('这台电脑上的 Codex 走网关 / Claude 用 key ⇒ 不算订阅,本机读数不拿出来', () => {
    write(40); expect(make({ eligible: () => false }).connection()).toEqual({})
    writeFileSync(join(dir, 'config.toml'), 'model_provider = "gw"\n[model_providers.gw]\nbase_url = "https://gw.example.com/v1"\n')
    expect(usesSubscription('codex', { CODEX_HOME: dir })).toBe(false)
    writeFileSync(join(dir, 'config.toml'), 'model = "x"\n')
    expect(usesSubscription('codex', { CODEX_HOME: dir })).toBe(true)
    expect(usesSubscription('claude', {})).toBe(true)
    expect(usesSubscription('claude', { ANTHROPIC_BASE_URL: 'https://gw.example.com' })).toBe(false)
    expect(usesSubscription('claude', { ANTHROPIC_API_KEY: 'fake' })).toBe(false)
  })

  it('同一个账号在两台电脑上编号一样;没有邮箱的账号不会并到一起', () => {
    expect(accountId('a')('codex:Me@example.com', true)).toBe(accountId('b')('codex:me@example.com', true))
    expect(accountId('a')('codex:~/.codex', false)).not.toBe(accountId('b')('codex:~/.codex', false))
    expect(accountId('a')('codex:me@example.com', true)).toMatch(/^[0-9a-f]{16}$/)
  })

  it('别的电脑报来的读数重启后还在,带着原来的读数时间', () => {
    write(40); const [reading] = make().local()
    const home = () => makeSubscriptionQuota({ stateDir: dir, eligible: () => false })
    home().receive([reading!])
    expect(home().connection()).toEqual({ quotaAccounts: [{ ...reading, displayName: 'Codex' }] })
  })
})

describe('手报给家里', () => {
  type Req = { method: string; path: string; body?: string }
  const link = (answer: (req: Req) => DeskHttpHandResult | Promise<DeskHttpHandResult>) => {
    let cb: (s: 'ready' | 'off') => void = () => {}
    const http = vi.fn(async (req: Req) => answer(req))
    return { http, ready: () => cb('ready'), hand: { http, deskReady: () => true, onDeskStateChange: (f: typeof cb) => { cb = f; return () => {} } } as never }
  }
  const paths = (http: ReturnType<typeof link>['http']) => http.mock.calls.map(([r]) => `${r.method} ${r.path}`)
  const ok = (body: object): DeskHttpHandResult => ({ ok: true, status: 200, body: JSON.stringify(body) }) as DeskHttpHandResult

  it('连上报一次;变了再报;没变、重写同样内容不报;重连再报', async () => {
    write(40)
    const l = link(() => ok({ quota: 'v1' })), quota = make()
    const stop = startQuotaReport({ hand: l.hand, aimeterPath, readings: quota.local, gapMs: 0 })
    await expect.poll(() => l.http.mock.calls.length).toBe(2)
    expect(paths(l.http)).toEqual(['GET /v1/protocol/capabilities', 'POST /v1/quota/readings'])
    expect(l.http.mock.calls[1]![0].body).toBe(JSON.stringify({ accounts: quota.local() }))
    write(55)
    await expect.poll(() => l.http.mock.calls.length, { timeout: 5_000 }).toBe(4)
    l.ready()
    await expect.poll(() => l.http.mock.calls.length).toBe(6)
    stop(); write(60); l.ready()
    await new Promise(r => setTimeout(r, 50))
    expect(l.http).toHaveBeenCalledTimes(6)
  })

  it('老版本的家里、帮手电脑(不是主人自己的)⇒ 读数不送;家里那一头也不收', async () => {
    write(40)
    const run = vi.fn(async () => new Response('{}'))
    const notOwn = makeHandEntryHome({ isOwnActive: () => false, handleHandRequest: run })
    for (const answer of [() => ok({ routes: 'v1', topics: 'v1' }), (r: Req) => notOwn('helper', r as never) as Promise<DeskHttpHandResult>]) {
      const l = link(answer)
      const stop = startQuotaReport({ hand: l.hand, aimeterPath, readings: make().local, gapMs: 0 })
      await expect.poll(() => l.http.mock.calls.length).toBe(1)
      await new Promise(r => setTimeout(r, 30))
      expect(paths(l.http)).toEqual(['GET /v1/protocol/capabilities'])
      stop()
    }
    expect(await notOwn('helper', { method: 'POST', path: '/v1/quota/readings', body: '{}' })).toEqual({ ok: false, error: 'not_own' })
    expect(run).not.toHaveBeenCalled()
  })
})
