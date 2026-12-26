/**
 * 主人的另一台电脑(手)把额度读数报给家里,走已有的桌面入口通道。只在 AI Meter 写了新文件、或(重新)连上家里时看一眼,
 * 变了才报,两次至少隔 `gapMs`,没有轮询。先问能力:家里那版会收、而且认这台是「我的电脑」,才送 ——
 * 帮手电脑和老版本的家里,读数不出这台电脑。
 */
import { watch, type FSWatcher } from 'node:fs'
import { dirname } from 'node:path'
import type { QuotaReadingT } from '@wechat-cc/protocol'
import type { YiHand } from '../../app/yi-hand'

export function startQuotaReport(deps: { hand: Pick<YiHand, 'http' | 'deskReady' | 'onDeskStateChange'>; aimeterPath: string; readings: () => QuotaReadingT[]; gapMs?: number }): () => void {
  const { hand, gapMs = 5 * 60_000 } = deps
  let stopped = false, sent = '', triedAt = 0
  let timer: ReturnType<typeof setTimeout> | undefined, watcher: FSWatcher | undefined

  const run = async () => {
    timer = undefined
    const accounts = deps.readings(), body = JSON.stringify({ accounts })
    if (stopped || !hand.deskReady() || !accounts.length || body === sent) return
    triedAt = Date.now()
    sent = body   // 没送成也不追着送:等下一次变化或重连
    const can = await hand.http({ method: 'GET', path: '/v1/protocol/capabilities' }, { timeoutMs: 8_000 })
    if (stopped || !can.ok || (JSON.parse(can.body ?? '{}') as { quota?: unknown }).quota !== 'v1') return
    await hand.http({ method: 'POST', path: '/v1/quota/readings', headers: { 'content-type': 'application/json' }, body }, { timeoutMs: 8_000 })
  }
  const schedule = () => {
    if (stopped) return
    timer ??= setTimeout(() => { void run().catch(() => { /* 下次变化再报 */ }) }, Math.max(0, triedAt + gapMs - Date.now()))
  }
  const connected = () => {
    sent = ''
    // 它写临时文件再改名 ⇒ 盯目录。目录还没有(没装)⇒ 下次连上再试。
    try { watcher ??= watch(dirname(deps.aimeterPath), { persistent: false }, schedule).on('error', () => { watcher = undefined }) } catch { /* 没装 AI Meter */ }
    schedule()
  }
  const off = hand.onDeskStateChange(s => { if (s === 'ready') connected() })
  if (hand.deskReady()) connected()
  return () => { stopped = true; clearTimeout(timer); off(); watcher?.close() }
}
