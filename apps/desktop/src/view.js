// @ts-check
/// <reference lib="dom" />
// View-model helpers. The status and recovery copy can be tested without a
// browser or IPC (see view.test.ts).

import { executorName } from "./modules/executor-names.js"

// `wechat-cc doctor --json` 的输出(形状见 src/cli/schema 的 DoctorOutputT)。这里故意放宽成 any:
// 这些纯函数会按 provider 名动态取 `checks[id]`,测试与老 daemon 也只给部分字段。
/** @typedef {any} DoctorReportLike */
/** @typedef {import('../../../src/cli/schema').DoctorOutputT} DoctorOutput */
/** @typedef {Partial<DoctorOutput['checks']['daemon']>} DaemonLike */
/** @typedef {Partial<DoctorOutput['checks']['service']>} ServiceLike */

/** @param {DoctorReportLike} report */
export function doctorRows(report) {
  // Re-pack the wrapper objects (accounts/access/provider) with their
  // human-friendly path while preserving severity + fix from doctor.ts.
  // Without the spread, the wizard's renderFixHint never sees the fix
  // metadata for these three checks.
  const accounts = report.checks.accounts
  const access = report.checks.access
  const provider = report.checks.provider
  const daemon = report.checks.daemon
  // In compiled-bundle mode the sidecar carries its own bun runtime and
  // never shells out to git, so showing those rows to a .msi/.dmg user
  // surfaces a developer-only concern and (worse) tells Win 小白 to run
  // a Unix-only `curl | bash` install command. Hide them entirely.
  const rows = []
  if (report.runtime !== "compiled-bundle") {
    rows.push(["Bun", report.checks.bun])
    rows.push(["Git", report.checks.git])
  }
  rows.push(["Claude", report.checks.claude])
  rows.push(["Codex", report.checks.codex])
  // Cursor's doctor check uses {ok, apiKeySet, sdkInstalled} — repack into
  // the {ok, path} shape doctorRows consumers expect. Path string surfaces
  // which leg is missing so the human-readable doctor output stays useful.
  if (report.checks.cursor) {
    const cursor = report.checks.cursor
    const path = cursor.ok
      ? "SDK + API key 就绪"
      : cursor.sdkInstalled && !cursor.apiKeySet
        ? "缺少 CURSOR_API_KEY"
        : !cursor.sdkInstalled && cursor.apiKeySet
          ? "缺少 @cursor/sdk"
          : "未配置"
    rows.push(["Cursor", { ok: !!cursor.ok, path }])
  }
  rows.push(["微信账号", { ...accounts, path: `${accounts.count} 个账号` }])
  rows.push(["Allowlist", { ...access, path: `${access.allowFromCount} 个用户` }])
  rows.push(["AI 服务", { ...provider, path: provider.provider ? executorName(provider.provider) : provider.provider }])
  rows.push(["CC", { ok: daemon.alive, path: daemon.alive ? `pid ${daemon.pid}` : "没在运行" }])
  return rows
}

// Confirmed-scan copy keyed on `scenario` (see setup-flow.ts Scenario type).
// Tells 小白 users what actually happened — the previous "绑定成功 +
// accountId" was identical for first-scan, re-scan, redundant, and account-
// switch, which made re-scanning feel like a fresh binding every time.
// See docs/specs/2026-05-10-rescan-feedback.md.
/** @type {Record<string, { title: string, message: string }> & { first: { title: string, message: string } }} */
export const SCAN_SCENARIO_COPY = {
  first:       { title: "连接成功",     message: "可以开始用了。" },
  reconnect:   { title: "重新连接成功", message: "之前的记忆和对话都还在，可以接着用。" },
  redundant:   { title: "已是连接状态", message: "你已经连接了这个账号。这次扫码刷新了连接，原对话不受影响。" },
  new_account: { title: "切换到新账号", message: "原账号的记忆保留在本地，但当前只接收新账号的消息。" },
}

