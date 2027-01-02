// @ts-check
/// <reference lib="dom" />
/**
 * Dashboard module: "插件" (Plugins) tab.
 * Lists discovered plugins (MCP tool providers) with their
 * enabled/ready state and an enable/disable toggle. Mirrors a2a-agents.js:
 * a single delegated click handler on the list (no per-refresh leaks), the
 * shared card / .btn / .dot styling, and invokeApi for daemon calls.
 *
 * Toggling persists to plugins.json but only takes effect on the next daemon
 * spawn (MCP servers are wired at boot); CC restarts itself once it is idle.
 */

import { showToast } from '../view.js'
import { invokeApi } from '../api.js'
import { icon } from './icons.js'
import { V1, v1 } from '../daemon-client.js'

/** CLI bridge (invoke("wechat_cli_text"/"wechat_cli_json", {args})) — set in init.
 * Needed to run a plugin's setup via the CLI (`plugin setup <name>`), which
 * streams progress; invokeApi (HTTP) is for the read/toggle routes.
 * @type {((cmd: string, args: Record<string, unknown>) => Promise<any>) | null} */
let cliInvoke = null

/** @param {{ invoke?: (cmd: string, args: Record<string, unknown>) => Promise<any> }} [deps] */
export async function initPluginsTab(deps) {
  cliInvoke = deps?.invoke ?? null
  const list = document.getElementById('plugins-list')
  if (!list) return
  await refresh().catch(err => {
    list.innerHTML = `<li class="empty">${installedErrorText(err)}</li>`
  })
  document.getElementById('plugins-refresh-btn')?.addEventListener('click', () => {
    refresh().catch(err => console.error('plugins refresh failed', err))
  })
  // Delegated click handlers (attached ONCE — not per refresh).
  list.addEventListener('click', onCardAction)
  document.getElementById('plugins-market-list')?.addEventListener('click', onMarketAction)
}

/** 已装插件读不到时给人看的一句；技术原因另起一行用小字（和市场那句一样）。 @param {unknown} err */
function installedErrorText(err) {
  const reason = /** @type {{message?: unknown}|null} */ (err)?.message ?? err
  return `插件列表加载失败，点「刷新」再试。<br><small>原因：${escapeHtml(String(reason))}</small>`
}

export async function refresh() {
  await Promise.all([
    refreshInstalled().catch(err => {
      const list = document.getElementById('plugins-list')
      if (list) list.innerHTML = `<li class="empty" role="status">${installedErrorText(err)}</li>`
    }),
    refreshMarket(),
  ])
}

async function refreshInstalled() {
  const list = document.getElementById('plugins-list')
  if (!list) return
  list.innerHTML = '<li class="empty">加载中…</li>'

  const resp = /** @type {{ plugins?: Array<any> }} */ (await v1(invokeApi, V1.plugins.list))
  const plugins = resp?.plugins ?? []
  list.innerHTML = ''
  if (plugins.length === 0) {
    list.innerHTML =
      '<li class="empty">还没有插件。可以从市场安装，或展开「手动添加插件」。</li>'
    return
  }
  for (const p of plugins) {
    const live = p.enabled && p.ready
    const li = document.createElement('li')
    li.className = 'a2a-agent-card' + (live ? '' : ' paused')
    li.dataset.name = p.name
    const tools = Array.isArray(p.tools) && p.tools.length
      ? `<div class="plugin-tools">工具：${p.tools.map(/** @param {string} t */ t => escapeHtml(t)).join(' · ')}</div>`
      : ''
    const warn = (p.enabled && !p.ready)
      ? `<div class="plugin-warn">${icon('alert-02', { size: 16, className: 'plugin-status-icon' })} 未就绪，暂不提供给 agent：${escapeHtml(String(p.not_ready_reason ?? ''))}</div>`
      : ''
    const desc = p.description
      ? `<div class="a2a-card-url">${escapeHtml(String(p.description))}</div>`
      : ''
    const sync = p.has_sync ? syncStatusHtml(p.sync_status) : ''
    li.innerHTML = `
      <header class="a2a-card-head">
        <span class="dot ${live ? 'on' : 'off'}"></span>
        <strong>${escapeHtml(String(p.display_name ?? p.name))}</strong>
        <span class="plugin-name">${escapeHtml(p.name)}</span>
        ${p.version ? `<span class="plugin-ver">v${escapeHtml(String(p.version))}</span>` : ''}
        <span class="plugin-source">${p.source === 'bundled' ? '内置' : '用户'}</span>
      </header>
      ${desc}
      ${tools}
      ${warn}
      ${sync}
      <div class="a2a-card-actions">
        ${(p.has_setup && !p.ready && p.source === 'bundled')
          ? `<button class="btn" data-action="setup" data-name="${escapeHtml(p.name)}">连接微信并解密</button>` : ''}
        ${(p.has_sync && p.enabled && p.ready)
          ? `<button class="btn" data-action="sync" data-name="${escapeHtml(p.name)}">同步最新微信数据</button>` : ''}
        <button class="btn ${p.enabled ? 'ghost' : ''}" data-action="toggle"
                data-name="${escapeHtml(p.name)}" data-enabled="${p.enabled}">
          ${p.enabled ? '停用' : '启用'}
        </button>
      </div>
    `
    list.appendChild(li)
  }
}

