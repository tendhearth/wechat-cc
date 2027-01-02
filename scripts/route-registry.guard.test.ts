/**
 * 路由白名单的**接缝守卫**(2026-09-27 梳理第 3 步;2026-10-20 重构第二批 5a 改写)。
 *
 * 以前桌面能调的一条路由要手抄在四五处(route-tiers / operator routeAllow / workbench-proxy.ts /
 * lib.rs),这条测试解析源码比对四份名单的包含关系。5a 起它们都从路由表
 * `packages/protocol/src/routes.ts` 推出来,于是这里改成钉三件事:
 *
 * 1. 生成物 `apps/desktop/src-tauri/generated/workbench-routes.json` 和表一致(重新生成一遍比字节)。
 * 2. lib.rs 与 workbench-proxy.ts 真的读那份生成物,没有再手写一份名单。
 * 3. 表内的约束 —— 就是原来四份名单之间的包含关系:devProxy ⇒ tauri(matter 那几条只走 tauri)、
 *    tauri ⇒ operator(宿主代理拿的是 operator 凭据)、每条桌面路由都有已知档位。
 *
 * 4. 主人工作区(待办、记下的想法)那份名单(2026-10-21 架构复查 1-②):以前 lib.rs、api.js、test-shim.ts
 *    各手写一份、没人核对;现在表里 `desktop.ownerWorkspace` 是唯一声明,lib.rs / test-shim.ts 读生成物,
 *    api.js 读 gen:routes 写进 webview 的那份 `apps/desktop/src/generated/daemon-calls.js`(架构终态 F5 起;以前照抄一份)。
 *
 * 逐条行为没变由 `routes-snapshot.guard.test.ts` 对着改造前的快照证明;ownerWorkspace 那份对着下面
 * FORMER_OWNER_WORKSPACE(改造前三处手写名单的原样)证明。
 */
import { describe, it, expect } from 'vitest'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ROUTES } from '../packages/protocol/src/routes'
import { DAEMON_CALLS_JS, PERMISSION_DISPLAY_JS, renderDaemonCalls, renderPermissionDisplay, renderStatusTable, renderWorkbenchRoutes, STATUS_TABLE_JS, WORKBENCH_ROUTES_JSON } from './gen-routes'
import { makeTokenRegistry } from '../src/daemon/internal-api/token-registry'
import { ROUTE_MIN_TIER, TIER_RANK } from '../src/daemon/internal-api/route-tiers'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const read = (...p: string[]) => readFileSync(join(ROOT, ...p), 'utf8')

const LIB_RS = read('apps', 'desktop', 'src-tauri', 'src', 'lib.rs')
const GENERATED = readFileSync(WORKBENCH_ROUTES_JSON, 'utf8')
const generated = JSON.parse(GENERATED) as { version: number; tauri: string[]; devProxy: string[]; ownerWorkspace: string[] }

/** 从 `name` 之后的第一个 `{` 起按花括号配对截函数体(不靠行尾,CRLF 安全)。 */
function fnBody(src: string, name: string): string {
  const start = src.indexOf(name)
  if (start < 0) throw new Error(`lib.rs 里找不到 ${name}`)
  const open = src.indexOf('{', start)
  let depth = 0, end = open
  for (; end < src.length; end++) {
    if (src[end] === '{') depth++
    else if (src[end] === '}') { depth--; if (depth === 0) break }
  }
  return src.slice(open, end + 1)
}

const desktopRows = Object.entries(ROUTES).flatMap(([key, r]) => (r.desktop ? [{ key, d: r.desktop }] : []))
const diff = (a: Iterable<string>, b: ReadonlySet<string>) => [...a].filter(k => !b.has(k)).sort()

