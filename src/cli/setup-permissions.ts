/**
 * `wechat-cc permissions request|status` 与 `service install` 收尾那一步(设计稿 2026-12-07 §3.1)。
 *
 * 权限一律由**在跑的 daemon** 去要(它就是 Tendhearth CC 本体,框上写的是 Tendhearth CC;
 * 终端 / SSH 里的这个 CLI 有权限不代表 daemon 有)。这里只是:叫 daemon 去要、告诉人去屏幕前点、等结果、说人话。
 * 传输用 operator 凭据(`POST /v1/permissions/request` 只认它),全部经注入的 `call`,测试不起 daemon。
 */
import type { SetupPermissionItemT, SetupPermissionsRequestResponseT, SetupPermissionStateT, SetupPermissionsViewT } from '@wechat-cc/protocol/desktop-api'

export const ITEM_ORDER: readonly SetupPermissionItemT[] = ['screen', 'documents', 'desktop', 'downloads']
export const ITEM_LABEL: Record<SetupPermissionItemT, string> = {
  screen: '看屏幕(出问题时给你截图)',
  documents: '读「文稿」文件夹',
  desktop: '读「桌面」文件夹',
  downloads: '读「下载」文件夹',
}
export const STATE_LABEL: Record<SetupPermissionStateT, string> = {
  granted: '已允许',
  denied: '没有允许',
  pending: '待授权',
  unsupported: '这台电脑用不上',
}

export const ASK_AT_SCREEN = '请到这台电脑屏幕前,在弹出的框里点「允许」。每一项最多等 2 分钟…'
export const PENDING_HELP = [
  '还有几项「待授权」:多半是屏幕前没人点。',
  '可以从另一台电脑用「屏幕共享」连上这台 Mac,在弹出的框里点「允许」;',
  '框已经不见了的话,打开 系统设置 › 隐私与安全性 › 屏幕录制(文件夹在「文件与文件夹」),把 Tendhearth CC 打开。',
  '做完再跑一次 wechat-cc permissions request 确认。',
].join('\n')
export const DENIED_HELP = '有几项被拒了:去 系统设置 › 隐私与安全性 里把 Tendhearth CC 打开,再跑一次 wechat-cc permissions request。'
export const NO_DAEMON = 'Tendhearth CC 的后台服务没在运行。先运行 wechat-cc service install(或打开 Tendhearth CC),再来授权。'

export type CallResult = { status: number; json: unknown } | null
export interface PermissionsCliDeps {
  /** 带 operator 凭据调 daemon;daemon 没在跑 ⇒ null。 */
  call(method: 'GET' | 'POST', path: string, body: unknown, timeoutMs: number): Promise<CallResult>
  out(line: string): void
  err(line: string): void
}

/** 请求要等:每项最多 ~2 分钟、并行,再留余量。 */
export const REQUEST_TIMEOUT_MS = 4 * 60_000

export function formatPermissionsView(v: SetupPermissionsViewT): string[] {
  return ITEM_ORDER.map(i => `  ${ITEM_LABEL[i]}:${STATE_LABEL[v.items[i].state]}`)
}

function isView(x: unknown): x is SetupPermissionsViewT {
  return !!x && typeof x === 'object' && (x as { ok?: unknown }).ok === true && typeof (x as { items?: unknown }).items === 'object'
}

/** 结果后面跟的那段话(没问题就没有)。 */
export function followUp(v: SetupPermissionsViewT): string[] {
  const states = ITEM_ORDER.map(i => v.items[i].state)
  return [...(states.includes('pending') ? [PENDING_HELP] : []), ...(states.includes('denied') ? [DENIED_HELP] : [])]
}

export const EXIT = { ok: 0, notAll: 1, noDaemon: 2, failed: 3 } as const

export async function runPermissionsRequest(deps: PermissionsCliDeps, opts: { items?: SetupPermissionItemT[]; json?: boolean } = {}): Promise<number> {
  if (!opts.json) deps.out(ASK_AT_SCREEN)
  const r = await deps.call('POST', '/v1/permissions/request', opts.items ? { items: opts.items } : {}, REQUEST_TIMEOUT_MS)
  if (!r) { deps.err(NO_DAEMON); return EXIT.noDaemon }
  if (opts.json) deps.out(JSON.stringify(r.json, null, 2))
  const body = r.json as SetupPermissionsRequestResponseT | { error?: string } | null
  if (body && (body as { ok?: unknown }).ok === false && (body as { skipped?: unknown }).skipped === 'source_mode') {
    if (!opts.json) deps.out((body as { hint: string }).hint)
    return EXIT.ok
  }
  if (r.status !== 200 || !isView(body)) {
    if (!opts.json) deps.err(`没能授权:后台服务回了 ${r.status}${(body as { error?: string } | null)?.error ? `(${(body as { error: string }).error})` : ''}`)
    return EXIT.failed
  }
  if (!opts.json) {
    deps.out('结果:')
    for (const line of formatPermissionsView(body)) deps.out(line)
    for (const line of followUp(body)) deps.out(line)
  }
  const wanted = opts.items ?? ITEM_ORDER
  return wanted.every(i => body.items[i].state === 'granted' || body.items[i].state === 'unsupported') ? EXIT.ok : EXIT.notAll
}

export async function runPermissionsStatus(deps: PermissionsCliDeps, opts: { json?: boolean } = {}): Promise<number> {
  const r = await deps.call('GET', '/v1/permissions', undefined, 30_000)
  if (!r) { deps.err(NO_DAEMON); return EXIT.noDaemon }
  if (opts.json) { deps.out(JSON.stringify(r.json, null, 2)); return r.status === 200 ? EXIT.ok : EXIT.failed }
  if (r.status !== 200 || !isView(r.json)) { deps.err(`读不到权限状态:后台服务回了 ${r.status}`); return EXIT.failed }
  const v = r.json
  if (v.hint) deps.out(v.hint)
  for (const line of formatPermissionsView(v)) deps.out(line)
  for (const line of followUp(v)) deps.out(line)
  return EXIT.ok
}

/**
 * `service install` 之后要不要接着要权限:只在 macOS 的 Tendhearth CC(不是源码版)、有人在终端前(交互、非 --json)、
 * 不是演练、没说 --no-permissions 时。桌面引导页装服务走 --json,它自己有授权那一步。
 */
export function shouldOfferPermissionStep(o: { platform: NodeJS.Platform; appMode: boolean; json: boolean; dryRun: boolean; interactive: boolean; optOut: boolean }): 'run' | 'source' | 'skip' {
  if (o.platform !== 'darwin' || o.json || o.dryRun || o.optOut || !o.interactive) return 'skip'
  return o.appMode ? 'run' : 'source'
}

/** 等刚装好的服务起来(能答 /v1/health)。到时限还没起来 ⇒ false。 */
export async function waitForDaemon(deps: { ready(): Promise<boolean>; sleep(ms: number): Promise<void>; now(): number }, timeoutMs = 60_000, stepMs = 1_000): Promise<boolean> {
  const end = deps.now() + timeoutMs
  for (;;) {
    if (await deps.ready().catch(() => false)) return true
    if (deps.now() + stepMs > end) return false
    await deps.sleep(stepMs)
  }
}

export const SOURCE_MODE_SKIP = '这是源码版:跳过系统授权(权限会记在 bun 上,不是 Tendhearth CC)。正式使用请装 Tendhearth CC。'
export const DAEMON_NOT_UP = '后台服务还没起来,先跳过系统授权。稍后运行 wechat-cc permissions request 补上。'