// Compute the next QR-screen UI state from an incoming setup-poll result.
// Returns the patch to apply to UI + state. `prev.currentBaseUrl` may be
// updated by the redirect branch; the caller writes it back.
/** @param {unknown} prev @param {any} result `setup-poll --json` 的一条结果 */
export function pollAdvance(prev, result) {
  if (result.status === "scaned") {
    return { stopTimer: false, qrTitle: "手机确认", qrMessage: "在微信里确认登录。", continueEnabled: false }
  }
  if (result.status === "scaned_but_redirect") {
    return { stopTimer: false, currentBaseUrl: result.baseUrl }
  }
  if (result.status === "confirmed") {
    // Defensive fallback to 'first' if scenario is missing — keeps an old
    // daemon + new desktop pairing from breaking the wizard. Schema enforces
    // the field on production payloads.
    const copy = SCAN_SCENARIO_COPY[result.scenario] ?? SCAN_SCENARIO_COPY.first
    return {
      stopTimer: true,
      qrTitle: copy.title,
      qrMessage: copy.message,
      continueEnabled: true,
    }
  }
  if (result.status === "expired") {
    return {
      stopTimer: true,
      qrTitle: "二维码过期",
      qrMessage: "刷新二维码后重新扫码。",
      continueEnabled: false,
    }
  }
  // status: "wait" or anything else — keep polling, don't change copy.
  return { stopTimer: false }
}

// Format the daemon health line shown in the wizard sidebar status strip
// + the dashboard rail-foot. Not running = not connected = red; never default green.
/** @param {DaemonLike} daemon */
export function daemonStatusLine(daemon) {
  return daemon.alive ? { cls: "ok", text: "CC 在家 · 运行中" } : { cls: "bad", text: "CC 没在运行" }
}

// 网络守护开关显不显示(主人 2026-10-18):装了 bx 或守护已经开着才显示。没装 bx 的新用户先用起来,
// 不用一上来弄懂 bx 是什么;已经开着的人照常看得到、关得掉。`r` = `guard status --json`。
/** @param {{ enabled?: boolean, bx_installed?: boolean } | null | undefined} r */
export function guardRowVisible(r) {
  return !!r && (r.enabled === true || r.bx_installed === true)
}

// 网络守护一行(2026-10-02,守护 v2 按调用判):/v1/health.guard 或 `guard status --json` 的
// {enabled, source, safe, detail, protected_in_use?, providers?}。
// 守护关着 / 老 daemon 没这个字段 → null(不显示,不制造假警报)。不安全时:有需要保护的接口在用 → 红;
// 明确没有(protected_in_use === false)→ 中性一行,不报警;字段缺失(老 daemon)按有算,不默认绿。
/** @param {any} guard */
export function guardLine(guard) {
  if (!guard || guard.enabled === false || !guard.source || guard.source === "off") return null
  const detail = typeof guard.detail === "string" ? guard.detail : ""
  if (guard.safe !== true) {
    if (guard.protected_in_use === false) return { state: "idle", text: "当前没有用到需要保护的接口", detail }
    const first = Array.isArray(guard.providers) ? guard.providers.find(/** @param {any} p */ p => p && p.protected) : null
    const label = first && typeof first.label === "string" && first.label ? first.label : "Claude"
    return { state: "down", text: `⚠ 网络未受保护：用到 ${label} 等的调用暂停`, detail }
  }
  if (guard.source === "bx") return { state: "ok", text: "网络已保护", detail }
  return { state: "ok", text: "网络守护 · 探测可达", detail }
}

export function escapeHtml(/** @type {unknown} */ value) {
  return String(value).replace(/[&<>"']/g, ch => /** @type {string} */ (/** @type {Record<string, string>} */ ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#039;",
  })[ch]))
}

/** All installed executors and an already configured API can satisfy setup. */
/** @param {DoctorReportLike} report */
export function hasUsableProvider(report) {
  return !!(report?.checks?.provider?.ok || ['claude','codex','cursor','gemini','agy'].some(id => report?.checks?.[id]?.ok))
}
/** @param {DoctorReportLike} report @param {string | undefined} id */
export function providerReady(report, id) {
  return !!(report?.checks?.[/** @type {string} */ (id)]?.ok || (report?.checks?.provider?.provider === id && report.checks.provider.ok))
}

// ─── dashboard / mode-routing helpers ─────────────────────────────────

// 手不用在本机绑微信。服务装好就进主界面，免得向导去取二维码。
/** @param {DoctorReportLike} report */
export function isInstalledHand(report) {
  return !!report.hand && !!report.checks.service?.installed
}