describe('桌面白名单生成物与路由表一致', () => {
  it('workbench-routes.json 是最新的(否则跑 bun run gen:routes)', () => {
    expect(renderWorkbenchRoutes(GENERATED), '跑 bun run gen:routes 再提交').toBe(GENERATED)
  })
  it('apps/desktop/src/generated/daemon-calls.js 是最新的(否则跑 bun run gen:routes)', () => {
    expect(readFileSync(DAEMON_CALLS_JS, 'utf8').replace(/\r\n/g, '\n'), '跑 bun run gen:routes 再提交').toBe(renderDaemonCalls())
  })
  it('桌面审批展示生成物是最新的', () => {
    const checkedIn = readFileSync(PERMISSION_DISPLAY_JS, 'utf8').replace(/\r\n/g, '\n')
    expect(checkedIn === renderPermissionDisplay(), '跑 bun run gen:routes 再提交').toBe(true)
  })
  it('桌面审批展示在禁止运行时编译的环境里加载和校验', () => {
    execFileSync('bun', ['-e', `
      import assert from 'node:assert/strict'
      let attempts = 0
      const blocked = () => { attempts++; throw Error('runtime compilation blocked') }
      globalThis.Function = new Proxy(globalThis.Function, { apply: blocked, construct: blocked })
      const { PermissionDisplaySchema } = await import('./apps/desktop/src/generated/permission-display.js')
      assert.equal(PermissionDisplaySchema.safeParse({ body: { kind: 'command', command: 'echo fixture' } }).success, true)
      assert.equal(PermissionDisplaySchema.safeParse({ body: { kind: 'command', command: 1 } }).success, false)
      assert.equal(attempts, 0)
    `], { cwd: ROOT, stdio: 'pipe' })
  })
  it('apps/desktop/src/generated/status-table.js 是最新的(状态表 + 中文词,否则跑 bun run gen:routes)', () => {
    expect(readFileSync(STATUS_TABLE_JS, 'utf8').replace(/\r\n/g, '\n'), '跑 bun run gen:routes 再提交').toBe(renderStatusTable())
  })
  it('CRLF 检出下也算一致(Windows 的 git autocrlf 会把生成物改成 CRLF)', () => {
    const crlf = GENERATED.replace(/\r?\n/g, '\r\n')
    expect(JSON.parse(crlf)).toEqual(generated)
  })
  it('带 version,且两份名单都抓到了东西(抓空 = 守卫沉默)', () => {
    expect(Number.isInteger(generated.version) && generated.version >= 1).toBe(true)
    expect(generated.tauri.length).toBeGreaterThanOrEqual(30)
    expect(generated.devProxy.length).toBeGreaterThanOrEqual(25)
  })
  it('名单内容变了 ⇒ version 加一;没变 ⇒ version 不动', () => {
    const bumped = JSON.parse(renderWorkbenchRoutes(JSON.stringify({ ...generated, tauri: generated.tauri.slice(1) })))
    expect(bumped.version).toBe(generated.version + 1)
    expect(JSON.parse(renderWorkbenchRoutes(JSON.stringify({ ...generated, ownerWorkspace: generated.ownerWorkspace.slice(1) }))).version).toBe(generated.version + 1)
    expect(JSON.parse(renderWorkbenchRoutes(GENERATED)).version).toBe(generated.version)
  })
  it('上一份还没有 ownerWorkspace(10-21 之前生成的)⇒ 补上这份名单不加版本(放行范围没变,只是挪了地方)', () => {
    const { ownerWorkspace: _, ...before } = generated
    const next = JSON.parse(renderWorkbenchRoutes(JSON.stringify(before)))
    expect(next.version).toBe(generated.version)
    expect(next.ownerWorkspace).toEqual(generated.ownerWorkspace)
  })
})

