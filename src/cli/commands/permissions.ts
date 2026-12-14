// `wechat-cc permissions request|status` —— 设置时一次要完系统权限(屏幕录制、文件夹),设计稿
// docs/superpowers/specs/2026-12-07-hub-watchdog-and-screen-design.md §3。权限由在跑的 daemon(Tendhearth CC 本体)去要,
// 这里经 operator 凭据叫它(src/cli/setup-permissions.ts)。
//
// 两个隐藏子命令是 daemon 派生的子进程跑的(src/daemon/setup-permissions/screen-child.ts),往标准输出打一行 JSON:
//   _probe-screen    只查不问(从不弹框)—— 新进程才看得到刚给的授权;
//   _request-screen  **会弹框**。全仓只有这里调 requestScreenCapture(守卫 src/lib/screen-access.guard.test.ts):
//                    子进程继承 daemon 的责任进程,框上写的是 Tendhearth CC;daemon 主线程从不碰它。
import { defineCommand } from 'citty'
import { STATE_DIR } from '../../lib/config'
import { SETUP_PERMISSION_ITEMS, type SetupPermissionItemT } from '@wechat-cc/protocol/desktop-api'

async function operatorCall(method: 'GET' | 'POST', path: string, body: unknown, timeoutMs: number): Promise<{ status: number; json: unknown } | null> {
  const { readApiInfo } = await import('../../lib/api-info')
  const api = readApiInfo(STATE_DIR)
  if (!api) return null
  try {
    const res = await fetch(`${api.baseUrl}${path}`, {
      method,
      headers: { authorization: `Bearer ${api.operatorToken}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(timeoutMs),
    })
    return { status: res.status, json: await res.json().catch(() => null) }
  } catch (err) {
    const { isConnectFailure } = await import('../../lib/net-errors')
    if (err instanceof Error && isConnectFailure(err.message)) return null
    throw err
  }
}

export const permissionsCliDeps = {
  call: operatorCall,
  out: (line: string) => console.log(line),
  err: (line: string) => console.error(line),
}

function parseItems(raw: unknown): SetupPermissionItemT[] | undefined | 'invalid' {
  if (typeof raw !== 'string' || raw.trim() === '') return undefined
  const items = raw.split(',').map(s => s.trim()).filter(Boolean)
  return items.every(i => (SETUP_PERMISSION_ITEMS as readonly string[]).includes(i)) ? items as SetupPermissionItemT[] : 'invalid'
}

const requestCmd = defineCommand({
  meta: { name: 'request', description: '叫 Tendhearth CC 弹出系统授权框(屏幕录制、文稿 / 桌面 / 下载文件夹),等你在这台电脑屏幕前点「允许」' },
  args: {
    items: { type: 'string', description: `只要这几项,逗号分隔:${SETUP_PERMISSION_ITEMS.join(',')}(缺省全部)` },
    json: { type: 'boolean', description: 'JSON 输出' },
  },
  async run({ args }) {
    const items = parseItems(args.items)
    if (items === 'invalid') { console.error(`--items 只认:${SETUP_PERMISSION_ITEMS.join(', ')}`); process.exit(2) }
    const { runPermissionsRequest } = await import('../setup-permissions')
    process.exitCode = await runPermissionsRequest(permissionsCliDeps, { ...(items ? { items } : {}), json: Boolean(args.json) })
  },
})

const statusCmd = defineCommand({
  meta: { name: 'status', description: '看 Tendhearth CC 现在有哪些系统权限(只查,从不弹框)' },
  args: { json: { type: 'boolean', description: 'JSON 输出' } },
  async run({ args }) {
    const { runPermissionsStatus } = await import('../setup-permissions')
    process.exitCode = await runPermissionsStatus(permissionsCliDeps, { json: Boolean(args.json) })
  },
})

const probeScreenCmd = defineCommand({
  meta: { name: '_probe-screen', description: '(内部)只查屏幕录制权限,打一行 JSON', hidden: true },
  async run() {
    const { checkScreenCaptureSilent } = await import('../../lib/screen-access')
    console.log(JSON.stringify({ screen: await checkScreenCaptureSilent() }))
  },
})

const requestScreenCmd = defineCommand({
  meta: { name: '_request-screen', description: '(内部)请求屏幕录制权限(会弹框),打一行 JSON', hidden: true },
  async run() {
    const { requestScreenCapture } = await import('../../lib/screen-access')
    console.log(JSON.stringify({ screen: await requestScreenCapture() }))
  },
})

export const permissionsCmd = defineCommand({
  meta: { name: 'permissions', description: '系统权限(屏幕录制、文件夹):设置时一次要完,用的时候只查不问' },
  subCommands: { request: requestCmd, status: statusCmd, '_probe-screen': probeScreenCmd, '_request-screen': requestScreenCmd },
})