// Boot routing: dashboard once everything is set up — provider OK, an
// account is bound, AND the service is installed. Wizard otherwise,
// parked at the first unfinished step so power users don't redo work.
//
// Critically, a user who finished `bind WeChat` but had `install service`
// fail (e.g. Windows schtasks access-denied) lands BACK in the wizard at
// the service step instead of being silently dropped on a dashboard with
// a stopped daemon and no obvious way forward.
/** @param {DoctorReportLike} report */
export function initialMode(report) {
  if (isInstalledHand(report)) return { mode: "dashboard" }
  const hasAccount = report.checks.accounts.count > 0
  const serviceInstalled = !!report.checks.service?.installed
  if (hasAccount && report.checks.provider.ok && serviceInstalled) return { mode: "dashboard" }
  // bun/git only block routing in source mode; in compiled-bundle the
  // sidecar is self-contained, so a user without system bun on their
  // Windows machine should NOT get parked on the env-check screen — they
  // should land where the actual missing piece is (provider / wechat /
  // service).
  if (report.runtime !== "compiled-bundle" && (!report.checks.bun.ok || !report.checks.git.ok)) {
    return { mode: "wizard", step: "doctor" }
  }
  if (!hasUsableProvider(report)) return { mode: "wizard", step: "doctor" }
  if (!hasAccount) return { mode: "wizard", step: report.checks.provider.ok && !['claude','codex','cursor','gemini'].includes(report.checks.provider.provider) ? 'wechat' : 'provider' }
  if (!report.checks.provider.ok) return { mode: "wizard", step: "provider" }
  return { mode: "wizard", step: "service" }
}

// After a QR scan confirms, decide where the 继续 button should land.
// If this machine is ALREADY fully set up (background service installed +
// provider ready), there's nothing to do on the "后台服务" step — go straight
// to the dashboard. Otherwise show the service-install step. This mirrors
// initialMode's "everything installed → dashboard" rule, extended to the
// re-scan path (a returning user who re-scans on an already-configured
// machine shouldn't be parked on the install screen again).
/** @param {DoctorReportLike} report */
export function afterScanTarget(report) {
  const installed = !!report?.checks?.service?.installed
  const providerOk = !!report?.checks?.provider?.ok
  return installed && providerOk ? "dashboard" : "service"
}

// Determine the dashboard "restart daemon" button's mode + label given the
// service+daemon state. The pre-existing button blindly invoked
// `service stop` + `service start`, which fails noisily when no service unit
// is registered (systemctl: Unit not found, launchctl: Could not find domain).
// Now we surface three branches:
//   action="restart"      — service installed → safe to stop+start
//   action="install"      — service missing → button label points at wizard
//                           step "service"; clicking should navigate, not
//                           shell out to a broken command
//   action="install" + label="先停掉前台 daemon" — daemon is alive but no
//                           service is registered (foreground source-mode
//                           daemon). Restart would either no-op (no unit)
//                           or, post-install, collide with the PID lock.
/** @param {DaemonLike | null | undefined} daemon @param {ServiceLike | null | undefined} service */
export function restartButtonState(daemon, service) {
  const installed = !!(service && service.installed)
  if (installed) {
    return { action: "restart", label: "重启 CC", helper: null }
  }
  if (daemon && daemon.alive) {
    return {
      action: "install",
      label: "去安装服务",
      helper: `CC 正在前台运行（pid ${daemon.pid}）。装好后台服务后，就能在这里启动或停止 CC。`,
    }
  }
  return { action: "install", label: "去设置向导", helper: "尚未安装为后台服务；点这里走完设置向导。" }
}

/**
 * Analyse the current system state and return the recovery action that the
 * overview's single reconnect surface should execute.
 *
 * Priority order (first matching rule wins):
 *  8 — win pid-unchanged  only after a known restart attempt on win32
 *  7 — frontend stuck     lastError non-null AND healthOk=true
 *  3 — service not installed
 *  1 — daemon dead + service installed + pid ≠ null (crashed/OOM)
 *  2 — daemon dead + service installed + pid = null (never started)
 *  4 — provider hard-missing  ONLY when daemon.alive=true
 *  5 — accounts empty or expired
 *  6 — allowlist empty
 *  0 — all green (auto-dismiss, no card)
 *
 * See docs/plans/dashboard-reconnect-diagnose.md — Step 1.
 *
 * @param {{
 *   report: DoctorReportLike,
 *   healthOk: boolean | null,   // null = health-probe not yet wired (Step 1 stub); code 7 never fires
 *   lastError: unknown | null,
 *   lastRestart?: { pidUnchanged: boolean } | null,
 *   platform?: string,
 *   daemonVersion?: { running: { cli: string|null, head?: string|null, boot_at?: string } | null, expected: string | null } | null,
 * }} input
 * @returns {{
 *   code: 0|1|2|3|4|5|6|7|8|9,
 *   title: string,
 *   hint: string,
 *   primary: { label: string, action: object },
 *   secondary?: { label: string, action: object },
 * }}
 */
