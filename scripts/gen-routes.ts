/**
 * `bun run gen:routes` —— 从路由表(`packages/protocol/src/routes.ts`)生成桌面宿主的白名单
 * `apps/desktop/src-tauri/generated/workbench-routes.json`(重构第二批 5a)。
 *
 * - `tauri`:lib.rs 的 workbench_request_allowed 放行的 `"METHOD /path"`(include_str! 编进 .app)。
 * - `devProxy`:apps/desktop/workbench-proxy.ts(浏览器预览的 dev 代理)放行的。
 * - `ownerWorkspace`:主人工作区(待办、记下的想法)走 lib.rs 的 daemon_request 宿主命令(主人工作区那一半);同一份名单
 *   test-shim.ts 直接 import,api.js(webview 里引不到这份文件)由守卫对着它核对。
 * - `version`:名单内容的版本。三份名单和上一次生成的一样 ⇒ 不动;变了 ⇒ 加一。
 *   上一份还没有 `ownerWorkspace`(2026-10-21 之前生成的)时这份名单不参与比较:它的内容就是当时 lib.rs
 *   手写的那六条,编进 .app 的放行范围没变,不该因为挪了个地方就加版本。sidecar 能单独换
 *   (`self deploy`),lib.rs 编在 .app 里,第 5c 步拿它判断「桌面白名单比 sidecar 老」。
 *
 * 另外写 `apps/desktop/src/generated/daemon-calls.js`(架构终态 F5):桌面类型化客户端的表
 * (`packages/protocol/src/desktop-calls.ts` 的 `DESKTOP_CALLS`,`命名空间.方法 → 路由键`)和主人工作区的路径名单。
 * webview 只加载 apps/desktop/src 里的文件、引不到协议包,所以写成纯数据的 ES 模块;拼请求的是 `src/daemon-client.js`。
 *
 * 生成物进仓库;`scripts/route-registry.guard.test.ts` 重新生成一遍和仓库里的比,不一致就红。
 * `--check`:只比不写,不一致退出 1。`apps/desktop/scripts/build-sidecar.ts`(tauri build 的
 * beforeBuildCommand)也会调一次,保证打出来的包和表一致。
 */
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ROUTES } from '../packages/protocol/src/routes'
import { DESKTOP_CALLS } from '../packages/protocol/src/desktop-calls'
import { HOME_GROUP_ORDER, HOME_GROUP_WORDS, QUIET_AFTER_MS, ROW_HINT_WORDS, TASK_DETAIL_WORDS, STATUS_TABLE, STATUS_WORDS } from '../packages/protocol/src/status-table'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
export const WORKBENCH_ROUTES_JSON = join(ROOT, 'apps', 'desktop', 'src-tauri', 'generated', 'workbench-routes.json')
export const DAEMON_CALLS_JS = join(ROOT, 'apps', 'desktop', 'src', 'generated', 'daemon-calls.js')
export const STATUS_TABLE_JS = join(ROOT, 'apps', 'desktop', 'src', 'generated', 'status-table.js')
export const CC_ACTIVITY_JS = join(ROOT, 'apps', 'desktop', 'src', 'generated', 'cc-activity.js')
export const renderCCActivity = () => '// Generated from packages/protocol/src/cc-activity.js; bun run gen:routes\n' + readFileSync(join(ROOT, 'packages/protocol/src/cc-activity.js'), 'utf8')

export const SUBSCRIPTION_USAGE_DISPLAY_JS = join(ROOT, 'apps', 'desktop', 'src', 'generated', 'subscription-usage-display.js')
export const renderSubscriptionUsageDisplay = () => '// Generated from packages/protocol/src/subscription-usage-display.js; bun run gen:routes\n'
  + readFileSync(join(ROOT, 'packages', 'protocol', 'src', 'subscription-usage-display.js'), 'utf8')

export const GOAL_DEADLINE_JS = join(ROOT, 'apps', 'desktop', 'src', 'generated', 'goal-deadline.js')
export const renderGoalDeadline = () => '// Generated from packages/protocol/src/goal-deadline.js; bun run gen:routes\n'
  + readFileSync(join(ROOT, 'packages', 'protocol', 'src', 'goal-deadline.js'), 'utf8').replace(/\r\n/g, '\n')

export const PERMISSION_DISPLAY_JS = join(ROOT, 'apps', 'desktop', 'src', 'generated', 'permission-display.js')
export function renderPermissionDisplay(): string {
  const protocolRequire = createRequire(join(ROOT, 'packages', 'protocol', 'package.json'))
  const license = readFileSync(join(dirname(protocolRequire.resolve('zod/package.json')), 'LICENSE'), 'utf8').replace(/\r\n/g, '\n')
  const bundle = execFileSync('bun', ['build', 'scripts/desktop-permission-display.entry.ts', '--target=browser', '--minify'], {
    cwd: ROOT, encoding: 'utf8',
  })
  return '// Generated from packages/protocol; bun run gen:routes\n/*! Zod (MIT)\n' + license.trimEnd() + '\n*/\n' + bundle.replace(/\r\n/g, '\n').replace(/^[ \t]+$/gm, '')
}

