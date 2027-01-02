// 网页点选在真窗口里的验收:embedded-desk 那条道的一段,只在没人用的那台测试机上、由 macmini-embedded-ui.mjs 调起。
//
// 驱动的点击是 isTrusted=false 的 DOM 事件,网页里那段脚本不认,所以「鼠标点一下选中」这里验不到(apps/desktop/playwright/web-pick.spec.ts
// 用真的鼠标点验过)。这里验的是只有真窗口才有的:窗口开得出来、网页碰不到 app 的命令也走不出本机、截图拍得成。
// 「点到了」由这张测试网页冒充 —— 网页本来就冒充得了,CC 这边只把它说的当字看。
import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'

const TRIED = ['web_pick_poll', 'web_pick_open', 'show_main_window', 'daemon_request', 'wechat_cli_json']
const PAGE = `<!doctype html><meta charset="utf-8"><title>点选验收</title>
<body style="margin:0;background:#fff;font:40px sans-serif"><div style="height:200px;background:#c0392b"></div><div style="height:200px;background:#2471a3"></div>点选验收
<script>
  const tell = (path, body) => fetch(path, { method: 'POST', body: JSON.stringify(body) })
  if (location.search === '?say') {
    JSON.stringify = () => '{"off":false,"pick":{"selector":"main >\\\\n button","text":"购\\\\u202e买\\\\u0000","title":"点选验收"}}'
  } else (async () => {
    const invoke = window.__TAURI_INTERNALS__?.invoke, got = {}
    for (const cmd of ${JSON.stringify(TRIED)}) {
      try { await invoke(cmd, { armed: true, url: location.href, method: 'GET', path: '/v1/health', args: ['status'] }); got[cmd] = 'ALLOWED' }
      catch (error) { got[cmd] = String(error).slice(0, 200) }
    }
    await tell('/tried', got)
    location.href = 'https://example.com/'
    setTimeout(() => { location.href = 'tauri://localhost/index.html' }, 300)
    setTimeout(() => tell('/stayed', location.href), 1200)
  })()
</script>`

/** @param {{invoke:Function,command:Function,switchWindow:Function,until:Function}} driver @param {any} report @param {string} output */
export async function webPickAcceptance({ invoke, command, switchWindow, until }, report, output) {
  const heard = {}
  const server = createServer((request, response) => {
    if (request.method === 'POST') {
      let body = ''
      request.on('data', part => { body += part }).on('end', () => { heard[request.url] = JSON.parse(body); response.end() })
      return
    }
    response.setHeader('content-type', 'text/html; charset=utf-8')
    response.end(PAGE)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}/`
  const poll = async armed => { const r = await invoke('web_pick_poll', { armed }); assert.equal(r.ok, true, r.error); return r.value }
  try {
    assert.equal((await poll(true)).open, false)
    for (const url of ['https://example.com/', 'tauri://localhost/index.html']) {
      const refused = await invoke('web_pick_open', { url })
      assert.equal(refused.ok, false); assert.match(refused.error, /web_pick_local_only/)
    }
    const opened = await invoke('web_pick_open', { url: base })
    assert.equal(opened.ok, true, opened.error)
    report.tried = await until('Picked page tried every app command', () => heard['/tried'])
    for (const name of TRIED) assert.notEqual(report.tried[name], 'ALLOWED', `a web page could call ${name}`)
    report.stayed = await until('Picked page stayed on this computer', () => heard['/stayed'])
    assert.equal(report.stayed, base)
    const idle = await until('Page script answers', async () => { const r = await poll(true); return r.open && r.url === base && r })
    assert.equal(idle.pick, undefined)

    assert.equal((await invoke('web_pick_open', { url: base + '?say' })).ok, true)
    const said = await until('A pick arrives with its screenshot', async () => { const r = await poll(true); return r.pick && r })
    assert.deepEqual(said.pick, { selector: 'main > button', text: '购 买', title: '点选验收', source: '', component: '' })
    const jpeg = Buffer.from(said.image ?? '', 'base64')
    assert(jpeg.length > 2000 && jpeg[0] === 0xff && jpeg[1] === 0xd8, `no JPEG came back (${jpeg.length} bytes)`)
    await writeFile(join(output, 'web-pick.jpg'), jpeg)
    report.imageBytes = jpeg.length

    await switchWindow('web-pick')
    await command('/window', undefined, 'DELETE')
    await switchWindow('main')
    await until('Closed page reported', async () => !(await poll(true)).open)
    report.notExercised = ['a hardware click on the page (the injected script ignores synthetic events)']
  } finally { server.close(); server.closeAllConnections?.() }
}