export function diagnose({ report, healthOk, lastError, lastRestart = null, platform = 'linux', daemonVersion = null }) {
  const daemon = report.checks.daemon
  const service = report.checks.service
  const accounts = report.checks.accounts
  const access = report.checks.access
  const providerName = report.checks.provider?.provider ?? 'claude'
  const providerCheck = report.checks[providerName]
  const expiredBots = report.expiredBots ?? []

  // ── 8: win32 pid-unchanged after a restart attempt ─────────────────
  // Only fire if we actually attempted a restart AND the pid stayed the same
  // (symptom: service start succeeded but the process token didn't change —
  // usually a Windows UAC / permissions issue preventing the old process from
  // dying). Requires an explicit lastRestart record so we don't misfire on
  // first load.
  if (lastRestart?.pidUnchanged === true && platform === 'win32') {
    return {
      code: 8,
      title: "Windows 权限不够",
      hint: "上一次重启后进程 pid 没变，服务可能没有足够权限替换旧进程。",
      primary: { label: "以管理员身份运行", action: { kind: 'show-platform-hint', platform: 'win32' } },
    }
  }

  // ── 7: frontend stuck (dashboard poll error, but daemon itself is fine) ──
  // lastError means the doctor-poller threw, yet healthOk=true means /v1/health
  // responds — so the daemon is alive and the bug is in our frontend poll loop.
  if (lastError != null && healthOk === true) {
    return {
      code: 7,
      title: "页面没能更新",
      hint: "CC 还在运行。重新打开 Tendhearth CC，再看看页面有没有更新。",
      primary: { label: "重新打开 Tendhearth CC", action: { kind: 'restart-dashboard' } },
    }
  }

  // ── daemon-state branch (3 / 1 / 2) ──────────────────────────────────
  if (!service?.installed) {
    // ── 3: service not installed ────────────────────────────────────
    return {
      code: 3,
      title: "后台服务没安装",
      hint: "装好后台服务后，CC 才能随系统启动。",
      primary: { label: "去向导安装服务", action: { kind: 'route-to-wizard', step: 'service' } },
    }
  }

  if (!daemon.alive) {
    if (daemon.pid !== null) {
      // ── 1: daemon dead + pid ≠ null (crashed / OOM) ─────────────
      return {
        code: 1,
        title: "后台服务挂了",
        hint: "CC 意外退出了。日志里可能有线索，例如内存不足、程序崩溃或留下的 pid 文件。",
        primary: { label: "一键重启后台", action: { kind: 'run-restart-sequence' } },
        secondary: { label: "查看日志", action: { kind: 'open-logs' } },
      }
    } else {
      // ── 2: daemon dead + pid = null (never started after install) ─
      return {
        code: 2,
        title: "后台服务从没启动过",
        hint: "服务已安装但尚未启动，或启动后立刻退出。",
        primary: { label: "启动后台服务", action: { kind: 'run-restart-sequence' } },
        secondary: { label: "查看日志", action: { kind: 'open-logs' } },
      }
    }
  }

  // ── 4: provider hard-missing (only checked when daemon.alive=true) ─────
  // Follow the active provider name to its per-provider check row — the
  // aggregate `provider` check carries severity only when the binary is
  // absent; the per-provider row (claude/codex/cursor) is the canonical
  // severity source per the plan spec.
  if (providerCheck?.severity === 'hard') {
    const fix = providerCheck.fix ?? {}
    const name = executorName(providerName)
    return {
      code: 4,
      title: "AI 工具缺失",
      hint: `${name === providerName ? "选中的这家 AI 服务" : name} 现在用不了。CC 已启动，但暂时无法回复。`,
      primary: {
        label: "查看修复方法",
        action: { kind: 'show-fix', ...(fix.command ? { command: fix.command } : {}), ...(fix.link ? { link: fix.link } : {}) },
      },
      secondary: { label: "换一家 AI 服务", action: { kind: 'route-to-settings', section: 'provider' } },
    }
  }

  // ── 6: allowlist empty ─────────────────────────────────────────────────
  // Checked before code 5 (accounts): if the user has no allowlist entries,
  // pointing them at WeChat re-bind is premature — they have no users to talk
  // to even after binding. Surface the access config first.
  if (access.allowFromCount === 0) {
    return {
      code: 6,
      title: "白名单是空的",
      hint: "有绑定账号但没有任何用户在白名单，没人能用 bot。",
      primary: { label: "去设置允许列表", action: { kind: 'route-to-settings', section: 'access' } },
    }
  }

  // ── 5: accounts empty or all expired ──────────────────────────────────
  if (accounts.count === 0) {
    return {
      code: 5,
      title: "没有绑定微信账号",
      hint: "还没绑定微信账号，扫码后才能收发消息。",
      primary: { label: "去扫码绑定", action: { kind: 'route-to-wizard', step: 'wechat' } },
    }
  }
  if (expiredBots.length > 0) {
    return {
      code: 5,
      title: "微信账号已过期",
      hint: "账号过期，bot 无法收发消息，重新扫码可恢复。",
      primary: { label: "重新扫码", action: { kind: 'route-to-wizard', step: 'wechat' } },
    }
  }

  // ── 9: daemon alive but still the previous build ──────────────────────
  // 桌面更新器换入新 .app 后旧后台不会被杀(见 docs/cc-workbench.md 修订记录 09-16);
  // 后台空闲时会自行换代,但主人点「重连」多半就是在等它 —— 直说,并给一键重启。
  const runningCli = daemonVersion?.running?.cli ?? null
  if (daemonVersion?.expected && runningCli && runningCli !== daemonVersion.expected) {
    return {
      code: 9,
      title: "后台还是旧版",
      hint: `后台跑的是 ${runningCli}，桌面已是 ${daemonVersion.expected}。后台空闲时会自行重启换代；也可以现在重启。`,
      primary: { label: "现在重启后台", action: { kind: 'run-restart-sequence' } },
    }
  }

  // ── 0: all green ───────────────────────────────────────────────────────
  return {
    code: 0,
    title: "页面还没刷新",
    hint: "CC 运行正常，无需操作。",
    primary: { label: "好的", action: { kind: 'auto-dismiss' } },
  }
}

