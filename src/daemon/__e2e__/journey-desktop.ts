/// <reference lib="dom" />
// 主线测试用的桌面页面:真页面(apps/desktop/src)+ 真接口,接到沙盒里那台真 daemon 上。
//
// 页面由 test-shim 的 live 模式提供,`/v1/*` 经它的代理带 operator 令牌打到沙盒 daemon —— 和原生外壳走的是同一份放行名单。
// 只有原生外壳自己的命令(体检、发消息、二维码……)由这里接管:一条都不许落到 shim 手里,它会起真的 CLI。
import { spawn, type ChildProcess } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium, type Browser, type Page, type Route } from '../../../apps/desktop/journey-browser'
import { readJsonFile } from '../../lib/read-json-file'
import { serve } from '../../lib/runtime/http'

const DESKTOP = fileURLToPath(new URL('../../../apps/desktop/', import.meta.url))

export interface JourneyDesktop {
  page: Page
  /** 页面自己抛出来的错(没人接的异常)。主线走完要是空的。 */
  errors: string[]
  /** 重新打开桌面 app。 */
  reload(): Promise<void>
  /** 出错时看一眼页面上到底是什么。 */
  text(): Promise<string>
  close(): Promise<void>
}

const freePort = (): number => {
  const s = serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('') })
  const port = s.port!
  s.stop(true)
  return port
}

/** 装好、绑好微信、后台在跑的一台电脑(形状同 `wechat-cc doctor --json`)。 */
const doctor = (stateDir: string) => ({
  ready: true, stateDir, runtime: 'compiled-bundle', wslDetected: false,
  checks: {
    bun: { ok: true, path: '/fixture/bun' }, git: { ok: true, path: '/fixture/git' },
    claude: { ok: true, path: '/fixture/claude' }, codex: { ok: true, path: '/fixture/codex' },
    cursor: { ok: false, apiKeySet: false, sdkInstalled: true },
    accounts: { ok: true, count: 1, items: [{ id: 'fixture-im-bot', botId: 'fixture', userId: 'fixture', baseUrl: 'https://example.test' }] },
    access: { ok: true, dmPolicy: 'allowlist', allowFromCount: 1 },
    provider: { ok: true, provider: 'claude', binaryPath: '/fixture/claude' },
    daemon: { alive: true, pid: 1 },
    service: { installed: true, kind: 'launchagent' },
  },
  userNames: {}, expiredBots: [], nextActions: [],
})

export async function openDesktop(stateDir: string): Promise<JourneyDesktop> {
  const port = freePort()
  const url = `http://127.0.0.1:${port}`
  const env: Record<string, string | undefined> = {
    ...process.env, WECHAT_STATE_DIR: stateDir, WECHAT_CC_WORKBENCH_STATE_DIR: stateDir,
    WECHAT_CC_DEV_WORKBENCH_WRITES: '1', WECHAT_CC_SHIM_PORT: String(port),
  }
  delete env.WECHAT_CC_DRY_RUN
  delete env.WECHAT_CC_DEV_ALLOW_MUTATIONS
  const shim: ChildProcess = spawn('bun', ['test-shim.ts'], { cwd: DESKTOP, env: env as NodeJS.ProcessEnv, stdio: 'ignore', windowsHide: true })
  let browser: Browser | undefined
  const close = async () => { await browser?.close(); shim.kill('SIGTERM') }
  try {
    const deadline = Date.now() + 15_000
    while (!(await fetch(url).then(r => r.ok, () => false))) {
      if (Date.now() > deadline || shim.exitCode !== null) throw new Error('桌面页面没起来')
      await new Promise(r => setTimeout(r, 100))
    }
    browser = await chromium.launch({ headless: true })
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 } })
    page.setDefaultTimeout(15_000)
    const errors: string[] = []
    page.on('pageerror', e => { errors.push(e.stack ?? e.message) })
    // 只许访问页面自己和本机 daemon。
    await page.route(u => u.hostname !== '127.0.0.1', route => route.abort())
    await page.route('**/__invoke', route => host(route, stateDir))
    const open = async () => {
      await page.goto(url)
      await page.waitForFunction(() => document.documentElement.dataset.mode === 'dashboard')
    }
    await open()
    return { page, errors, reload: open, text: () => page.locator('body').innerText(), close }
  } catch (err) { await close(); throw err }
}

/** 原生外壳那几条命令(apps/desktop/src-tauri/src/lib.rs)。没列的一律报错,和外壳里没有这条命令一样。 */
async function host(route: Route, stateDir: string): Promise<void> {
  const { command, args } = route.request().postDataJSON() as { command: string; args?: { args?: string[]; text?: string; images?: unknown[] } }
  const reply = (result: unknown) => route.fulfill({ json: { result } })
  const fail = (error: string) => route.fulfill({ json: { error } })
  const cli = args?.args ?? []
  if (command === 'wechat_cli_json' && cli[0] === 'doctor') return reply(doctor(stateDir))
  if (command === 'render_qr_svg') return reply('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"></svg>')
  if (command === 'wechat_health_ping') return reply(true)
  if (command === 'agent_converse') {
    const info = readJsonFile<{ baseUrl: string; operatorTokenFilePath: string }>(join(stateDir, 'internal-api-info.json'))
    const r = await fetch(`${info.baseUrl}/v1/companion/converse`, {
      method: 'POST',
      headers: { authorization: `Bearer ${readFileSync(info.operatorTokenFilePath, 'utf8').trim()}`, 'content-type': 'application/json' },
      body: JSON.stringify({ text: args?.text, ...(args?.images?.length ? { images: args.images } : {}) }),
    })
    const body = await r.json() as { ok?: boolean; error?: string }
    return body.ok ? reply(body) : fail(body.error ?? `request failed: ${r.status}`)
  }
  return fail(`journey host has no ${command} ${cli.slice(0, 2).join(' ')}`)
}
