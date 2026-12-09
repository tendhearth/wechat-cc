/**
 * 设置时的系统权限(设计稿 docs/superpowers/specs/2026-12-07-hub-watchdog-and-screen-design.md §3):
 *
 *   GET  /v1/permissions          存下的结果 + 屏幕的静默检查(子进程只查,缓存 ~5 分钟)。从不弹框。
 *   POST /v1/permissions/request  叫 daemon 弹授权框(屏幕录制 / 文件夹),每项最多等 ~2 分钟,记下结果。
 *
 * 只认本机 operator 凭据(CLI、`service install`、桌面引导页经宿主)。路由表已经卡了 admin 档 + operator 放行,
 * 这里再认一次 origin:主人自己对话里的 admin 会话令牌也不该能让这台电脑弹框。
 * 和 routes-permissions.ts(工具调用的「待批」)不是一回事。
 */
import type { SetupPermissionsRequestRequestT } from '@wechat-cc/protocol/desktop-api'
import type { SetupPermissions } from '../setup-permissions/service'
import type { RouteTable } from './types'

const forbidden = { status: 403, body: { error: 'forbidden' } }

export function setupPermissionsRoutes(permissions: () => SetupPermissions): RouteTable {
  return {
    'GET /v1/permissions': async (_q, _body, caller) => {
      if (caller?.origin !== 'operator') return forbidden
      return { status: 200, body: await permissions().status() }
    },
    'POST /v1/permissions/request': async (_q, body, caller) => {
      if (caller?.origin !== 'operator') return forbidden
      // 正文已经由 REQUEST_SCHEMAS 校验过(只认那四项)。
      const items = (body as SetupPermissionsRequestRequestT | undefined)?.items
      return { status: 200, body: await permissions().request(items) }
    },
  }
}