describe('lib.rs 与 workbench-proxy.ts 读的是生成物,不再手写名单', () => {
  it('lib.rs include_str! 那份 JSON,workbench_request_allowed 里没有手写的 ("GET", "/v1/…") 元组', () => {
    expect(LIB_RS).toContain('include_str!("../generated/workbench-routes.json")')
    const body = fnBody(LIB_RS, 'fn workbench_request_allowed')
    expect(body.match(/\(\s*"(GET|POST)"\s*,\s*"\/v1\//g) ?? []).toEqual([])
    expect(body).toContain('workbench_routes()')
  })
  it('lib.rs 测试里「应放行」的那一半从生成物逐条读,不再照抄一份路径表(架构终态 F5)', () => {
    const tests = LIB_RS.slice(LIB_RS.indexOf('fn allows_only_the_exact_workbench_method_route_pairs'))
    const allowedBlock = tests.slice(0, tests.indexOf('to be allowed'))
    expect(allowedBlock).toContain('generated_keys("tauri")')
    expect([...allowedBlock.matchAll(/\(\s*"(GET|POST)"\s*,\s*"\/v1\//g)]).toEqual([])
  })
  it('workbench-proxy.ts import 生成物、ROUTES 取 devProxy', () => {
    const src = read('apps', 'desktop', 'workbench-proxy.ts')
    expect(src).toContain("from './src-tauri/generated/workbench-routes.json'")
    expect(src).toContain('new Set(WORKBENCH_ROUTES.devProxy)')
    expect(src.match(/'(GET|POST) \/v1\//g) ?? []).toEqual([])
  })
})

describe('路由表内的约束(原来四份名单之间的包含关系)', () => {
  const tauri = new Set(desktopRows.filter(r => r.d.tauri).map(r => r.key))
  const dev = new Set(desktopRows.filter(r => r.d.devProxy).map(r => r.key))
  const reg = makeTokenRegistry(() => 'deadbeef'.repeat(8))
  reg.registerOperatorToken('op')
  const op = new Set(reg.resolve('op')!.routeAllow!)

  it('dev 代理放行的每一条,打包版也放行(别让功能只在浏览器预览里能用)', () => {
    expect(diff(dev, tauri)).toEqual([])
  })
  it('打包版独有的路由是 matter 的宿主入口和本机终端聚焦', () => {
    expect(diff(tauri, dev).filter(k => !k.includes('/v1/matter'))).toEqual(['POST /v1/cli/focus'])
  })
  it('打包版放行的每一条,operator token 的 routeAllow 都有(否则 daemon 侧 403 route_not_allowed)', () => {
    expect(diff(tauri, op)).toEqual([])
  })
  it('routeAllow 里的每一条都在 ROUTE_MIN_TIER 登记过', () => {
    expect(diff(op, new Set(Object.keys(ROUTE_MIN_TIER)))).toEqual([])
  })
  it('每条桌面路由的档位都认识;键都是 "METHOD /v1/…"', () => {
    for (const { key, d } of desktopRows) {
      expect(d.tier in TIER_RANK, `${key}: ${d.tier}`).toBe(true)
      expect(key, key).toMatch(/^(GET|POST) \/v1\//)
    }
  })
  it('手机 / 设置页的行:路径归对端,link 为 read 必是 GET、write 必是 POST,且都带理由', () => {
    for (const [key, r] of Object.entries(ROUTES)) {
      // P3b:`phone` 块也可以写在 `/v1` 行上(和 `desktop` 同一行:一份数据一条 /v1、令牌范围从这一行推);
      // 这种行不许是前缀键(以 `/` 结尾)—— 分发按精确键查,前缀在 `/v1` 上没有处理器。
      // P3d:手机独有的 `/v1` 行只有 `phone` 块(PanelV1Key):处理器在面板这一口(phone-routes.guard 核对),可以是前缀键(表情一族)。
      const v1Phone = !!r.phone && /^(GET|POST) \/v1\//.test(key)
      if (r.phone && !v1Phone) expect(key, key).toMatch(/^(GET|POST) \/m(\/|$)/)
      if (v1Phone && r.desktop) expect(key.endsWith('/'), `${key}: 交给分发的 /v1 phone 行不许是前缀键`).toBe(false)
      if (r.set) expect(key, key).toMatch(/^(GET|POST) \/set(\/|$)/)
      const panel = r.phone ?? r.set
      if (!panel) continue
      expect([r.desktop, r.phone, r.set].filter(Boolean).length, key).toBe(v1Phone && r.desktop ? 2 : 1)
      if (panel.link === 'read') expect(key.startsWith('GET '), key).toBe(true)
      if (panel.link === 'write') expect(key.startsWith('POST '), key).toBe(true)
      if (panel.link !== 'none') expect((panel.reason ?? '').length, key).toBeGreaterThan(4)
      else expect(panel.reason, key).toBeUndefined()
    }
  })
})

/** 改造前(origin/dev a2227987)三处手写的名单,原样照抄:lib.rs 的 OWNER_WORKSPACE_ROUTES、api.js 的 OWNER_WORKSPACE_PATHS
 *  (这两份是同一组路径,方法不限 GET / POST)、test-shim.ts 的 TODOS_PROXY_ROUTES(只收 POST)+ 本进程答的 GET /v1/companion/thoughts。 */
const FORMER_OWNER_WORKSPACE = {
  paths: ['/v1/knowledge/facts/find_facts', '/v1/llm/keys', '/v1/companion/thoughts', '/v1/knowledge/facts/set_fact_status', '/v1/knowledge/graph/top_contacts', '/v1/reminders/schedule'],
  shimPost: ['/v1/knowledge/facts/find_facts', '/v1/llm/keys', '/v1/knowledge/facts/set_fact_status', '/v1/knowledge/graph/top_contacts', '/v1/reminders/schedule'],
  shimGet: ['/v1/companion/thoughts'],
}
const NOTEBOOK_OWNER_ROUTES = ['GET /v1/notebook', 'GET /v1/notebook/unseen', 'GET /v1/notebook/deletions', 'POST /v1/notebook/seen', 'POST /v1/notebook/write', 'POST /v1/notebook/strike', 'POST /v1/notebook/paper', 'POST /v1/notebook/delete']
const PLUGIN_OWNER_ROUTES = ['GET /v1/plugins/market', 'POST /v1/plugins/market/add', 'POST /v1/plugins/market/switch']
const pathOf = (key: string) => key.slice(key.indexOf(' ') + 1)

describe('主人工作区名单(desktop.ownerWorkspace)只在路由表里声明一次', () => {
  const owner = desktopRows.filter(r => r.d.ownerWorkspace)
  const API_JS = read('apps', 'desktop', 'src', 'api.js')
  const SHIM = read('apps', 'desktop', 'test-shim.ts')

  it('本子桌面端读写只走主人工作区通道', () => {
    for (const key of NOTEBOOK_OWNER_ROUTES) {
      expect(generated.ownerWorkspace, key).toContain(key)
      expect(generated.tauri, key).not.toContain(key)
      expect(generated.devProxy, key).not.toContain(key)
    }
  })
  it('生成物里的 ownerWorkspace = 表里打了 ownerWorkspace 的行', () => {
    expect(generated.ownerWorkspace).toEqual(owner.map(r => r.key).sort())
  })
  it('主人工作区名单包含改造前已登记的路由与本子路由', () => {
    const paths = generated.ownerWorkspace.map(pathOf)
    expect(new Set(paths).size).toBe(paths.length)
    expect([...paths].sort()).toEqual([...FORMER_OWNER_WORKSPACE.paths, ...[...NOTEBOOK_OWNER_ROUTES, ...PLUGIN_OWNER_ROUTES].map(pathOf)].sort())
    expect(generated.ownerWorkspace.filter(k => k.startsWith('POST ')).map(pathOf).sort()).toEqual([...FORMER_OWNER_WORKSPACE.shimPost, ...[...NOTEBOOK_OWNER_ROUTES, ...PLUGIN_OWNER_ROUTES].filter(k => k.startsWith('POST ')).map(pathOf)].sort())
    expect(generated.ownerWorkspace.filter(k => k.startsWith('GET ')).map(pathOf).sort()).toEqual([...FORMER_OWNER_WORKSPACE.shimGet, ...[...NOTEBOOK_OWNER_ROUTES, ...PLUGIN_OWNER_ROUTES].filter(k => k.startsWith('GET ')).map(pathOf)].sort())
  })
  it('表内约束:有 operator(宿主拿的是 operator 凭据)、不同时 tauri(一条路由只走一个宿主命令)、方法只有 GET / POST', () => {
    expect(owner.length).toBeGreaterThanOrEqual(1)
    for (const { key, d } of owner) {
      expect(d.tokens ?? [], key).toContain('operator')
      expect(d.tauri, key).toBeUndefined()
      expect(key, key).toMatch(/^(GET|POST) \//)
    }
  })
  it('lib.rs 从生成物读 ownerWorkspace,daemon_request 与它的两半里没有手写的 "/v1/…"', () => {
    expect(fnBody(LIB_RS, 'fn owner_workspace_routes')).toContain('"ownerWorkspace"')
    for (const name of ['async fn daemon_request', 'fn daemon_request_channel', 'async fn workbench_call']) expect(fnBody(LIB_RS, name).match(/"\/v1\//g) ?? [], name).toEqual([])
    const body = fnBody(LIB_RS, 'async fn owner_workspace_call')
    expect(body).toContain('owner_workspace_request_check(')
    expect(body.match(/"\/v1\//g) ?? []).toEqual([])
    expect(LIB_RS).not.toMatch(/const OWNER_WORKSPACE_ROUTES/)
  })
  it('api.js 的 OWNER_WORKSPACE_PATHS 从生成物来(daemon-calls.js),和 lib.rs 那份同源、没有照抄', async () => {
    expect(API_JS).toContain("from './generated/daemon-calls.js'")
    expect(API_JS).not.toMatch(/['"]\/v1\//)
    const { OWNER_WORKSPACE_PATHS } = await import('../apps/desktop/src/generated/daemon-calls.js')
    expect([...OWNER_WORKSPACE_PATHS].sort()).toEqual(generated.ownerWorkspace.map(pathOf).sort())
  })
  it('test-shim.ts 用生成名单代理主人工作区，原有本地 GET 处理器保留', () => {
    expect(SHIM).toContain("import WORKBENCH_ROUTES from './src-tauri/generated/workbench-routes.json'")
    expect(SHIM).toContain('new Set(WORKBENCH_ROUTES.ownerWorkspace)')
    expect(SHIM).toContain('OWNER_WORKSPACE_ROUTES.has(`${req.method} ${url.pathname}`)')
    for (const path of FORMER_OWNER_WORKSPACE.shimGet) {
      expect(SHIM, path).toContain(`url.pathname === '${path}' && req.method === 'GET'`)
    }
    // POST 的路径不再以字面量出现在 shim 里(只剩 playwright 那边的拦截,不在这个文件)
    for (const key of generated.ownerWorkspace.filter(k => k.startsWith('POST '))) expect(SHIM, key).not.toContain(`'${pathOf(key)}'`)
  })
})
