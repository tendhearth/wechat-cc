/// <reference lib="dom" />
// 主线测试里「被分享的人」那一边:一个干净的浏览器(没装东西、没登录),打开主人给的分享链接。
//
// 链接指向中继上的壳页。这里替身的只有中继那一段:真壳页(relay/pset.html)、真 daemon 给的分享页,
// 页面里的 WebSocket 接到沙盒的假手机中继上。壳页的响应头照 apps/relay/src/index.ts 给。
import { readFileSync } from 'node:fs'
import type { ProtocolSocket } from '@wechat-cc/protocol'
import type { Browser, Page } from '../../../apps/desktop/journey-browser'

const SHELL = readFileSync(new URL('../../../relay/pset.html', import.meta.url), 'utf8')

export interface JourneyGuest {
  page: Page
  /** 页面自己抛出来的错。做出来的网页在隔离窗口里抛的也会算进来。 */
  errors: string[]
  /** 页面(连同里面打开的网页)往外要过的网址,壳页自己不算。都被拦下,这里只记。 */
  outside: string[]
  close(): Promise<void>
}

export async function openGuest(browser: Browser, openPhone: () => ProtocolSocket, url: string): Promise<JourneyGuest> {
  const context = await browser.newContext({ viewport: { width: 390, height: 780 } })
  const page = await context.newPage()
  page.setDefaultTimeout(15_000)
  const errors: string[] = [], outside: string[] = []
  page.on('pageerror', e => { errors.push(e.stack ?? e.message) })
  await page.route('**/*', route => new URL(route.request().url()).pathname === '/pset/'
    ? route.fulfill({ contentType: 'text/html; charset=utf-8', headers: { 'content-security-policy': "frame-ancestors 'none'", 'x-frame-options': 'DENY' }, body: SHELL })
    : (outside.push(route.request().url()), route.abort()))
  await page.routeWebSocket(() => true, ws => {
    const leg = openPhone()
    leg.onMessage(raw => ws.send(raw))
    leg.onClose(() => { void ws.close() })
    ws.onMessage(raw => leg.send(String(raw)))
    ws.onClose(() => leg.close())
  })
  await page.goto(url)
  return { page, errors, outside, close: () => context.close() }
}
