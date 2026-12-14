// @ts-check
/// <reference lib="dom" />

// Settings drawer — slides in from the right; contains 后台服务 +
// 行为 + 项目管理 sections. Toggles in here previously lived in the
// wizard step 4. CSS uses .is-open (not the [hidden] attribute) because
// the global [hidden] { display: none !important } would defeat
// the transition.

import { escapeHtml } from "../view.js"
import { readFavorites, toggleFavorite, deleteProjectByAlias } from "./sessions.js"
import { icon } from "./icons.js"
import { V1, v1 } from "../daemon-client.js"
import { daemonErrorText } from "../daemon-errors.js"

let listenersAttached = false
/** @type {{ invokeWorkbenchApi: (method: 'GET'|'POST', path: string, body?: Record<string, unknown>) => Promise<unknown> }|null} */
let projectsDeps = null
/** @type {(() => void)|null} */
let onDrawerOpen = null
/** @type {(() => HTMLElement|null)|null} */
let connectionChecksReturn = null
// Two-step inline delete confirm — alias armed on first click, committed on
// second click within 3s (no native confirm() popups, per design language).
/** @type {string|null} */
let pendingDeleteAlias = null
/** @type {ReturnType<typeof setTimeout>|null} */
let pendingDeleteTimer = null

export function openSettingsDrawer() {
  const drawer = document.getElementById("settings-drawer")
  if (!drawer) return
  drawer.classList.add("is-open")
  // Refresh the 项目管理 list each open so favorites / new projects show.
  if (projectsDeps) loadProjectsAdmin(projectsDeps).catch(err => console.error("projects admin load failed", err))
  // 网络守护那一行每次打开都重读(装没装 bx / 开没开决定它显不显示)。
  if (onDrawerOpen) onDrawerOpen()
}

/** @param {() => HTMLElement|null} returnToTask */
export function openSettingsConnectionChecks(returnToTask) {
  const checks = document.getElementById("settings-connection-checks")
  if (!(checks instanceof HTMLDetailsElement)) return
  openSettingsDrawer()
  checks.open = true
  connectionChecksReturn = returnToTask
  checks.querySelector("summary")?.focus()
}

/**
 * @typedef {{ alias: string, last_used_at: string, summary?: string|null }} ProjectEntry
 */

/**
 * Render the 项目管理 list — one row per project with a favorite-star toggle
 * and a two-step delete button. Reuses sessions.js's favorites + delete.
 * @param {{ invokeWorkbenchApi: (method: 'GET'|'POST', path: string, body?: Record<string, unknown>) => Promise<unknown> }} deps
 */
async function loadProjectsAdmin(deps) {
  const list = document.getElementById("projects-admin-list")
  if (!list) return
  try {
    const resp = /** @type {any} */ (await v1(deps.invokeWorkbenchApi, V1.sessions.projects))
    /** @type {ProjectEntry[]} */
    const projects = (resp && resp.projects) || []
    if (projects.length === 0) {
      list.innerHTML = `<p class="empty-state">还没有项目会话。</p>`
      return
    }
    const favorites = readFavorites()
    // Favorites first, then by recency.
    projects.sort((a, b) => {
      const fa = favorites.has(a.alias) ? 0 : 1
      const fb = favorites.has(b.alias) ? 0 : 1
      if (fa !== fb) return fa - fb
      return a.last_used_at < b.last_used_at ? 1 : -1
    })
    list.innerHTML = projects.map(p => projectAdminRow(p, favorites.has(p.alias))).join("")
  } catch (err) {
    list.innerHTML = `<p class="empty-state">读取失败：${escapeHtml(daemonErrorText(err))}</p>`
  }
}

/** @param {ProjectEntry} p @param {boolean} isFav */
function projectAdminRow(p, isFav) {
  const alias = escapeHtml(p.alias)
  const armed = pendingDeleteAlias === p.alias
  return `<div class="project-admin-row${isFav ? " is-favorite" : ""}" data-alias="${alias}">
    <button class="project-admin-star" data-action="toggle-favorite" data-alias="${alias}" type="button" aria-label="${isFav ? "取消收藏" : "收藏"}" title="${isFav ? "取消收藏" : "收藏"}">${isFav ? "★" : "☆"}</button>
    <span class="project-admin-alias">${alias}</span>
    <button class="project-admin-del${armed ? " is-confirming" : ""}" data-action="delete-project" data-alias="${alias}" type="button" aria-label="删除">${armed ? "再点确认" : icon("delete-02", { size: 16 })}</button>
  </div>`
}

/**
 * Handle a click inside the 项目管理 list (delegated).
 * @param {{ invokeWorkbenchApi: (method: 'GET'|'POST', path: string, body?: Record<string, unknown>) => Promise<unknown> }} deps
 * @param {Event} ev
 */
async function handleProjectsAdminClick(deps, ev) {
  // NB: use Element (not HTMLElement) — clicks can land on the inline <svg>
  // icon inside the delete button, and SVG nodes are SVGElement, not
  // HTMLElement. closest() is defined on Element, so it climbs to the button.
  const target = ev.target instanceof Element ? ev.target : null
  if (!target) return
  const favBtn = target.closest("[data-action='toggle-favorite']")
  if (favBtn instanceof HTMLElement && favBtn.dataset.alias) {
    toggleFavorite(favBtn.dataset.alias)
    await loadProjectsAdmin(deps)
    return
  }
  const delBtn = target.closest("[data-action='delete-project']")
  if (delBtn instanceof HTMLElement && delBtn.dataset.alias) {
    const alias = delBtn.dataset.alias
    if (pendingDeleteAlias === alias) {
      // Confirm.
      if (pendingDeleteTimer !== null) clearTimeout(pendingDeleteTimer)
      pendingDeleteAlias = null
      pendingDeleteTimer = null
      try {
        await deleteProjectByAlias(deps, alias)
      } catch (err) {
        console.error("delete project failed", err)
      }
      await loadProjectsAdmin(deps)
      return
    }
    // Arm.
    pendingDeleteAlias = alias
    if (pendingDeleteTimer !== null) clearTimeout(pendingDeleteTimer)
    pendingDeleteTimer = setTimeout(() => {
      pendingDeleteAlias = null
      pendingDeleteTimer = null
      loadProjectsAdmin(deps).catch(() => {})
    }, 3000)
    await loadProjectsAdmin(deps)
  }
}