/** @param {MouseEvent} e */
async function onCardAction(e) {
  const target = e.target
  if (!(target instanceof HTMLButtonElement)) return
  const name = target.dataset.name
  if (!name) return
  if (target.dataset.action === 'setup') { await runSetup(name, target); return }
  if (target.dataset.action === 'sync') { await runSync(name, target); return }
  if (target.dataset.action !== 'toggle') return
  const enable = target.dataset.enabled !== 'true'   // flip current state
  target.disabled = true
  try {
    await v1(invokeApi, V1.plugins.switch, { body: { name, on: enable } })
    const failed = await jobEnd(name, `正在准备 ${name}…`, p => p?.on === enable)
    if (failed) showNote(`${name} 没能启用：${failed}`, 'error')
    else showNote(`已${enable ? '启用' : '停用'} ${name}，CC 空下来会自己重启生效`)
    await refresh()
  } catch (err) {
    target.disabled = false
    showToast(`切换失败：${err instanceof Error ? err.message : String(err)}`)
  }
}

/** @param {any} status */
function syncStatusHtml(status) {
  if (!status) return '<div class="plugin-tools">尚未手动同步</div>'
  if (status.running) return '<div class="plugin-tools">同步状态：进行中…</div>'
  const last = status.last_success_at
    ? new Date(status.last_success_at).toLocaleString('zh-CN', { hour12: false })
    : '尚无成功记录'
  const error = status.error ? ` · 上次失败：${escapeHtml(String(status.error))}` : ''
  return `<div class="plugin-tools">上次成功同步：${escapeHtml(last)}${error}</div>`
}

/**
 * Run the repeatable local sync declared by the plugin manifest. This uses the
 * CLI bridge because decrypting a large local archive can exceed HTTP timeouts.
 * @param {string} name @param {HTMLButtonElement} btn
 */
async function runSync(name, btn) {
  const invoke = cliInvoke
  if (!invoke) { showToast('此操作需在桌面 App 内进行'); return }
  btn.disabled = true
  const orig = btn.textContent
  btn.textContent = '同步中…'
  showNote('正在本机同步最新微信数据；不会上传聊天记录…')
  try {
    await invoke('wechat_cli_text', { args: ['plugin', 'sync', name] })
    showNote(`${name} 同步完成`, 'success')
  } catch (err) {
    showNote(`同步失败：${err instanceof Error ? err.message : String(err)}`, 'error')
  } finally {
    btn.disabled = false
    btn.textContent = orig
    await refresh()
  }
}

/**
 * Run a plugin's setup (`plugin setup <name>`) via the CLI bridge, streaming
 * progress by polling `plugin setup-status` (same pattern as the service-install
 * wizard). For wxvault this is the「连接微信」flow: resign → capture → decrypt.
 * @param {string} name @param {HTMLButtonElement} btn
 */
async function runSetup(name, btn) {
  const invoke = cliInvoke   // capture (non-null) so closures don't re-widen to null
  if (!invoke) { showToast('此操作需在桌面 App 内进行'); return }
  btn.disabled = true
  const orig = btn.textContent
  btn.textContent = '进行中…'
  showNote(`正在连接微信并解密（会短暂关闭微信、抠密钥、解密）…`)
  const poll = setInterval(async () => {
    try {
      const s = await invoke('wechat_cli_json', { args: ['plugin', 'setup-status'] })
      if (s && s.running) showNote(`解密中… [${s.stage}/${s.total}] ${String(s.label ?? '')}`)
    } catch { /* transient */ }
  }, 700)
  try {
    // Long-running: streams stdout; resolves when setup exits. Text (not JSON) output.
    await invoke('wechat_cli_text', { args: ['plugin', 'setup', name] })
    const s = await invoke('wechat_cli_json', { args: ['plugin', 'setup-status'] }).catch(() => null)
    showNote(s?.ok
      ? `${name} 解密完成。启用后等 CC 空下来自己重启就生效。`
      : `连接失败：${String(s?.error ?? '见日志')}（微信是否已登录？）`, s?.ok ? 'success' : 'error')
  } catch (err) {
    showNote(`连接失败：${err instanceof Error ? err.message : String(err)}`, 'error')
  } finally {
    clearInterval(poll)
    btn.disabled = false
    btn.textContent = orig
    await refresh()
  }
}