export interface WorkbenchRoutesFile {
  _comment: string
  version: number
  tauri: string[]
  devProxy: string[]
  ownerWorkspace: string[]
}

const COMMENT = '生成物,别手改:改 packages/protocol/src/routes.ts 后跑 bun run gen:routes'

const sameList = (a: unknown, b: string[]) => Array.isArray(a) && a.length === b.length && a.every((x, i) => x === b[i])

/** 按表算出生成物的文本;`previous` 是仓库里现有的那份(没有就当第一次生成)。纯函数,守卫测试也用它。 */
export function renderWorkbenchRoutes(previous?: string): string {
  const rows = Object.entries(ROUTES).flatMap(([key, r]) => (r.desktop ? [{ key, d: r.desktop }] : []))
  const tauri = rows.filter(r => r.d.tauri).map(r => r.key).sort()
  const devProxy = rows.filter(r => r.d.devProxy).map(r => r.key).sort()
  const ownerWorkspace = rows.filter(r => r.d.ownerWorkspace).map(r => r.key).sort()
  let prev: Partial<WorkbenchRoutesFile> = {}
  try { if (previous) prev = JSON.parse(previous) } catch { prev = {} }
  const prevVersion = typeof prev.version === 'number' ? prev.version : 0
  const unchanged = prevVersion > 0 && sameList(prev.tauri, tauri) && sameList(prev.devProxy, devProxy)
    && (prev.ownerWorkspace === undefined || sameList(prev.ownerWorkspace, ownerWorkspace))
  const out: WorkbenchRoutesFile = { _comment: COMMENT, version: unchanged ? prevVersion : prevVersion + 1, tauri, devProxy, ownerWorkspace }
  return JSON.stringify(out, null, 2) + '\n'
}

/** 桌面类型化客户端的表(纯数据 ES 模块)。纯函数,守卫测试也用它。 */
export function renderDaemonCalls(): string {
  const table: Record<string, Record<string, string>> = {}
  for (const [ns, methods] of Object.entries(DESKTOP_CALLS)) {
    table[ns] = {}
    for (const [m, spec] of Object.entries(methods as Record<string, { key: string }>)) table[ns]![m] = spec.key
  }
  // 桌面回复名称的可选查询。协议包保持不动；这里只生成已有路由的调用键，
  // 不扩大宿主/令牌白名单。旧宿主或未装配此接口的 daemon 仍按 provider id 降级。
  const ownerChatModel: keyof typeof ROUTES = 'GET /v1/matter/owner-chat/model'
  table.matter!.ownerChatModel = ownerChatModel
  const keys = [...new Set(Object.values(table).flatMap(o => Object.values(o)))].sort()
  const ownerPaths = Object.entries(ROUTES).filter(([, r]) => r.desktop?.ownerWorkspace).map(([k]) => k.slice(k.indexOf(' ') + 1)).sort()
  return [
    '// @ts-check',
    `// ${COMMENT}(表在 packages/protocol/src/desktop-calls.ts)`,
    '// 桌面类型化客户端的表(架构终态 F5):命名空间.方法 → 路由键。拼请求、送出去见 ../daemon-client.js。',
    '',
    `/** @typedef {${keys.map(k => JSON.stringify(k)).join(' | ')}} V1Key */`,
    '',
    `export const V1 = /** @type {const} */ (${JSON.stringify(table, null, 2)})`,
    '',
    '/** 主人工作区(路由表里 `desktop.ownerWorkspace` 的行)的路径:打包版交给宿主代理,webview 不拿那份凭据。 */',
    `export const OWNER_WORKSPACE_PATHS = /** @type {const} */ (${JSON.stringify(ownerPaths, null, 2)})`,
    '',
  ].join('\n')
}

/** 状态表(设计稿 2026-10-31 §4 U):桌面引不到协议包,把表和中文词写成纯数据的 ES 模块。纯函数,守卫测试也用它。 */
export function renderStatusTable(): string {
  return [
    '// @ts-check',
    '// 生成物,别手改:改 packages/protocol/src/status-table.ts 后跑 bun run gen:routes',
    '// 一件事的状态 ⇒ 怎么说、画什么、上不上强调色、归哪一组。三端(App / 桌面 / 手机网页)只认这一张。',
    '',
    `export const STATUS_TABLE = /** @type {const} */ (${JSON.stringify(STATUS_TABLE, null, 2)})`,
    '',
    `export const HOME_GROUP_ORDER = /** @type {const} */ (${JSON.stringify(HOME_GROUP_ORDER)})`,
    '',
    `export const TASK_DETAIL_WORDS = /** @type {const} */ (${JSON.stringify(TASK_DETAIL_WORDS['zh-Hans'], null, 2)})`,
    `export const STATUS_WORDS = /** @type {const} */ (${JSON.stringify(STATUS_WORDS['zh-Hans'], null, 2)})`,
    '',
    `export const HOME_GROUP_WORDS = /** @type {const} */ (${JSON.stringify(HOME_GROUP_WORDS['zh-Hans'], null, 2)})`,
    '',
    `export const QUIET_AFTER_MS = ${QUIET_AFTER_MS}`,
    '',
    `export const ROW_HINT_WORDS = /** @type {const} */ (${JSON.stringify(ROW_HINT_WORDS['zh-Hans'], null, 2)})`,
    '',
    '/** @typedef {keyof typeof STATUS_TABLE} StatusKey */',
    '/** @typedef {typeof HOME_GROUP_ORDER[number]} HomeGroupKey */',
    '',
  ].join('\n')
}