// Connection verdict for the overview hero. Three honest states:
//   connected   — this machine holds the live WeChat connection
//   recovering  — transient: daemon down / not yet polling (auto-recovers)
//   taken_over  — terminal: another device rebound the bot (errcode=-14);
//                 needs a re-scan to reclaim, does NOT self-heal.
// Inputs come from the doctor report + the last probe result (if any).
/** @param {{ daemonAlive?: boolean, accountCount: number, expiredCount?: number, lastProbe?: { state?: string } | null }} input */
export function dashboardHero({ daemonAlive, accountCount, expiredCount = 0, lastProbe = null }) {
  if (lastProbe?.state === 'taken_over' || expiredCount > 0) {
    return { state: 'taken_over', tone: 'warn', headline: '本机未连接', meta: '连接在其他设备 · 重新扫码可接管' }
  }
  if (lastProbe?.state === 'connected' || (daemonAlive && accountCount > 0)) {
    return { state: 'connected', tone: 'ok', headline: '微信已连接', meta: '这台电脑在替 CC 收发微信' }
  }
  return {
    state: 'recovering',
    tone: 'warn',
    headline: 'CC 暂时失去连接',
    meta: '可能暂时无法接收微信消息',
  }
}

// Choose post-account-delete confirmation copy. When the service is not
// installed there's no daemon-managed restart to suggest — direct the user
// to wizard step instead. Mirrors restartButtonState's branching.
/** @param {string} name @param {ServiceLike | null | undefined} service */
export function deleteAccountConfirmCopy(name, service) {
  const installed = !!(service && service.installed)
  if (installed) return `已删除 ${name} · 重启 CC 生效`
  return `已删除 ${name} · 去设置向导启动后台服务以生效`
}

// Each row for the dashboard accounts table. Resolve a friendly display
// name through user_names.json (keyed by the wechat userId that owns the
// scan); fall back to the short bot id (directory name minus -im-bot).
// expiredBots — list of {botId, firstSeenExpiredAt} from the SQLite
// session_state table (via the doctor report) drives the badge. Account
// rows for which there is no expired entry are
// shown as `active` (we don't have a positive heartbeat from ilink — only
// the errcode=-14 negative signal).
// admins — list of wechat userIds from access.json admins[]. Rows whose
// userId is in admins[] get isAdmin:true and sort to the front of the list
// (stable within each group, so relative order of non-admin rows is preserved).
/**
 * @param {any} items doctor 的 `checks.accounts.items`(放宽成 any:返回行的形状由这里推出,调用方按需取字段)
 * @param {Record<string, string>} [userNames]
 * @param {DoctorOutput['expiredBots']} [expiredBots]
 * @param {string[]} [admins]
 * @param {number} [now]
 */
export function accountRows(items, userNames = {}, expiredBots = [], admins = [], now = Date.now()) {
  /** @type {Record<string, { botId: string, firstSeenExpiredAt: string }>} */
  const expiredById = Object.create(null)
  for (const b of expiredBots) expiredById[b.botId] = b
  const rows = items.map(/** @param {any} item */ item => {
    const friendly = userNames[item.userId]
    const shortId = (item.id || "").replace(/-im-bot$/, "")
    const expired = expiredById[item.id]
    const badge = expired
      ? { tone: "warn", label: `已过期 · ${formatRelativeTime(expired.firstSeenExpiredAt, now)}` }
      : { tone: "ok", label: "active" }
    return {
      name: friendly || shortId || item.id,
      id: item.id,
      userId: item.userId,
      isAdmin: Array.isArray(admins) && admins.includes(item.userId),
      badge,
      expired: !!expired,
    }
  })
  // Stable sort: admin rows first, then non-admin rows in original order.
  return rows.sort(/** @param {any} a @param {any} b */ (a, b) => (b.isAdmin ? 1 : 0) - (a.isAdmin ? 1 : 0))
}

