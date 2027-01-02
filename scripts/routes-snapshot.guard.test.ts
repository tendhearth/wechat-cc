/**
 * 路由表的**行为快照**(重构第二批 5a,2026-10-20)。
 *
 * `fixtures/routes-snapshot-2026-10-20.json` 是改表之前 origin/dev(eb3c828c)上各份名单的原样:
 * 每条 /v1 路由的档位、各种令牌的 routeAllow(operator / 设备 / 链接 / federation / selftest)、
 * PHONE_ROUTES、LINK_READ_OK / LINK_WRITE_OK(连理由)、LINK_ROUTES、LAN_ONLY_OPS、PHONE_TOPICS,
 * 以及 lib.rs workbench_request_allowed 与 workbench-proxy.ts ROUTES 里解析出来的元组。
 *
 * 这里断言:只看快照里**已有的路由**,从路由表推出来的每一份和快照逐条相等(5a 提交时是整份相等,
 * 没有一条新路由)。于是:
 * - 新加一条路由不用碰快照(「加一行 + gen:routes」照旧成立);
 * - 已有路由的档位 / 令牌 / link 变了、或者被删了,这里红 —— 有意为之(比如 5b 收敛)就把快照里那一条
 *   一起改,并在 PR 里写明。
 * 快照不从表重新生成(那就是「实现验证实现」,永远绿)。
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ROUTES } from '@wechat-cc/protocol/routes'
import { ROUTE_MIN_TIER, routesForToken } from '../src/daemon/internal-api/route-tiers'
import { makeTokenRegistry } from '../src/daemon/internal-api/token-registry'
import { LAN_ONLY_OPS, LINK_READ_OK, LINK_ROUTES, LINK_WRITE_OK, MERGED_ALIASES, PHONE_ROUTES, PHONE_TOPICS } from '../src/features/phone/phone-routes'
import { WORKBENCH_ROUTES_JSON } from './gen-routes'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const snap = JSON.parse(readFileSync(join(ROOT, 'scripts', 'fixtures', 'routes-snapshot-2026-10-20.json'), 'utf8'))
const generated = JSON.parse(readFileSync(WORKBENCH_ROUTES_JSON, 'utf8')) as { tauri: string[]; devProxy: string[] }
/** 快照里出现过且目前仍在路由表或手机别名里的路由;已退役删除或表里新加的不阻挡。 */
const ACTIVE_ROUTES: ReadonlySet<string> = new Set([...Object.keys(ROUTES), ...PHONE_ROUTES])
const KNOWN: ReadonlySet<string> = new Set([...Object.keys(snap.ROUTE_MIN_TIER), ...snap.PHONE_ROUTES].filter(k => ACTIVE_ROUTES.has(k)))
const sorted = (a: Iterable<string>) => [...a].filter(k => KNOWN.has(k)).sort()
const known = <T>(o: Readonly<Record<string, T>>) => Object.fromEntries(Object.entries(o).filter(([k]) => KNOWN.has(k)))
const snapSorted = (a: readonly string[]) => a.filter(k => KNOWN.has(k)).sort()
const snapKnown = <T>(o: Readonly<Record<string, T>>) => Object.fromEntries(Object.entries(o).filter(([k]) => KNOWN.has(k)))
/**
 * 已并成别名的那几条(P3c 起,设计稿 2026-11-05-p3-one-route-family「守卫」):手机令牌的集合按「新键 ∪ 别名键」比 ——
 * 别名键(旧的 `/m/api/…`)照旧在集合里、和快照逐条比;新键(`/v1` 那一行)是同一份数据的另一个名字,比的时候拿掉,
 * 另由下面「别名的新键」那一条核对:新键在不在、link 与理由,都和它的别名键一模一样(集合不许借新键变大)。
 */
const ALIAS_TARGETS: ReadonlySet<string> = new Set(MERGED_ALIASES.map(a => a.to))
const phoneSide = (a: Iterable<string>) => [...a].filter(k => !ALIAS_TARGETS.has(k))
const knownPhone = <T>(o: Readonly<Record<string, T>>) => known(Object.fromEntries(Object.entries(o).filter(([k]) => !ALIAS_TARGETS.has(k))))