/** 写盘(内容没变就不碰文件);返回是否改了。桌面生成物一起写。 */
export function writeWorkbenchRoutes(path = WORKBENCH_ROUTES_JSON): boolean {
  const previous = existsSync(path) ? readFileSync(path, 'utf8') : undefined
  const next = renderWorkbenchRoutes(previous)
  let changed = false
  if (next !== previous) {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, next)
    changed = true
  }
  if (path === WORKBENCH_ROUTES_JSON) {
    const prevCalls = existsSync(DAEMON_CALLS_JS) ? readFileSync(DAEMON_CALLS_JS, 'utf8') : undefined
    const calls = renderDaemonCalls()
    if (calls !== prevCalls) {
      mkdirSync(dirname(DAEMON_CALLS_JS), { recursive: true })
      writeFileSync(DAEMON_CALLS_JS, calls)
      changed = true
    }
    const prevStatus = existsSync(STATUS_TABLE_JS) ? readFileSync(STATUS_TABLE_JS, 'utf8') : undefined
    const status = renderStatusTable()
    if (status !== prevStatus) { writeFileSync(STATUS_TABLE_JS, status); changed = true }
    const activity = renderCCActivity()
    if (!existsSync(CC_ACTIVITY_JS) || readFileSync(CC_ACTIVITY_JS, 'utf8') !== activity) { writeFileSync(CC_ACTIVITY_JS, activity); changed = true }
    const usageDisplay = renderSubscriptionUsageDisplay()
    if (!existsSync(SUBSCRIPTION_USAGE_DISPLAY_JS) || readFileSync(SUBSCRIPTION_USAGE_DISPLAY_JS, 'utf8') !== usageDisplay) {
      writeFileSync(SUBSCRIPTION_USAGE_DISPLAY_JS, usageDisplay)
      changed = true
    }
    const goalDeadline = renderGoalDeadline()
    if (!existsSync(GOAL_DEADLINE_JS) || readFileSync(GOAL_DEADLINE_JS, 'utf8').replace(/\r\n/g, '\n') !== goalDeadline) {
      writeFileSync(GOAL_DEADLINE_JS, goalDeadline)
      changed = true
    }
    const permissionDisplay = renderPermissionDisplay()
    if (!existsSync(PERMISSION_DISPLAY_JS) || readFileSync(PERMISSION_DISPLAY_JS, 'utf8') !== permissionDisplay) {
      writeFileSync(PERMISSION_DISPLAY_JS, permissionDisplay)
      changed = true
    }
  }
  return changed
}

if (import.meta.main) {
  if (process.argv.includes('--check')) {
    const previous = existsSync(WORKBENCH_ROUTES_JSON) ? readFileSync(WORKBENCH_ROUTES_JSON, 'utf8') : undefined
    const calls = existsSync(DAEMON_CALLS_JS) ? readFileSync(DAEMON_CALLS_JS, 'utf8') : undefined
    const status = existsSync(STATUS_TABLE_JS) ? readFileSync(STATUS_TABLE_JS, 'utf8') : undefined
    if (renderWorkbenchRoutes(previous) !== previous || renderDaemonCalls() !== calls || renderStatusTable() !== status || !existsSync(CC_ACTIVITY_JS) || readFileSync(CC_ACTIVITY_JS, 'utf8') !== renderCCActivity()) {
      console.error(`${WORKBENCH_ROUTES_JSON} / ${DAEMON_CALLS_JS} 和路由表不一致:跑 bun run gen:routes`)
      process.exit(1)
    }
    if (!existsSync(PERMISSION_DISPLAY_JS) || readFileSync(PERMISSION_DISPLAY_JS, 'utf8').replace(/\r\n/g, '\n') !== renderPermissionDisplay()) {
      console.error('桌面审批展示生成物已过期:跑 bun run gen:routes')
      process.exit(1)
    }
    if (!existsSync(SUBSCRIPTION_USAGE_DISPLAY_JS) || readFileSync(SUBSCRIPTION_USAGE_DISPLAY_JS, 'utf8') !== renderSubscriptionUsageDisplay()) {
      console.error('桌面额度展示生成物已过期:跑 bun run gen:routes')
      process.exit(1)
    }
    if (!existsSync(GOAL_DEADLINE_JS) || readFileSync(GOAL_DEADLINE_JS, 'utf8').replace(/\r\n/g, '\n') !== renderGoalDeadline()) {
      console.error('桌面目标截止生成物已过期:跑 bun run gen:routes')
      process.exit(1)
    }
    console.log('桌面生成物已是最新')
  } else {
    console.log(writeWorkbenchRoutes() ? '已按路由表更新生成物' : 'workbench-routes.json、daemon-calls.js 已是最新')
  }
}