export function closeSettingsDrawer() {
  const drawer = document.getElementById("settings-drawer")
  if (!drawer) return
  const returnToTask = drawer.contains(document.activeElement) ? connectionChecksReturn : null
  connectionChecksReturn = null
  drawer.classList.remove("is-open")
  returnToTask?.()?.focus({ preventScroll: true })
}

/**
 * Attach drawer event handlers. Safe to call multiple times — only
 * the first call wires.
 *
 * @param {{ onToggleChange: (id: string, on: boolean) => void | boolean | Promise<void | boolean>, onOpen?: () => void, deps?: { invokeWorkbenchApi: (method: 'GET'|'POST', path: string, body?: Record<string, unknown>) => Promise<unknown> } }} opts
 */
export function wireSettingsDrawer(opts) {
  if (listenersAttached) return
  listenersAttached = true
  onDrawerOpen = opts.onOpen ?? null

  // Capture deps for the 项目管理 list (loaded lazily on drawer open).
  projectsDeps = opts.deps ?? null
  if (projectsDeps) {
    const d = projectsDeps
    document.getElementById("projects-admin-list")?.addEventListener("click", (ev) => {
      handleProjectsAdminClick(d, ev).catch(err => console.error("projects admin click failed", err))
    })
  }

  document.getElementById("settings-close")?.addEventListener("click", closeSettingsDrawer)
  document.getElementById("dash-stop-cancel")?.addEventListener("click", () => {
    const options = document.getElementById("dash-connection-options")
    if (options instanceof HTMLDetailsElement) options.open = false
  })

  // ESC closes drawer when open.
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return
    const drawer = document.getElementById("settings-drawer")
    if (drawer?.classList.contains("is-open")) {
      e.preventDefault()
      closeSettingsDrawer()
    }
  })

  // Outside-click closes drawer. The check excludes #settings-open
  // (otherwise opening the drawer immediately closes it).
  document.addEventListener("click", (e) => {
    const drawer = document.getElementById("settings-drawer")
    if (!drawer || !drawer.classList.contains("is-open")) return
    // A renewal/close action can replace its own DOM before this bubble phase.
    // The original event path still identifies the nested phone dialog.
    // 接入卡点选项会就地重画自己,target 已脱离文档,drawer.contains 判不出来——按原始路径判。
    const path = e.composedPath()
    if (path.includes(drawer)) return
    if (path.some(node => node instanceof HTMLElement && node.id === 'phone-settings-modal')) return
    const target = /** @type {HTMLElement | null} */ (e.target instanceof HTMLElement ? e.target : null)
    if (!target) return
    if (drawer.contains(target)) return
    if (target.closest("#settings-open, #provider-menu, #phone-settings-modal")) return
    closeSettingsDrawer()
  })

  // Toggle clicks inside the drawer — flip aria-pressed + .on, then
  // notify caller for persistence side effects. 持久化失败(onToggleChange
  // 返回 false / 抛错)就回滚开关,别让 UI 撒谎——和手机设置页同一姿态。
  document.querySelectorAll("#settings-drawer [data-toggle]").forEach((el) => {
    let feedbackGeneration = 0
    /** @type {ReturnType<typeof setTimeout>|null} */
    let savedTimer = null
    el.addEventListener("click", async () => {
      // 保存期间再点不重复提交(2026-09-29,取代 Codex #116 的一半);反馈写进 `<id>-feedback`(没有就不写)。
      if (el.getAttribute("aria-busy") === "true") return
      const generation = ++feedbackGeneration
      if (savedTimer !== null) clearTimeout(savedTimer)
      savedTimer = null
      el.setAttribute("aria-busy", "true")
      el.setAttribute("disabled", "")
      const feedback = document.getElementById(`${el.id}-feedback`)
      const say = (/** @type {string} */ text, /** @type {string} */ state) => {
        if (feedback) { feedback.textContent = text; feedback.dataset.state = state }
      }
      say("保存中…", "saving")
      const pressed = el.getAttribute("aria-pressed") === "true"
      const next = !pressed
      el.setAttribute("aria-pressed", String(next))
      el.classList.toggle("on", next)
      try {
        const ok = await opts.onToggleChange(el.id, next)
        if (ok === false) throw new Error("persist_failed")
        say("已保存", "saved")
        savedTimer = setTimeout(() => {
          if (generation !== feedbackGeneration || !feedback || document.getElementById(`${el.id}-feedback`) !== feedback) return
          feedback.textContent = ""
          delete feedback.dataset.state
          savedTimer = null
        }, 1600)
      } catch {
        el.setAttribute("aria-pressed", String(pressed))
        el.classList.toggle("on", pressed)
        say("没保存上,已恢复原来的设置", "error")
      } finally {
        el.removeAttribute("disabled")
        el.removeAttribute("aria-busy")
      }
    })
  })
}
