/**
 * settings-panel-html.ts — /set 设置页与过期页的文档(纯字符串构造)。
 *
 * 手机页 /m(phoneHtml / SW_JS / M_BOOTSTRAP_HTML)和两页共用的传输层源码已搬到
 * apps/mobile/src(2026-09-24),经 ./mobile-page 读生成物;这里只转出口旧名字。
 */
import { readFileSync } from 'node:fs'
import { safeSvg } from '../../lib/svg-sanitize'
import { MOBILE_TIME_JS, MOBILE_TOKENS_CSS, TUNNEL_CLIENT_JS } from './mobile-page'

// 手机页三件现在由 apps/mobile 生成;这里保留旧名字转出口,settings-panel.ts 与测试不用改。
export { mobilePhoneHtml as phoneHtml, MOBILE_SW_JS as SW_JS, MOBILE_BOOTSTRAP_HTML as M_BOOTSTRAP_HTML } from './mobile-page'

export function safeSvgFile(path: string): string | null {
  try { return safeSvg(readFileSync(path, 'utf8')) } catch { return null }
}

export const EXPIRED_HTML = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><title>CC</title>
<style>${MOBILE_TOKENS_CSS}
body{margin:0;min-height:100svh;display:grid;place-items:center;background:var(--paper);color:var(--ink);font-family:var(--font)}
.box{box-sizing:border-box;text-align:center;width:100%;max-width:360px;padding:calc(24px + env(safe-area-inset-top)) 24px calc(24px + env(safe-area-inset-bottom))}.box img{width:72px;height:72px;opacity:.9}
.hand{color:var(--hand-ink);font-size:17px;margin:12px 0 4px}.msg{color:var(--soft);font-size:14px;line-height:1.7;margin:0}
</style><body><div class="box"><img src="/m/icon.png" alt="CC"><p class="hand">这个链接已经用过或过期了，回微信跟 CC 再要一个</p><p class="msg">在微信里跟 CC 说「/set」就行</p></div></body>`

/** The settings page — fully self-contained (WeChat's browser, no CDN). */
export function pageHtml(token: string): string {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>CC 的设置</title>
<style>
${MOBILE_TOKENS_CSS}
  * { box-sizing:border-box }
  body { margin:0 auto; max-width:680px; font-family:var(--font); background:var(--paper); color:var(--ink); padding:24px 22px calc(40px + env(safe-area-inset-bottom)); line-height:1.6 }
  h1 { font-size:26px; font-weight:500; letter-spacing:-.02em; margin:0 0 2px; display:flex; align-items:center; gap:8px }
  .sub { color:var(--soft); font-size:12.5px; margin-bottom:18px }
  section { background:none; border:0; border-radius:0; padding:24px 0; margin:0; border-top:1px solid var(--line-soft) }
  section h2 { font-size:20px; font-weight:500; margin:0 0 2px; color:var(--ink) }
  code { font:inherit }
  .hint { font-size:12px; color:var(--soft); margin:0 0 10px }
  .row { display:flex; align-items:center; justify-content:space-between; gap:16px; min-height:60px; padding:14px 0; border-top:0 }
  label.row:first-of-type { border-top:0 }
  .row b { font-size:14px; font-weight:500 }
  .row small { display:block; color:var(--soft); font-weight:400; font-size:12px; margin-top:2px }
  input[type=text], input[type=password], textarea, select { font:inherit; font-size:14px; color:var(--ink); background:var(--paper); border:1px solid var(--line); border-radius:var(--r-s); padding:9px 10px; min-height:44px; min-width:0 }
  input:focus-visible, textarea:focus-visible, select:focus-visible, button:focus-visible { outline:2px solid var(--accent); outline-offset:2px }
  input[type=text] { width:150px }
  .row > span:first-child { flex:1; min-width:0; overflow-wrap:anywhere }
  .row > input[type=text], .row > input[type=password] { max-width:48%; flex-shrink:0 }
  textarea { width:100%; height:110px; resize:none; overflow:auto; margin-top:8px }
  .select-wrap { position:relative; min-width:0; max-width:56%; flex-shrink:0 }
  .select-wrap select { display:block; appearance:none; width:100%; padding-right:26px; text-overflow:ellipsis; cursor:pointer }
  .select-wrap::after { content:""; position:absolute; top:calc(50% - 5px); right:11px; width:7px; height:7px; border:solid var(--soft); border-width:0 1px 1px 0; transform:rotate(45deg); pointer-events:none }
  .switch { appearance:none; width:44px; height:26px; border-radius:var(--r-pill); background:var(--line-soft); box-shadow:inset 0 0 0 1px var(--faint); position:relative; cursor:pointer; transition:.15s; flex-shrink:0; margin:0 }
  .switch:checked { background:var(--accent); box-shadow:none }
  .switch:disabled { opacity:.45; cursor:not-allowed }
  .switch::after { content:""; position:absolute; top:3px; left:3px; width:20px; height:20px; border-radius:50%; background:var(--card); border:1px solid var(--line); box-sizing:border-box; box-shadow:0 1px 2px rgba(72,63,53,.2); transition:.15s }
  .switch:checked::after { left:21px }
  .seg { display:flex; gap:6px }
  .seg button { font:inherit; font-size:13px; min-height:44px; padding:8px 12px; border:1px solid var(--line); background:var(--card); border-radius:var(--r-pill); color:var(--soft); cursor:pointer }
  .seg button.on { background:var(--accent); border-color:var(--accent); color:var(--card) }
  details { margin-top:2px }
  details > summary { position:relative; display:block; list-style:none; color:var(--soft); font-size:13.5px; cursor:pointer; padding:10px 28px 10px 0; min-height:44px; align-content:center }
  details > summary::-webkit-details-marker { display:none }
  details > summary::after { content:""; position:absolute; top:calc(50% - 4px); right:8px; width:7px; height:7px; border:solid var(--soft); border-width:1px 1px 0 0; transform:rotate(45deg); pointer-events:none }
  details[open] > summary::after { transform:rotate(135deg) }
  .model-broken::before { content:""; display:inline-block; width:6px; height:6px; border-radius:50%; background:var(--danger); margin-right:6px; vertical-align:middle }
  .say { font-size:12.5px; color:var(--soft); background:none; border-radius:0; padding:0; margin-top:12px; line-height:1.8 }
  #toast { position:fixed; left:50%; bottom:calc(24px + env(safe-area-inset-bottom)); max-width:calc(100% - 40px); width:max-content; text-align:center; z-index:10; transform:translateX(-50%); background:var(--ink); color:var(--paper); padding:8px 18px; border-radius:var(--r-pill); font-size:13px; opacity:0; transition:.25s; pointer-events:none }
  #toast.show { opacity:1 }
  .save { font:inherit; font-size:14px; min-height:44px; padding:10px 18px; border:0; border-radius:var(--r-s); background:var(--accent); color:var(--card); margin-top:10px; cursor:pointer }
  b, strong, h1, h2, h3, h4 { font-weight:500 }
  button { min-width:44px; min-height:44px; max-width:100%; overflow-wrap:anywhere }
  a { display:inline-flex; align-items:center; min-height:44px; color:var(--accent) }
  .sub a { margin-left:6px }
  fieldset { border:0; margin:0; padding:0; min-width:0 }
  #settings-status { font-size:14px; color:var(--soft); margin:28px 0 8px; line-height:1.8 }
  [hidden] { display:none!important }
  .switch { height:44px; background:none; box-shadow:none }
  .switch:checked { background:none }
  .switch::before { content:""; position:absolute; top:9px; left:0; width:44px; height:26px; border-radius:var(--r-pill); background:var(--line-soft); box-shadow:inset 0 0 0 1px var(--faint) }
  .switch:checked::before { background:var(--accent); box-shadow:none }
  .switch::after { top:12px; box-shadow:none }
  #atelier-status { font:inherit; font-size:13px; color:var(--soft); border:0; background:none; text-align:left; padding:8px 0; cursor:pointer }
  #atelier-status:disabled { cursor:default }
  #tp-list label { display:flex; align-items:center; gap:8px; min-height:44px; padding:6px 0; cursor:pointer }
  #tp-list input { width:20px; height:20px; margin:0; flex:none; accent-color:var(--accent) }
  .row > button { flex-shrink:0; white-space:nowrap }
  .row, .hint, .say, summary { overflow-wrap:anywhere }
  /* 多机协同与容灾(PAI) */
  .pai-banner { display:block; border:1px solid var(--accent); background:var(--card); border-radius:var(--r-m); padding:14px 16px; margin:0 0 18px }
  .pai-banner b { display:block; font-size:16px; color:var(--ink) }
  .pai-banner small { display:block; color:var(--soft); font-size:12.5px; margin-top:4px }
  .pai-banner .save { width:100% }
  .pai-btn { font:inherit; font-size:12.5px; padding:5px 12px; border:1px solid var(--line); border-radius:var(--r-pill); background:var(--card); color:var(--accent); cursor:pointer }
  .pai-btn:disabled { opacity:.5; cursor:default }
  .pai-dot { display:inline-block; width:8px; height:8px; border-radius:50%; background:var(--faint); margin-right:6px; vertical-align:middle }
  .pai-dot.on { background:var(--accent) }
  .pai-dot.warn { background:var(--dot) }
  .pai-box { border:1px solid var(--line-soft); border-radius:var(--r-s); background:var(--card); padding:12px; margin-top:10px }
  .pai-box textarea { height:72px; font-size:12.5px; word-break:break-all }
  .pai-box code { display:block; font-size:12px; color:var(--soft); overflow-wrap:anywhere; margin-top:6px }
  .pai-form { display:flex; flex-wrap:wrap; gap:6px; align-items:center; margin-top:8px }
  .pai-form input[type=text] { flex:1 1 120px; width:auto }
  .pai-step { padding:6px 0; border-top:1px solid var(--line-soft); font-size:13px; color:var(--ink); overflow-wrap:anywhere }
  .pai-step:first-of-type { border-top:0 }
  .pai-step small { display:block; color:var(--soft); font-size:12px }
  @media(max-width:420px) { body { padding-left:22px; padding-right:22px } .seg { gap:2px } .seg button { padding:8px } .row { gap:10px } }
  @media(prefers-reduced-motion:reduce) { .switch, .switch::after, #toast { transition:none } }
</style></head><body>
<h1><img src="/m/icon.png" alt="" width="28" height="28">设置</h1>
<div class="sub">设置保存在你的电脑 · 链接 10 分钟内有效 · <a href="javascript:void(0)" onclick="ccNav('/m')" style="color:var(--accent)">返回 CC →</a></div>

<p id="settings-status" role="status" aria-live="polite">正在读取设置…</p>
<button type="button" id="settings-retry" class="save" hidden>重试</button>
<fieldset id="settings-fields" disabled hidden>
<div id="pai-takeover" class="pai-banner" role="alert" hidden>
  <b>主机联系不上了，这台电脑可以接管</b>
  <small>确认主机真的不在了（关机、断网或坏了），再把微信收发接过来 —— 免得两台电脑同时回微信。</small>
  <button type="button" class="save" id="pai-takeover-btn">立即接管微信收发</button>
</div>
<section id="sec-persona">
  <h2>称呼与性格</h2>
  <p class="hint">CC 是谁、该怎么叫你</p>
  <label class="row"><span><b>CC 怎么称呼你</b><small>只填称呼本身，比如「大人」</small></span><input type="text" id="f-name"></label>
  <label class="row"><span><b>CC 叫什么名字</b></span><input type="text" id="f-botname"></label>
  <div class="row" style="display:block;border-top:1px solid var(--line-soft);padding-top:10px">
    <b>CC 的性格</b><small style="color:var(--soft)">写给 CC 的性格说明，每次聊天都会带上</small>
    <textarea id="f-persona" aria-label="CC 的性格" placeholder="比如：说话温柔，偶尔损我一句，别太啰嗦…"></textarea>
    <button class="save" id="save-persona">保存性格</button>
  </div>
  <div class="say">也可以直接跟 CC 说：「以后叫我大人」「说话毒舌一点」</div>
</section>

<section id="sec-companion">
  <h2>陪伴方式</h2>
  <p class="hint">CC 主动来找你的方式</p>
  <label class="row"><span><b>主动关心</b><small>CC 隔段时间主动来看看你</small></span>
    <span class="seg" id="f-care">
      <button data-v="off">关</button><button data-v="low">轻</button><button data-v="high">贴心</button>
    </span></label>
  <label class="row"><span><b>回复拆成小气泡</b><small>像真人一样分几条发</small></span><input type="checkbox" class="switch" id="f-split"></label>
  <label class="row"><span><b>表情包</b></span><input type="checkbox" class="switch" id="f-stickers"></label>
  <label class="row"><span><b>每日打猎</b><small>早上主动分享它发现的东西</small></span><input type="checkbox" class="switch" id="f-hunt"></label>
  <label class="row"><span><b>让 CC 自己画画</b><small>CC 有感觉时用你的电脑画画，只存在本机。首次需下载约 5GB</small></span><input type="checkbox" class="switch" id="f-atelier"></label>
  <button type="button" class="say" id="atelier-status" hidden></button>
  <div class="say">也可以直接说：「别拆分回复了」「关心档位调低点」</div>
</section>

<section id="sec-remote" hidden>
  <h2>随身 CC</h2>
  <p class="hint">出门也能查看 CC 和事情的状态。可把网页加到手机主屏。</p>
  <label class="row"><span><b>出门也能用</b><small>经加密中继回家，数据只在你自己电脑上，中间人看不到</small></span><input type="checkbox" class="switch" id="f-remote"></label>
  <div class="say" id="remote-hint">开启需要重启一下 CC（约十几秒），之后在同一 Wi-Fi 下打开随身 CC，点「把 CC 带在身上」即可</div>
  <label class="row" id="row-devices" hidden><span><b>已配对设备</b><small id="devices-count"></small></span><button type="button" id="forget-devices" style="font:inherit;font-size:12.5px;padding:5px 12px;border:1px solid var(--line);border-radius:var(--r-pill);background:var(--card);color:var(--accent);cursor:pointer">全部忘掉</button></label>
  <div id="devices-list"></div>
</section>

<section id="sec-models">
  <h2>AI 服务</h2>
  <p class="hint">CC 有哪些大脑、各自通不通。这里改的是全局默认；单个对话换脑子在微信里发 <code>/api</code> <code>/agy</code> <code>/cc</code></p>
  <div id="models-table"></div>
  <label class="row"><span><b>默认大脑</b><small>没在微信里单独切过的对话、还有 CC 主动找你时，用这家。改完 CC 会自己重启（十几秒）</small></span><span class="select-wrap"><select id="f-default-provider"></select></span></label>
  <div class="row" style="display:block;border-top:1px solid var(--line-soft);padding-top:10px">
    <b>自配 API（<code>/api</code>）</b><small style="color:var(--soft)">OpenAI 兼容网关 —— DeepSeek / Kimi / Qwen 这类都从这扇门进</small>
    <label class="row"><span><b>地址</b><small>以 <code>/v1</code> 结尾</small></span><input type="text" id="f-api-base" style="width:190px" placeholder="https://…/v1"></label>
    <label class="row"><span><b>默认模型</b><small>没按对话钉时用它</small></span><input type="text" id="f-api-model" style="width:150px" placeholder="DeepSeek"></label>
    <label class="row"><span><b>API Key</b><small id="api-key-hint"></small></span><input type="password" id="f-api-key" style="width:150px" placeholder="sk-…" autocomplete="off"></label>
    <button class="save" id="save-api-key">保存 Key（之后重启一下 CC)</button>
    <div style="border-top:1px solid var(--line-soft);padding-top:10px;margin-top:10px">
      <b>短名</b><small style="color:var(--soft);display:block">起了短名，微信里 <code>/api ds</code> 就切；网关上的原名照样能用</small>
      <div id="alias-list" style="margin:6px 0"></div>
      <div style="display:flex;gap:6px;align-items:center"><input type="text" id="f-alias-name" aria-label="模型短名" style="width:70px" placeholder="ds"><span>→</span><input type="text" id="f-alias-model" aria-label="短名对应的模型" style="width:120px" placeholder="DeepSeek"><button type="button" class="seg-btn" id="add-alias" style="font:inherit;font-size:13px;padding:6px 12px;border:1px solid var(--line);border-radius:var(--r-pill);background:var(--card);color:var(--accent)">加</button></div>
    </div>
  </div>
  <label class="row"><span><b>后台评估用</b><small>整理记忆、主持辩论、回想这些幕后的活儿交给哪家</small></span><span class="select-wrap"><select id="f-cheap"></select></span></label>
  <div class="row" style="display:block;border-top:1px solid var(--line-soft);padding-top:10px">
    <b>非管理员能用哪些</b><small style="color:var(--soft);display:block">访客的对话只能换到这里勾选的；用共享登录的那一家（agy）对访客永远不开放</small>
    <div id="tp-list" style="margin-top:6px"></div>
  </div>
  <div class="say">也可以直接跟 CC 说：「换成 DeepSeek」「用 opus 5」「你现在是哪个模型」</div>
</section>

<section id="sec-pai" hidden>
  <h2>多机协同与容灾</h2>
  <p class="hint">几台电脑一起干活，一台出事另一台顶上。数据只在你自己的电脑和你配的存储里</p>
  <div id="pai-compact" hidden>
    <div class="row"><span><b>添加算力电脑（零 VPN）</b><small>家里还有别的电脑？配对后 CC 能把活儿分给它跑 —— 不开端口、不用 VPN</small></span><button type="button" class="pai-btn" id="pai-add-open">添加</button></div>
  </div>
  <div id="pai-full" hidden>
    <div id="pai-status"></div>
    <div class="row" style="display:block">
      <b>算力电脑</b><small style="color:var(--soft)">配对过的电脑，CC 按它们会的活儿分派</small>
      <div id="pai-hands"></div>
    </div>
  </div>
  <div id="pai-skills" hidden></div>
  <div id="pai-progress" hidden></div>
  <div id="pai-form" hidden>
    <b>添加一台</b><small style="color:var(--soft);display:block" id="pai-form-hint">给那台电脑起个编号（小写字母、数字和 -），生成口令后到那台电脑上运行下面的命令</small>
    <div class="pai-form"><input type="text" id="pai-hand-id" aria-label="电脑编号" placeholder="win-desktop" autocomplete="off" autocapitalize="off"><input type="text" id="pai-hand-name" aria-label="显示名" placeholder="显示名，比如 书房台式机" maxlength="64"><button type="button" class="pai-btn" id="pai-mint">生成零 VPN 配对口令</button></div>
    <div class="pai-box" id="pai-invite" hidden>
      <small style="color:var(--soft)">配对口令（等同一把钥匙，只发给你自己的电脑）</small>
      <textarea id="pai-invite-uri" readonly aria-label="配对口令"></textarea>
      <button type="button" class="pai-btn" id="pai-copy-uri">复制口令</button>
      <small style="color:var(--soft);display:block;margin-top:8px">在那台电脑的终端里运行：</small>
      <code id="pai-invite-cmd"></code>
      <button type="button" class="pai-btn" id="pai-copy-cmd" style="margin-top:6px">复制命令</button>
    </div>
  </div>
</section>

<section>
  <details><summary>技术详情（好奇再点）</summary>
    <label class="row"><span><b>知识库</b><small>长期记忆检索</small></span><input type="checkbox" class="switch" id="f-knowledge"></label>
    <label class="row"><span><b>终端里的项目近况</b><small>新开 Claude Code / Codex 时，带上 CC 记下的这个项目的近况</small></span><input type="checkbox" class="switch" id="f-project-memory"></label>
    <label class="row"><span><b>社交能力</b><small>替你和别人的 CC 打交道</small></span><input type="checkbox" class="switch" id="f-social"></label>
    <label class="row"><span><b>开机自启</b></span><input type="checkbox" class="switch" id="f-autostart"></label>
  </details>
</section>

</fieldset>
<div id="toast"></div>
<script>
${MOBILE_TIME_JS}
var T = ${JSON.stringify(token)};
var REMOTE = null;
try { var rr = localStorage.getItem("ccRemote"); if (rr) REMOTE = JSON.parse(rr) } catch (e) {}
const $ = id => document.getElementById(id);
function q(p) { return p + (p.indexOf("?") < 0 ? "?" : "&") + "t=" + encodeURIComponent(T) }
function toast(msg) { const t = $("toast"); t.textContent = msg; t.classList.add("show"); setTimeout(() => t.classList.remove("show"), 1400) }
${TUNNEL_CLIENT_JS}
// sapi:设置页的 JSON 封装,底下走共享 api()(在家直连,壳/出门走隧道)。
async function sapi(path, body) {
  const r = await api(path, body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : undefined)
  if (r.status === 401) { document.body.innerHTML = '<div style="text-align:center;padding-top:40vh">这个链接已经用过或过期了，回微信跟 CC 再要一个</div>'; throw new Error("expired") }
  return r.json()
}
async function apply(op, extra, okMsg) {
  let r
  try { r = await sapi("/set/api/apply", Object.assign({ op }, extra)) }
  catch (e) { toast("没连上 — 待在家里（和电脑同一网络）再试"); return false }  // 网络/过期:别静默,让调用方回滚
  toast(r.ok ? (okMsg || "已保存 ✓") : (r.error === "lan_only" ? "这个开关要在家里（和电脑同一网络）才能动" : "没改成：" + (r.error || "unknown")))
  return r.ok
}
function wireSwitch(id, kind, key) {
  $(id).addEventListener("change", async e => {
    const v = e.target.checked
    const ok = await apply(kind === "pref" ? "set_pref" : "set_config", { key, value: v })
    if (!ok) e.target.checked = !v   // 保存失败 → 回滚开关,别让 UI 撒谎(下次 load 会打回原形)
  })
}
function wireText(id, fn) {
  $(id).addEventListener("change", e => { const v = e.target.value.trim(); if (v) fn(v) })
}
// 画笔下载状态 → 人话(与 daemon 的 formatAtelierModelStatus 保持一致)。下载在
// 电脑上跑,这里只是把电脑写下的进度显示出来。
var atelierStatus = null, atelierPoll = null;
function atelierLabel(st) {
  if (!st) return { label: "", done: false, failed: false }
  if (st.state === "checking") return { label: "正在检查画笔…", done: false, failed: false }
  if (st.state === "downloading") { if (!(st.total > 0)) return { label: "正在下载画笔…", done: false, failed: false }; var pct = Math.min(100, Math.round(st.received / st.total * 100)); return { label: "正在下载画笔… " + pct + "%", done: false, failed: false } }
  if (st.state === "ready") return { label: "画笔就绪 ✓", done: true, failed: false }
  if (st.state === "failed") return { label: "准备失败，点此重试", done: false, failed: true }
  return { label: "", done: false, failed: false }
}
function showAtelier(st) {
  atelierStatus = st || null
  var el = $("atelier-status"), r = atelierLabel(st)
  if (!r.label) { el.hidden = true; return }
  el.hidden = false; el.textContent = r.label; el.disabled = !r.failed; el.style.cursor = r.failed ? "pointer" : ""
}
async function pollAtelier() {
  var s = await sapi("/set/api/state"); if (!s.ok) return
  var st = s.atelier && s.atelier.model_status; showAtelier(st)
  var r = atelierLabel(st); if ((r.done || r.failed) && atelierPoll) { clearInterval(atelierPoll); atelierPoll = null }
}
function startAtelierPoll() { if (atelierPoll) clearInterval(atelierPoll); atelierPoll = setInterval(pollAtelier, 2000) }
// ── 模型与后端 ─────────────────────────────────────────────────────────
var MODEL_KEY = { claude: "model", agy: "agyModel", cursor: "cursorModel", grok: "grokModel", openai: "openaiModel", gemini: "geminiModel" };
// 执行者叫什么只读 daemon 下发的 providers[].name(收敛清单 ⑥),页面不存名字表;老 daemon 不带 ⇒ id
var PROVIDER_NAME = {};
function esc(t) { return String(t == null ? "" : t).replace(/[&<>"]/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c] }) }
function statusText(p) {
  if (p.status === "ok") return "✓ 通" + (p.latency_ms != null ? "（" + p.latency_ms + "ms）" : "")
  if (p.status === "broken") {
    if (!p.error) return "不通"
    if (/^请求未成功[，、,]请检查地址[。]?$/.test(p.error)) return "不通：请求没成功，检查一下地址"
    return "不通：" + p.error
  }
  if (p.status === "unknown") return "已接入，还没测过（桌面「大脑」卡可测）"
  return "未接入 · 到电脑上点一下接入"
}
function renderModels(m) {
  if (!m) return
  PROVIDER_NAME = {}; for (var n = 0; n < m.providers.length; n++) if (m.providers[n].name) PROVIDER_NAME[m.providers[n].id] = m.providers[n].name
  var html = ""
  for (var i = 0; i < m.providers.length; i++) {
    var p = m.providers[i], key = MODEL_KEY[p.id]
    var isDefault = p.id === m.default_provider
    var input = key
      ? '<input type="text" data-model-key="' + key + '" value="' + esc(p.model || "") + '" style="width:150px" placeholder="默认">'
      : '<small style="color:var(--soft)">' + esc(p.model || (p.id === "codex" ? "同 Claude 那格" : "—")) + '</small>'
    var shared = (m.shared_token || []).indexOf(p.id) >= 0
    html += '<label class="row"><span><b>' + esc(PROVIDER_NAME[p.id] || p.id) + (isDefault ? ' <small style="display:inline;color:var(--accent)">默认</small>' : "") + (shared ? ' <small style="display:inline" title="所有对话共用一把 trusted 钥匙，不能按对话分权限">🔑共享钥匙</small>' : "") + '</b><small' + (p.status === 'broken' ? ' class="model-broken"' : '') + '>' + esc(statusText(p)) + '</small></span>' + input + '</label>'
  }
  $("models-table").innerHTML = html
  // 非管理员能用哪些(勾选 = 允许;全勾 = 不限制)
  var tp = m.trusted_providers, tpHtml = ""
  for (var q = 0; q < m.providers.length; q++) {
    var pp = m.providers[q]; if (!pp.registered) continue
    var on = tp == null || tp.indexOf(pp.id) >= 0
    tpHtml += '<label><input type="checkbox" data-tp="' + esc(pp.id) + '"' + (on ? " checked" : "") + '> ' + esc(PROVIDER_NAME[pp.id] || pp.id) + '</label>'
  }
  $("tp-list").innerHTML = tpHtml || '<small style="color:var(--soft)">没有已注册的 provider</small>'
  var tps = $("tp-list").querySelectorAll("input[data-tp]")
  for (var w = 0; w < tps.length; w++) tps[w].addEventListener("change", function () {
    var picked = [], all = $("tp-list").querySelectorAll("input[data-tp]")
    for (var x = 0; x < all.length; x++) if (all[x].checked) picked.push(all[x].dataset.tp)
    apply("set_config", { key: "trusted_providers", value: picked.length === all.length ? "all" : (picked.join(",") || "none") }, "已更新非管理员可用范围 ✓")
  })
  var inputs = $("models-table").querySelectorAll("input[data-model-key]")
  for (var j = 0; j < inputs.length; j++) (function (el) {
    el.addEventListener("change", function () { var v = el.value.trim(); if (v) apply("set_config", { key: el.dataset.modelKey, value: v }) })
  })(inputs[j])
  $("f-api-base").value = m.openai.base_url || ""
  $("f-api-model").value = m.openai.model || ""
  $("api-key-hint").textContent = m.openai.has_key ? "已配好（只能覆盖，不显示）" : "还没配 —— 配好才会接入"
  var al = "", names = Object.keys(m.openai.aliases || {}).sort()
  for (var k = 0; k < names.length; k++) al += '<div style="display:flex;justify-content:space-between;align-items:center;padding:4px 0"><span><b>' + esc(names[k]) + '</b> → ' + esc(m.openai.aliases[names[k]]) + '</span><button type="button" data-del-alias="' + esc(names[k]) + '" style="font:inherit;font-size:12px;padding:3px 10px;border:1px solid var(--line);border-radius:var(--r-pill);background:var(--card);color:var(--soft)">删</button></div>'
  $("alias-list").innerHTML = al || '<small style="color:var(--soft)">还没有短名</small>'
  var dels = $("alias-list").querySelectorAll("button[data-del-alias]")
  for (var d = 0; d < dels.length; d++) (function (b) {
    b.addEventListener("click", async function () { if (await apply("del_alias", { alias: b.dataset.delAlias }, "短名已删 ✓")) reloadModels() })
  })(dels[d])
  var dsel = $("f-default-provider"), dopts = ""
  for (var y = 0; y < m.providers.length; y++) {
    var dp = m.providers[y]; if (!dp.registered && dp.id !== m.default_provider) continue
    // 访客不可用 = 共享钥匙的 + 约束不住自己工具面的(ACP 的 cursor);🔑 徽章只跟前者。
    var dshared = (m.shared_token || []).indexOf(dp.id) >= 0
    var dblocked = (m.guest_blocked || []).indexOf(dp.id) >= 0
    dopts += '<option value="' + esc(dp.id) + '"' + (dp.id === m.default_provider ? " selected" : "") + '>' + esc(PROVIDER_NAME[dp.id] || dp.id) + (dshared ? "（共享钥匙，访客不可用）" : dblocked ? "（访客不可用）" : "") + (dp.registered ? "" : "（未接入）") + '</option>'
  }
  dsel.innerHTML = dopts
  var sel = $("f-cheap"), opts = ["auto"]
  for (var r = 0; r < m.providers.length; r++) if (m.providers[r].registered) opts.push(m.providers[r].id)
  if (opts.indexOf(m.cheap) < 0) opts.push(m.cheap)
  sel.innerHTML = opts.map(function (o) { return '<option value="' + esc(o) + '"' + (o === m.cheap ? " selected" : "") + '>' + esc(o === "auto" ? "自动（按偏好的先后）" : (PROVIDER_NAME[o] || o)) + '</option>' }).join("")
}
async function reloadModels() { var s = await sapi("/set/api/state"); if (s.ok) renderModels(s.models) }
wireText("f-api-base", v => apply("set_config", { key: "openaiBaseUrl", value: v }))
wireText("f-api-model", v => apply("set_config", { key: "openaiModel", value: v }))
$("save-api-key").addEventListener("click", async function () {
  var key = $("f-api-key").value.trim(); if (!key) { toast("先填 Key"); return }
  var ok = await apply("set_llm_key", { provider: "openai", key: key, base_url: $("f-api-base").value.trim(), model: $("f-api-model").value.trim() }, "Key 已存好，重启 CC 后接入 ✓")
  if (ok) { $("f-api-key").value = ""; reloadModels() }
})
$("add-alias").addEventListener("click", async function () {
  var a = $("f-alias-name").value.trim(), mm = $("f-alias-model").value.trim()
  if (!a || !mm) { toast("短名和模型名都要填"); return }
  if (await apply("set_alias", { alias: a, model: mm }, "短名已加 ✓")) { $("f-alias-name").value = ""; $("f-alias-model").value = ""; reloadModels() }
})
$("f-cheap").addEventListener("change", function (e) { apply("set_config", { key: "cheap_eval_provider", value: e.target.value }, "后台评估改走 " + e.target.value + " ✓") })
$("f-default-provider").addEventListener("change", async function (e) {
  var v = e.target.value
  var ok = await apply("set_config", { key: "provider", value: v }, "默认大脑改为 " + (PROVIDER_NAME[v] || v) + "，CC 重启中（十几秒）…")
  if (!ok) reloadModels()
})

// ── 多机协同与容灾(PAI)───────────────────────────────────────────────
// 动态文字一律经 esc() 或 textContent;口令只放进 textarea.value / textContent,不拼 HTML。
var PAI_ROLE = { primary: "主机", standby: "备机", fenced: "已隔离" };
var PAI_HAND_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
var paiFormOpen = false;
function paiAway() { return !!(window.__CC_SHELL__ || preferTunnel) }
function paiStatusHtml(h, c) {
  var st = ""
  if (h && h.configured) {
    var meta = "第 " + h.epoch + " 任"
    if (h.role === "standby") meta += h.primaryOnline ? " · 主机在线" : " · 主机联系不上"
    if (h.appPromoted) meta += " · 已接管 App"
    if (h.wechatPromoted) meta += " · 已接管微信"
    st += '<div class="row"><span><b>这台电脑是' + esc(PAI_ROLE[h.role] || h.role) + '</b><small>' + esc(meta) + '</small></span></div>'
  }
  if (c && c.configured) {
    var ls = c.lastSync, last = "还没备份过"
    if (ls) last = ls.ok
      ? "上次备份 " + mobileTime(ls.at) + (ls.epoch != null ? "（第 " + ls.epoch + " 任）" : "")
      : "上次备份没成：" + (ls.error || "未知原因") + " · " + mobileTime(ls.at)
    st += '<div class="row"><span><b>容灾备份</b><small>' + esc((c.targetSummary || "已配置") + (c.publishingEnabled ? "" : " · 这台不上传")) + '</small><small>' + esc(last) + '</small></span><button type="button" class="pai-btn" id="pai-sync">立即备份一次</button></div>'
  }
  return st
}
function paiHandsHtml(hands) {
  var hl = ""
  for (var i = 0; i < hands.length; i++) {
    var d = hands[i], seats = Array.isArray(d.seats) ? d.seats : [], caps = Array.isArray(d.capabilities) ? d.capabilities : []
    var seatText = seats.map(function (x) { return x.provider + (x.egressTag ? "@" + x.egressTag : "") }).join("、")
    var meta = (d.online ? "在线" : d.reconnecting ? "正在重连" : "离线") + (caps.length ? " · " + caps.join("、") : "")
    var ownBtn = typeof d.own === "boolean"
      ? '<button type="button" class="pai-btn" data-toggle-own="' + esc(d.id) + '" data-own-next="' + (d.own ? "0" : "1") + '" data-hand-name="' + esc(d.name || d.id) + '" aria-pressed="' + (d.own ? "true" : "false") + '">' + (d.own ? "这是我用的电脑：开" : "这是我用的电脑：关") + "</button>"
      : ""
    hl += '<div class="row"><span><b><i class="pai-dot' + (d.online ? " on" : d.reconnecting ? " warn" : "") + '" aria-hidden="true"></i>' + esc(d.name || d.id) + '</b><small>' + esc(meta) + '</small>' + (seatText ? '<small>席位：' + esc(seatText) + '</small>' : "") + '</span><span style="display:flex;gap:6px;flex-wrap:wrap">' + ownBtn + '<button type="button" class="pai-btn" data-revoke-hand="' + esc(d.id) + '" data-hand-name="' + esc(d.name || d.id) + '">移除</button></span></div>'
  }
  return hl || '<small style="color:var(--soft)">还没有配对的算力电脑</small>'
}
var PAI_SYNC_SKILLS_LABEL = "同步技能到本机 Claude / Codex";
var PAI_SKILL_SLUGS_SHOWN = 20;
// 主权技能库:一行数量 + 技能名(slug),配一个只在家能点的「同步到本机 CLI」。没有 skills 字段(老 daemon)⇒ 不出。
function paiSkillsHtml(skills) {
  var slugs = skills.map(function (x) { return x.slug || x.name || "" }).filter(function (x) { return !!x })
  var shown = slugs.slice(0, PAI_SKILL_SLUGS_SHOWN).join("、") + (slugs.length > PAI_SKILL_SLUGS_SHOWN ? " 等" : "")
  var files = skills.reduce(function (n, x) { return n + (typeof x.filesCount === "number" ? x.filesCount : 0) }, 0)
  var meta = skills.length ? skills.length + " 个技能 · " + files + " 个文件" : "技能库还是空的"
  return '<div class="row"><span><b>主权技能库</b><small>' + esc(meta) + '</small>' + (shown ? '<small class="pai-skill-slugs">' + esc(shown) + '</small>' : "") + '</span><button type="button" class="pai-btn" id="pai-sync-skills">' + esc(PAI_SYNC_SKILLS_LABEL) + '</button></div>'
}
// 远程手最近几步:哪台、什么活、到哪了。手的编号尽量换成配对时起的名字。
function paiProgressHtml(steps, hands) {
  var names = {}
  for (var i = 0; i < hands.length; i++) if (hands[i] && hands[i].id) names[hands[i].id] = hands[i].name || hands[i].id
  var pl = ""
  for (var j = 0; j < steps.length; j++) {
    var x = steps[j] || {}
    var meta = [names[x.handId] || x.handId, x.kind, mobileTime(x.at)].filter(function (v) { return !!v }).join(" · ")
    pl += '<div class="pai-step" data-task-id="' + esc(x.taskId) + '"><small>' + esc(meta) + '</small>' + esc(x.summary) + '</div>'
  }
  return '<div class="row" style="display:block"><b>远程电脑最近在做</b>' + pl + '</div>'
}
function renderPai(p) {
  var sec = $("sec-pai"), banner = $("pai-takeover")
  if (!p) { sec.hidden = true; banner.hidden = true; return }
  var h = p.hubHa, c = p.continuity, hands = Array.isArray(p.hands) ? p.hands : []
  var skills = Array.isArray(p.skills) ? p.skills : null, progress = Array.isArray(p.recentProgress) ? p.recentProgress : []
  $("pai-skills").innerHTML = skills ? paiSkillsHtml(skills) : ""
  $("pai-skills").hidden = !skills
  $("pai-progress").innerHTML = progress.length ? paiProgressHtml(progress, hands) : ""
  $("pai-progress").hidden = !progress.length
  banner.hidden = !(h && h.canConfirmWechatTakeover)
  // 单机、什么都没配:只给一张「添加算力电脑」的小卡
  var configured = !!((h && h.configured) || (c && c.configured) || hands.length > 0)
  $("pai-compact").hidden = configured
  $("pai-full").hidden = !configured
  $("pai-status").innerHTML = paiStatusHtml(h, c)
  $("pai-hands").innerHTML = paiHandsHtml(hands)
  $("pai-form").hidden = !configured && !paiFormOpen
  if (paiAway()) $("pai-form-hint").textContent = "出门在外不能生成配对口令、也不能移除电脑 —— 回家（和电脑同一网络）再做"
  sec.hidden = false
}
async function reloadPai() { var s = await sapi("/set/api/state"); if (s.ok) renderPai(s.pai) }
function paiCopy(text) {
  function fallback() {
    var ta = document.createElement("textarea")
    ta.value = text; ta.setAttribute("readonly", ""); ta.style.position = "fixed"; ta.style.opacity = "0"
    document.body.appendChild(ta); ta.select()
    var ok = false
    try { ok = document.execCommand("copy") } catch (e) { ok = false }
    ta.remove()
    toast(ok ? "已复制 ✓" : "复制不了，长按上面的文字手动复制")
  }
  try {
    if (navigator.clipboard && window.isSecureContext) { navigator.clipboard.writeText(text).then(function () { toast("已复制 ✓") }, fallback); return }
  } catch (e) {}
  fallback()
}
$("pai-takeover-btn").addEventListener("click", async function () {
  var btn = $("pai-takeover-btn")
  if (!confirm("确认主机真的不在了，由这台电脑接管微信收发？")) return
  btn.disabled = true
  var ok = await apply("confirm_wechat_takeover", {}, "微信收发已由这台电脑接管 ✓")
  btn.disabled = false
  if (ok) reloadPai()
})
$("pai-status").addEventListener("click", async function (e) {
  var b = e.target.closest("#pai-sync"); if (!b) return
  b.disabled = true; b.textContent = "备份中…"
  var ok = await apply("sync_continuity_now", {}, "备份好了 ✓")
  b.disabled = false; b.textContent = "立即备份一次"
  if (ok) reloadPai()
})
$("pai-hands").addEventListener("click", async function (e) {
  var own = e.target.closest("button[data-toggle-own]")
  if (own) {
    var next = own.dataset.ownNext === "1"
    own.disabled = true
    var res = null
    try { res = await sapi("/set/api/apply", { op: "set_own_computer", id: own.dataset.toggleOwn, active: next }) } catch (err) { res = null }
    own.disabled = false
    if (!res) { toast("没连上，稍后再试"); return }
    if (!res.ok) { toast("没改成功：" + (res.error || "unknown")); return }
    if (!next && res.online === false) toast("已关闭 ✓（这台电脑现在离线，本机缓存会在下次连上时清掉）")
    else toast(next ? "已打开「这是我用的电脑」 ✓" : "已关闭「这是我用的电脑」 ✓")
    reloadPai()
    return
  }
  var b = e.target.closest("button[data-revoke-hand]"); if (!b) return
  if (!confirm("移除「" + b.dataset.handName + "」？它会立刻断开，以后要用得重新配对。")) return
  if (await apply("revoke_relay_hand", { id: b.dataset.revokeHand }, "已移除 ✓")) reloadPai()
})
$("pai-skills").addEventListener("click", async function (e) {
  var b = e.target.closest("#pai-sync-skills"); if (!b) return
  b.disabled = true; b.textContent = "同步中…"
  var r = null
  try { r = await sapi("/set/api/apply", { op: "sync_skills_vault" }) } catch (err) { r = null }
  b.disabled = false; b.textContent = PAI_SYNC_SKILLS_LABEL
  if (!r) { toast("没连上 — 待在家里（和电脑同一网络）再试"); return }
  if (!r.ok) { toast(r.error === "lan_only" ? "同步技能要在家里（和电脑同一网络）做" : "没同步成：" + (r.error || "unknown")); return }
  var n = Array.isArray(r.synced) ? r.synced.length : 0, skipped = Array.isArray(r.skippedUnmanaged) ? r.skippedUnmanaged.length : 0
  toast("已同步 " + n + " 个技能 ✓" + (skipped ? "（" + skipped + " 个是本机自己装的，没动）" : ""))
  reloadPai()
})
$("pai-add-open").addEventListener("click", function () { paiFormOpen = true; $("pai-form").hidden = false; $("pai-hand-id").focus() })
$("pai-mint").addEventListener("click", async function () {
  var id = $("pai-hand-id").value.trim().toLowerCase(), name = $("pai-hand-name").value.trim()
  if (!PAI_HAND_ID_RE.test(id)) { toast("编号只能用小写字母、数字和 -，比如 win-desktop"); return }
  if (name.length > 64) { toast("显示名太长了（最多 64 个字）"); return }
  var btn = $("pai-mint"), r
  btn.disabled = true
  try { r = await sapi("/set/api/apply", { op: "mint_hand_invite", id: id, name: name }) }
  catch (err) { btn.disabled = false; toast("没连上 — 待在家里（和电脑同一网络）再试"); return }
  btn.disabled = false
  if (!r.ok || !r.uri) { toast(r.error === "lan_only" ? "生成配对口令要在家里（和电脑同一网络）做" : "没生成：" + (r.error || "unknown")); return }
  $("pai-invite-uri").value = r.uri
  $("pai-invite-cmd").textContent = 'wechat-cc hand relay-join "' + r.uri + '" --quiet'
  $("pai-invite").hidden = false
  toast("口令生成好了 ✓")
  reloadPai()
})
$("pai-copy-uri").addEventListener("click", function () { paiCopy($("pai-invite-uri").value) })
$("pai-copy-cmd").addEventListener("click", function () { paiCopy($("pai-invite-cmd").textContent) })

// 读到一半抛错时,已经填好的「随身 CC」(忘掉设备)照常可用;别的段落没读全,先收起来,免得把空值写回去。
var remoteReady = false
function settingsUnavailable() {
  const status = $("settings-status")
  if (!status) return // 401 已经换成过期说明。
  status.hidden = false
  if (remoteReady) {
    status.textContent = "有些设置没读到，请检查连接后重试。已配对设备照样可以忘掉。"
    for (const sec of $("settings-fields").querySelectorAll("section")) if (sec.id !== "sec-remote" && !sec.hidden) { sec.hidden = true; sec.dataset.unloaded = "1" }
    $("settings-fields").hidden = false; $("settings-fields").disabled = false
  } else {
    status.textContent = "设置暂时没读到，请检查连接后重试。"
    $("settings-fields").hidden = true; $("settings-fields").disabled = true
  }
  $("settings-retry").hidden = false
}
async function load() {
  remoteReady = false
  const s = await sapi("/set/api/state")
  if (!s.ok) { settingsUnavailable(); return }
  if (s.remote && s.remote.available) {
    $("sec-remote").hidden = false
    $("f-remote").checked = s.remote.enabled === true
    if (window.__CC_SHELL__ || preferTunnel) {
      $("f-remote").disabled = true
      $("remote-hint").textContent = "出门在外不能动这个开关 — 回家（和电脑同一网络）再改"
    }
    renderDevices(Array.isArray(s.remote.devices) ? s.remote.devices : [])
    remoteReady = true
  }
  renderModels(s.models)
  $("f-name").value = s.name || ""
  $("f-botname").value = s.config.bot_name || ""
  $("f-persona").value = s.persona || ""
  $("f-split").checked = s.prefs.split !== false
  $("f-stickers").checked = s.prefs.stickers !== false
  $("f-hunt").checked = s.prefs.hunt === true  // 打猎默认关(10-21 起)
  $("f-knowledge").checked = s.config.knowledge_enabled === true
  $("f-project-memory").checked = s.config["companion.project_memory_into_sessions"] !== false
  $("f-social").checked = s.config.social_enabled === true
  $("f-autostart").checked = s.config.autoStart === true
  const care = s.prefs.care || "low"
  for (const b of $("f-care").querySelectorAll("button")) b.classList.toggle("on", b.dataset.v === care)
  const am = s.config["companion.atelier_mode"]
  $("f-atelier").checked = am === "private" || am === "share"
  const ast = s.atelier && s.atelier.model_status; showAtelier(ast)
  const ar = atelierLabel(ast); if ($("f-atelier").checked && !ar.done && !ar.failed) startAtelierPoll()
  for (const sec of $("settings-fields").querySelectorAll("section[data-unloaded]")) { sec.hidden = false; delete sec.dataset.unloaded }
  renderPai(s.pai)   // 放在上面那行之后:读不到一半时收起过的这一节,按这次的状态重新决定藏不藏
  $("settings-fields").disabled = false; $("settings-fields").hidden = false
  $("settings-status").hidden = true; $("settings-retry").hidden = true
}
$("f-atelier").addEventListener("change", async e => {
  const on = e.target.checked
  const ok = await apply("set_config", { key: "companion.atelier_mode", value: on ? "private" : "off" }, on ? "开了，正在准备画笔… ✓" : "已关闭")
  if (!ok) { e.target.checked = !on; return }
  if (on) { showAtelier({ state: "checking" }); startAtelierPoll() }
  else { if (atelierPoll) { clearInterval(atelierPoll); atelierPoll = null } showAtelier(null) }
})
$("atelier-status").addEventListener("click", async () => {
  if (!atelierLabel(atelierStatus).failed) return
  await apply("set_config", { key: "companion.atelier_mode", value: "off" })
  if (await apply("set_config", { key: "companion.atelier_mode", value: "private" }, "重新开始准备画笔… ✓")) { showAtelier({ state: "checking" }); startAtelierPoll() }
})
$("f-care").addEventListener("click", async e => {
  const b = e.target.closest("button"); if (!b) return
  if (await apply("set_pref", { key: "care", value: b.dataset.v })) {
    for (const o of $("f-care").querySelectorAll("button")) o.classList.toggle("on", o === b)
  }
})
wireText("f-name", v => apply("set_name", { name: v }, "以后就这么称呼你 ✓"))
wireText("f-botname", v => apply("set_config", { key: "bot_name", value: v }))
$("save-persona").addEventListener("click", () => apply("set_persona", { content: $("f-persona").value }, "性格已更新 ✓"))
wireSwitch("f-split", "pref", "split")
wireSwitch("f-stickers", "pref", "stickers")
wireSwitch("f-hunt", "pref", "hunt")
wireSwitch("f-knowledge", "config", "knowledge_enabled")
wireSwitch("f-project-memory", "config", "companion.project_memory_into_sessions")
wireSwitch("f-social", "config", "social_enabled")
wireSwitch("f-autostart", "config", "autoStart")
$("forget-devices").addEventListener("click", async () => {
  if (!confirm("忘掉所有已配对设备？手机上的随身 CC 会立即失效，需要重新配对。")) return
  const r = await sapi("/set/api/apply", { op: "forget_devices" })
  if (r.ok) { renderDevices([]); toast("都忘掉了，手机要重新配对") }
  else if (r.error === "lan_only") toast("忘掉设备要在家里（和电脑同一网络）做")
})
// 逐台列表(梳理第 6 步):标签是用户输入,一律 textContent,不拼 HTML。
function renderDevices(list) {
  const box = $("devices-list")
  box.replaceChildren()
  $("row-devices").hidden = list.length === 0
  $("devices-count").textContent = list.length + " 台手机拿着长期钥匙"
  for (const d of list) {
    const row = document.createElement("div")
    row.className = "row"
    const info = document.createElement("span")
    const name = document.createElement("b")
    name.textContent = (d.label || d.id) + (d.current ? " · 这台" : "")
    const meta = document.createElement("small")
    meta.textContent = "配对 " + mobileTime(d.created_at) + " · 最近 " + mobileTime(d.last_seen_at)
    info.append(name, meta)
    const btn = document.createElement("button")
    btn.type = "button"
    btn.textContent = "忘掉"
    btn.style.cssText = "font:inherit;font-size:12.5px;padding:5px 12px;border:1px solid var(--line);border-radius:var(--r-pill);background:var(--card);color:var(--accent);cursor:pointer"
    btn.addEventListener("click", async () => {
      if (!confirm(d.current ? "忘掉这台手机？它会立即失效，要重新配对。" : "忘掉这台设备？它会立即失效。")) return
      const r = await sapi("/set/api/apply", { op: "revoke_device", id: d.id })
      if (r.ok) { renderDevices(list.filter(x => x.id !== d.id)); toast(d.current ? "这台手机需要重新配对" : "已忘掉") }
      else toast(r.error === "lan_only" ? "忘掉设备要在家里（和电脑同一网络）做" : "没忘掉：" + (r.error || "unknown"))
    })
    row.append(info, btn)
    box.append(row)
  }
}
$("f-remote").addEventListener("change", async e => {
  const on = e.target.checked
  const h = $("remote-hint")
  h.textContent = on ? "正在开启并重启 CC…十几秒后回来，在同一 Wi-Fi 下打开随身 CC 点「把 CC 带在身上」" : "已关闭出门访问"
  let r
  try { r = await sapi("/set/api/apply", { op: "set_remote", enabled: on }) }
  catch (err) { h.textContent = "没连上 — 待在家里再试"; e.target.checked = !on; return }
  if (!r.ok) { h.textContent = "没改成：" + (r.error || ""); e.target.checked = !on }
})
$("settings-retry").addEventListener("click", () => {
  $("settings-retry").hidden = true
  $("settings-status").textContent = "正在读取设置…"
  load().catch(settingsUnavailable)
})
load().catch(settingsUnavailable)
</script></body></html>`
}