async function refreshMarket() {
  const list = document.getElementById('plugins-market-list')
  const note = document.getElementById('plugins-market-note')
  if (!list) return
  list.innerHTML = '<li class="empty">加载市场中…</li>'
  const resp = /** @type {{ installed?: Array<any>, available?: Array<any>, error?: string, stale?: boolean }} */ (
    await v1(invokeApi, V1.plugins.market).catch(err => ({ error: String(err?.message ?? err) }))
  )
  if (note) {
    const bad = resp?.error || resp?.stale
    note.hidden = !bad
    // 有默认的市场地址；打不开多半是网络或对方一时不在，叫主人改环境变量是错的建议（命令行 `plugin search` 那边照旧给开发者提示）。
    if (bad) note.innerHTML = `市场暂时打不开，过一会儿点「刷新」再试；也可以用上面的「手动添加插件」。${resp.error ? `<br><small>原因：${escapeHtml(resp.error)}</small>` : ''}`
  }
  const plugins = [
    ...(resp?.installed ?? []).filter(p => p.update).map(p => ({ ...p, ...p.update, upgrade: true })),
    ...(resp?.available ?? []),
  ]
  list.innerHTML = ''
  if (plugins.length === 0) {
    if (!resp?.error && !resp?.stale) list.innerHTML = '<li class="empty">现在没有别的可以装。</li>'
    return
  }
  for (const p of plugins) {
    const li = document.createElement('li')
    li.className = 'a2a-agent-card'
    const btn = `<button class="btn" data-action="${p.upgrade ? 'upgrade' : 'install'}" data-name="${escapeHtml(p.name)}" data-version="${escapeHtml(p.version)}" data-commit="${escapeHtml(p.commit)}" data-own="${p.own === true}">${p.upgrade ? `更新 → v${escapeHtml(p.version)}` : '安装'}</button>`
    li.innerHTML = `
      <header class="a2a-card-head">
        <strong>${escapeHtml(String(p.title ?? p.name))}</strong>
        <span class="plugin-ver">v${escapeHtml(String(p.version))}</span>
        ${p.author ? `<span class="plugin-source">${escapeHtml(String(p.author))}</span>` : ''}
      </header>
      ${p.about ? `<div class="a2a-card-url">${escapeHtml(String(p.about))}</div>` : ''}
      ${!p.upgrade && !p.own ? '<div class="plugin-tools">这是别人写的。安装时不会运行它，装好后由你自己启用。</div>' : ''}
      <div class="a2a-card-actions">${btn}</div>
    `
    list.appendChild(li)
  }
}

/** @param {MouseEvent} e */
async function onMarketAction(e) {
  const target = e.target
  if (!(target instanceof HTMLButtonElement)) return
  const action = target.dataset.action
  const name = target.dataset.name
  if ((action !== 'install' && action !== 'upgrade') || !name) return
  const verb = action === 'upgrade' ? '更新' : '安装'
  target.disabled = true
  target.textContent = `${verb}中…`
  try {
    await v1(invokeApi, V1.plugins.add, { body: { name, version: target.dataset.version, commit: target.dataset.commit } })
    const failed = await jobEnd(name, `正在${verb} ${name}…`, p => p?.version === target.dataset.version && (target.dataset.own !== 'true' || p.on))
    if (failed) showNote(`${name} ${verb}失败：${failed}`, 'error')
    else showNote(`${name} ${verb}好了。开着的插件等 CC 空下来自己重启就生效。`, 'success')
    await refresh()
  } catch (err) {
    showToast(`${verb}失败：${err instanceof Error ? err.message : String(err)}`)
    await refresh()
  }
}

/** 装、更新、启用都要一会儿：看着它做完，再看列表里是不是真的成了。回没成的原因，做成了回 null。
 * @param {string} name @param {string} doing @param {(p: any) => boolean} made */
async function jobEnd(name, doing, made) {
  const until = Date.now() + 30 * 60_000
  while (Date.now() < until) {
    const { job, installed } = /** @type {{ job?: { name: string, state: string, error?: string }, installed: Array<any> }} */ (await v1(invokeApi, V1.plugins.market))
    const mine = job?.name === name ? job : undefined
    if (mine?.state === 'failed') return mine.error ?? 'unknown'
    if (!mine || mine.state === 'done') return made(installed.find(p => p.name === name)) ? null : '没看到结果，点「刷新」看一眼'
    showNote(doing)
    await new Promise(r => setTimeout(r, 1000))
  }
  return '等太久了，过会儿点「刷新」看一眼'
}

/** @param {string} msg @param {'info' | 'success' | 'error'} [state] */
function showNote(msg, state = 'info') {
  const note = document.getElementById('plugins-note')
  if (!note) return
  note.textContent = msg
  note.classList.toggle('status-success', state === 'success')
  note.classList.toggle('status-error', state === 'error')
  note.setAttribute('role', 'status')
  note.hidden = false
}

/** @param {string} s */
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, m => (
    /** @type {Record<string,string>} */ ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    })[m] ?? m
  ))
}