// Map a Mode discriminated-union (RFC 03) to a short user-facing badge.
// label   — Chinese display text (matches /chat、/both、/cc 用语)
// detail  — secondary line (e.g. "claude" for solo, "codex+cc" for chatroom)
// tone    — CSS class hint: "solo" | "parallel" | "primary" | "chatroom"
//
// Defensive against partial/legacy shapes — older conversations.json
// entries written before P2 may have mode={kind:'solo'} without a
// provider field. Falls back to "—".
/** @param {any} mode RFC 03 的 Mode(老数据可能缺字段) */
export function modeBadge(mode) {
  if (!mode || typeof mode !== "object") return { label: "—", detail: "", tone: "solo" }
  if (mode.kind === "solo") {
    return { label: "Solo", detail: mode.provider || "—", tone: "solo" }
  }
  if (mode.kind === "parallel") {
    const peers = Array.isArray(mode.providers) && mode.providers.length > 0 ? mode.providers.join(" + ") : "—"
    return { label: "Parallel", detail: peers, tone: "parallel" }
  }
  if (mode.kind === "primary_tool") {
    const primary = mode.primary || "—"
    const secondary = mode.secondary || "—"
    return { label: "Primary", detail: `${primary} (tool: ${secondary})`, tone: "primary" }
  }
  if (mode.kind === "chatroom") {
    const a = mode.providers?.[0] || "—"
    const b = mode.providers?.[1] || "—"
    return { label: "Chatroom", detail: `${a} ↔ ${b}`, tone: "chatroom" }
  }
  return { label: mode.kind || "—", detail: "", tone: "solo" }
}

// View-model for the dashboard's per-chat mode table.
// items — output of `wechat-cc conversations list --json`'s `conversations`
//   envelope. PR5 (Task 22) added user_id/account_id alongside user_name
//   sourced from conversationStore.getIdentity; the table renders those
//   as primary columns so chatId can drop to a row tooltip.
// Returns an array sorted by `tone` then chat_id (deterministic for tests).
/** @param {unknown} items */
export function conversationRows(items) {
  if (!Array.isArray(items)) return []
  return items.map(/** @param {any} it */ it => {
    const badge = modeBadge(it.mode)
    return {
      chatId: it.chat_id,
      name: it.user_name || it.chat_id,
      userId: it.user_id ?? null,
      accountId: it.account_id ?? null,
      userName: it.user_name ?? null,
      badge,
    }
  }).sort((a, b) => {
    if (a.badge.tone !== b.badge.tone) return a.badge.tone.localeCompare(b.badge.tone)
    return a.chatId.localeCompare(b.chatId)
  })
}

/** @param {string} iso @param {number} [now] */
export function formatRelativeTime(iso, now = Date.now()) {
  const t = Date.parse(iso)
  if (!Number.isFinite(t)) return ""
  const diff = Math.max(0, now - t)
  const sec = Math.floor(diff / 1000)
  if (sec < 60) return "刚刚"
  const min = Math.floor(sec / 60)
  if (min < 60) return `${min} 分钟前`
  const hr = Math.floor(min / 60)
  if (hr < 24) return `${hr} 小时前`
  const day = Math.floor(hr / 24)
  return `${day} 天前`
}

// ─── update card view-models ──────────────────────────────────────────