describe('从路由表推出来的名单与改造前快照逐条一致', () => {
  it('ROUTE_MIN_TIER(每条 /v1 路由的档位)', () => {
    expect(known(ROUTE_MIN_TIER)).toEqual(snapKnown(snap.ROUTE_MIN_TIER))
  })
  it('各种令牌的 routeAllow(快照里仍在用的路由)', () => {
    const reg = makeTokenRegistry(() => 'deadbeef'.repeat(8))
    reg.registerOperatorToken('op')
    expect({
      operator: sorted(reg.resolve('op')!.routeAllow!),
      device: sorted(phoneSide(PHONE_ROUTES)),
      link: sorted(phoneSide(LINK_ROUTES)),
      federation: sorted(routesForToken('federation')),
      selftest: sorted(routesForToken('selftest')),
    }).toEqual({
      operator: snapSorted(snap.tokenAllow.operator),
      device: snapSorted(snap.tokenAllow.device),
      link: snapSorted(snap.tokenAllow.link),
      federation: snapSorted(snap.tokenAllow.federation),
      selftest: snapSorted(snap.tokenAllow.selftest),
    })
  })
  // 受限外部/临时边界令牌(federation / selftest / link)仍需显式点头;
  // 本机 operator 令牌由 packages/protocol/src/routes.ts 单一事实源控制,不再要求双处手工抄表(2027-01-02)。
  it('受限边界令牌(federation / selftest / link)范围不扩大;operator 每条都在路由表显式声明', () => {
    const APPROVED_ADDITIONS: Record<'federation' | 'selftest' | 'link', string[]> = { federation: [], selftest: [], link: [] }
    const reg = makeTokenRegistry(() => 'deadbeef'.repeat(8))
    reg.registerOperatorToken('op')
    const opRoutes = [...reg.resolve('op')!.routeAllow!]
    expect(opRoutes.length).toBeGreaterThan(30)
    for (const key of opRoutes) {
      expect(ROUTES[key as keyof typeof ROUTES]?.desktop?.tokens, key).toContain('operator')
      expect(ROUTE_MIN_TIER[key], key).toBeDefined()
    }
    const all = (a: Iterable<string>) => [...a].sort()
    const want = (k: keyof typeof APPROVED_ADDITIONS) => [...snapSorted(snap.tokenAllow[k]), ...APPROVED_ADDITIONS[k]].sort()
    expect(all(routesForToken('federation'))).toEqual(want('federation'))
    expect(all(routesForToken('selftest'))).toEqual(want('selftest'))
    expect(all(phoneSide(LINK_ROUTES))).toEqual(want('link'))
  })
  it('PHONE_ROUTES / LINK_ROUTES / LAN_ONLY_OPS / PHONE_TOPICS', () => {
    expect(sorted(phoneSide(PHONE_ROUTES))).toEqual(snapSorted(snap.PHONE_ROUTES))
    expect(sorted(phoneSide(LINK_ROUTES))).toEqual(snapSorted(snap.LINK_ROUTES))
    // 这两份不是路由:整份比
    expect([...LAN_ONLY_OPS].sort()).toEqual(snap.LAN_ONLY_OPS)
    expect([...PHONE_TOPICS].sort()).toEqual([...snap.PHONE_TOPICS, 'topics', 'roster', 'phone-joins'].sort())
  })
  it('别名的新键:手机令牌经新键够得着的,和别名键一模一样(在不在、link、理由)', () => {
    expect(MERGED_ALIASES.length, '没有已并的行 ⇒ 这一条空转').toBeGreaterThan(0)
    for (const a of MERGED_ALIASES) {
      expect(PHONE_ROUTES.has(a.from), `${a.from}:别名键要在设备令牌的集合里`).toBe(true)
      expect(PHONE_ROUTES.has(a.to), `${a.to}:新键要在设备令牌的集合里`).toBe(true)
      expect(LINK_ROUTES.has(a.to), `${a.to}:链接令牌能不能走,同别名键`).toBe(LINK_ROUTES.has(a.from))
      expect(LINK_READ_OK[a.to], `${a.to}:读的理由同别名键`).toBe(LINK_READ_OK[a.from])
      expect(LINK_WRITE_OK[a.to], `${a.to}:写的理由同别名键`).toBe(LINK_WRITE_OK[a.from])
    }
  })
  it('LINK_READ_OK / LINK_WRITE_OK 连理由逐字一致', () => {
    expect(knownPhone(LINK_READ_OK)).toEqual(snapKnown(snap.LINK_READ_OK))
    expect(knownPhone(LINK_WRITE_OK)).toEqual(snapKnown(snap.LINK_WRITE_OK))
  })
  it('lib.rs 与 dev 代理的放行名单(生成物)和改造前源码里的元组一致', () => {
    expect(sorted(generated.tauri)).toEqual(snapSorted(snap.tauriAllowed))
    expect(sorted(generated.devProxy)).toEqual(snapSorted(snap.devProxyRoutes))
  })
})
