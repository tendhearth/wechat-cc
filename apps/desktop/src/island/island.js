// @ts-check
/// <reference lib="dom" />
// island.js — 小岛窗口的入口:把真的订阅、宿主、跳回终端接到 island-app.js 上。
import { invokeWorkbenchApi } from '../api.js'
import { V1, v1 } from '../daemon-client.js'
import { createIslandFeed } from './island-feed.js'
import { createIslandHost } from './island-host.js'
import { mountIsland } from './island-app.js'

const root = document.getElementById('island')
if (root) {
  /** @type {Storage | null} */ let storage = null
  try { storage = window.localStorage } catch { /* 没有存储也能用,只是「先安静一小时」记不过重启 */ }
  const island = mountIsland({
    root,
    feed: createIslandFeed({ invokeApi: invokeWorkbenchApi }),
    host: createIslandHost(window, root),
    focus: sessionId => /** @type {Promise<any>} */ (v1(invokeWorkbenchApi, V1.cli.focus, { body: { session_id: sessionId } })),
    storage,
  })
  if (new URLSearchParams(location.search).has('lab')) /** @type {any} */ (window).__island = island
}