// Single source of truth for how each `UpdateReason` (from update.ts) renders
// in the GUI. Adding a new reason: add one row here. Both `updateProbeLine`
// and `updateApplyLine` consult this table — they only diverge in the
// framing word (检查失败 / 升级被拒 / 升级失败) which is derived from the
// row's `severity`.
//
// Tone legend on the rendered card:
//   "ok"   — up to date / success (only emitted by happy-path branches, not
//            from this table)
//   "info" — update available, primary action
//   "warn" — soft-reject: applyUpdate refused, but the user can fix it
//            (dirty tree, diverged commits)
//   "bad"  — hard failure: something broke (fetch, pull, install, stop)
//   "hide" — desktop bundle, no git repo nearby — suppress the whole card.
//            User updates by re-downloading from GitHub Releases.
//
// `body(details)` reads optional structured details from the result; static
// strings are wrapped in a constant arrow to keep the row shape uniform.
/** @typedef {{ dirtyFiles?: string[], stderr?: string } | null | undefined} UpdateReasonDetails */
/** @type {Record<string, { severity: string, label: string, body: (details?: UpdateReasonDetails) => string }>} */
export const UPDATE_REASON_COPY = {
  not_a_git_repo: {
    severity: "hide",
    label: "",
    body: () => "",
  },
  dirty_tree: {
    severity: "warn",
    label: "本地有未提交修改",
    body: (details) => {
      const files = details?.dirtyFiles || []
      if (!files.length) return "先 commit/stash/discard 再试。"
      const head = files.slice(0, 4).join("、")
      return `未提交：${head}${files.length > 4 ? ` 等 ${files.length} 个` : ""}`
    },
  },
  diverged: {
    severity: "warn",
    label: "本地领先 origin",
    body: () => "push 你的本地 commit，或 reset 后再升级。",
  },
  detached_head: {
    severity: "bad",
    label: "HEAD 游离",
    body: () => "checkout 一个分支（通常 master）再试。",
  },
  daemon_running_not_service: {
    severity: "bad",
    label: "CC 正在前台运行",
    body: () => "你正在前台跑 wechat-cc run？先 Ctrl+C 停掉再升级。",
  },
  fetch_failed: {
    severity: "bad",
    label: "git fetch 失败",
    body: (details) => details?.stderr || "网络问题或 git 不可用。",
  },
  pull_conflict: {
    severity: "bad",
    label: "git pull 冲突",
    body: (details) => details?.stderr || "ff-only 失败；手动 git pull 看看。",
  },
  bun_missing: {
    severity: "bad",
    label: "找不到 bun",
    body: () => "lockfile 已变，但 PATH 上没有 bun；安装 Bun 后再试。",
  },
  install_failed: {
    severity: "bad",
    label: "bun install 失败",
    body: (details) => details?.stderr || "终端跑 bun install --frozen-lockfile 看具体错误。",
  },
  service_stop_failed: {
    severity: "bad",
    label: "无法停止 service",
    body: (details) => details?.stderr || "service.stop 抛错；先手动停服务。",
  },
}

// Frame a copy entry as a probe-mode line. Probe overlays a couple of
// reasons with copy that's tighter than the apply phrasing (网络/git 不可用
// rather than "检查失败 · git fetch 失败"); everything else falls through
// the generic header `检查失败 · <label>`.
/** @param {string} reason @param {string | undefined} fallbackMessage @param {UpdateReasonDetails} details */
function frameProbe(reason, fallbackMessage, details) {
  const row = UPDATE_REASON_COPY[reason]
  if (!row) return { tone: "bad", headline: "检查失败", body: fallbackMessage || reason || "未知错误" }
  if (row.severity === "hide") return { tone: "hide", headline: "", body: "" }
  if (reason === "fetch_failed") return { tone: "bad", headline: "检查失败", body: "网络问题或 git 不可用" }
  if (reason === "detached_head") return { tone: "bad", headline: "检查失败", body: "HEAD 游离，请 checkout 一个分支后重试" }
  return { tone: row.severity, headline: row.label ? `检查失败 · ${row.label}` : "检查失败", body: row.body(details) }
}

// Frame a copy entry as an apply-mode line. `severity:'warn'` reasons are
// soft-rejects (升级被拒); `severity:'bad'` are hard failures (升级失败).
/** @param {string} reason @param {string | undefined} fallbackMessage @param {UpdateReasonDetails} details */
function frameApply(reason, fallbackMessage, details) {
  const row = UPDATE_REASON_COPY[reason]
  if (!row) return { tone: "bad", headline: "升级失败", body: fallbackMessage || reason || "未知错误" }
  if (row.severity === "hide") return { tone: "hide", headline: "", body: "" }
  const verb = row.severity === "warn" ? "升级被拒" : "升级失败"
  return { tone: row.severity, headline: row.label ? `${verb} · ${row.label}` : verb, body: row.body(details) }
}

// Map an UpdateProbe (output of `wechat-cc update --check --json`) to a
// {tone, headline, body} card render. Probe failures route through
// `frameProbe`; happy-path probe.dirty / diverged / updateAvailable cases
// stay inline because they read probe.* fields directly (not result.reason).
/** @param {any} probe */
export function updateProbeLine(probe) {
  if (!probe || typeof probe !== "object") {
    return { tone: "warn", headline: "未检查", body: "点检查更新" }
  }
  if (!probe.ok) return frameProbe(probe.reason, probe.message, probe.details)
  const sha = (probe.currentCommit || "").slice(0, 7) || "—"
  if (probe.dirty) {
    const n = (probe.dirtyFiles || []).length
    return { tone: "warn", headline: `本地有未提交修改 · ${sha}`, body: `${n} 个文件未提交，升级会被拒；先 commit/stash/discard 再试。` }
  }
  if ((probe.aheadOfRemote ?? 0) > 0) {
    return { tone: "warn", headline: `本地领先 origin ${probe.aheadOfRemote} commit · ${sha}`, body: "升级会被拒（diverged）；push 或 reset 后再试。" }
  }
  if (probe.updateAvailable) {
    const lock = probe.lockfileWillChange ? "（含依赖更新）" : ""
    return { tone: "info", headline: `有新版本 · ${probe.behind} commits${lock}`, body: `${sha} → ${(probe.latestCommit || "").slice(0, 7)}` }
  }
  return { tone: "ok", headline: `已是最新 · ${sha}`, body: "无需升级。" }
}

// Map an UpdateResult (apply mode) to a {tone, headline, body}. Success
// branches (ok=true) build their own copy from fromCommit/toCommit/
// daemonAction; rejection branches delegate to `frameApply`.
/** @param {any} result */
export function updateApplyLine(result) {
  if (!result || typeof result !== "object") {
    return { tone: "bad", headline: "升级失败", body: "未收到结果" }
  }
  if (result.ok) {
    const from = (result.fromCommit || "").slice(0, 7)
    const to = (result.toCommit || "").slice(0, 7)
    if (result.daemonAction === "restarted") {
      const lock = result.lockfileChanged ? "，依赖已重装" : ""
      return { tone: "ok", headline: `升级成功 · ${from} → ${to}`, body: `CC 已重启${lock}。` }
    }
    if (result.daemonAction === "restart_failed") {
      return { tone: "warn", headline: `升级成功但 CC 没能重启 · ${from} → ${to}`, body: "请到「设置向导 → 后台」手动重启服务。" }
    }
    return { tone: "ok", headline: `升级成功 · ${from} → ${to}`, body: "CC 升级前没在运行，所以没有重启。" }
  }
  return frameApply(result.reason, result.message, result.details)
}


/**
 * 按钮上的「再点一次确认」—— 替代原生 confirm()。桌面 app 的 webview(wry / WKWebView)没实现 JS 对话框:
 * confirm() 直接返回 false、alert() 什么也不显示,浏览器里测得过、真 app 里静默失灵(2026-10-05 检查)。
 * 第一下:按钮换成 prompt 文字、3 秒内再点才算数,返回 false;第二下返回 true 并还原。
 * @param {HTMLElement|null|undefined} btn @param {string} prompt @returns {boolean}
 */
export function armConfirm(btn, prompt) {
  if (!btn) return false
  const el = /** @type {HTMLElement & { _armed?: ReturnType<typeof setTimeout>, _label?: string }} */ (btn)
  if (el._armed) {
    clearTimeout(el._armed); el._armed = undefined
    if (el._label !== undefined) el.textContent = el._label
    el.classList.remove("is-armed")
    return true
  }
  el._label = el.textContent ?? ""
  el.textContent = prompt
  el.classList.add("is-armed")
  el._armed = setTimeout(() => { el._armed = undefined; if (el._label !== undefined) el.textContent = el._label; el.classList.remove("is-armed") }, 3000)
  return false
}

/** 轻量提示条 — 替代原生 alert()(突兀且措辞偏技术;而且桌面 webview 里 alert() 根本不显示,见 armConfirm)。 @param {string} msg @param {'decision'} [kind] */
export function showToast(msg, kind) {
  let el = document.getElementById("app-toast")
  if (!el) {
    el = document.createElement("div")
    el.id = "app-toast"
    el.setAttribute("role", "status")
    document.body.appendChild(el)
  }
  el.textContent = msg
  if (kind) el.dataset.kind = kind
  else delete el.dataset.kind
  el.hidden = false
  el.classList.add("show")
  clearTimeout(/** @type {{ _t?: ReturnType<typeof setTimeout> }} */ (el)._t)
  ;/** @type {{ _t?: ReturnType<typeof setTimeout> }} */ (el)._t = setTimeout(() => el.classList.remove("show"), 2600)
}

/** The receipt belongs to the page where the owner made the decision. */
export function dismissDecisionToast() {
  const el = document.getElementById('app-toast')
  if (el?.dataset.kind !== 'decision') return
  el.hidden = true
  el.classList.remove('show')
}
