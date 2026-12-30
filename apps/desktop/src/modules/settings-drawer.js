// @ts-check
/// <reference lib="dom" />

// 设置面板 —— 居中,左边四个区(和 CC / 连接 / 偏好 / 账号),右边只显示选中那一区(2026-12-21 重排)。
// CSS uses .is-open (not the [hidden] attribute) because the global
// [hidden] { display: none !important } would defeat the transition.

let listenersAttached = false
/** @type {(() => void)|null} */
let onDrawerOpen = null
/** @type {(() => HTMLElement|null)|null} */
let connectionChecksReturn = null
/** @typedef {'cc'|'conn'|'pref'|'acct'} SettingsZone */
/** @type {SettingsZone[]} */
const ZONES = ["cc", "conn", "pref", "acct"]
/** @type {SettingsZone|null} */
let lastZone = null

/** 选中一个区:左栏标选中、右边只露这一区;记下来,下次打开还停这儿。 @param {SettingsZone} zone */
export function selectSettingsZone(zone) {
  // 四个区共用一个滚动容器:换区回到顶上,别停在上一区滚到的位置(评审 I6)。
  if (zone !== lastZone) {
    const body = document.getElementById("settings-drawer")?.querySelector(".drawer-body")
    if (body) body.scrollTop = 0
  }
  for (const z of ZONES) {
    const on = z === zone
    const tab = document.getElementById(`settings-tab-${z}`)
    tab?.setAttribute("aria-selected", String(on))
    tab?.setAttribute("tabindex", on ? "0" : "-1")
    document.getElementById(`settings-zone-${z}`)?.toggleAttribute("hidden", !on)
  }
  lastZone = zone
}

/** @param {SettingsZone} [zone] 深链指定的区;不给就停在上次的区(第一次是「和 CC」)。 */
export function openSettingsDrawer(zone) {
  const drawer = document.getElementById("settings-drawer")
  if (!drawer) return
  selectSettingsZone(zone ?? lastZone ?? "cc")
  drawer.classList.add("is-open")
  document.getElementById("settings-backdrop")?.removeAttribute("hidden")
  syncSettingsHints()
  // 网络守护那一行每次打开都重读(装没装 bx / 开没开决定它显不显示)。
  if (onDrawerOpen) onDrawerOpen()
}

/** @type {Record<'assignments'|'provider'|'access'|'guard', SettingsZone>} */
const TARGET_ZONE = { assignments: "cc", provider: "cc", access: "conn", guard: "pref" }

/**
 * 从别处带到设置里的某件事:停在它所在的区;换谁来做 / 找不到 AI 时先把那一行展开。
 * @param {'assignments'|'provider'|'access'|'guard'} target
 */
export function openSettingsAt(target) {
  const fold = document.getElementById(target === "assignments" ? "settings-assignments" : target === "provider" ? "settings-ai" : "")
  if (fold && "open" in fold) /** @type {HTMLDetailsElement} */ (fold).open = true
  openSettingsDrawer(TARGET_ZONE[target])
}

/** @param {() => HTMLElement|null} returnToTask */
export function openSettingsConnectionChecks(returnToTask) {
  const checks = document.getElementById("settings-connection-checks")
  if (!(checks instanceof HTMLDetailsElement)) return
  openSettingsDrawer("conn")
  checks.open = true
  connectionChecksReturn = returnToTask
  checks.querySelector("summary")?.focus()
}

/** 开关行的说明不显示,原文给行名当悬停文字(读屏仍走 aria-describedby)。说明会被改写(如小结),打开时重设一次。 */
export function syncSettingsHints() {
  const rows = document.getElementById("settings-drawer")?.querySelectorAll(".toggle-row") ?? []
  for (const row of rows) {
    const sub = row.querySelector(".sub")
    const label = row.querySelector(".settings-label")
    if (sub && label) label.setAttribute("title", (sub.textContent ?? "").replace(/\s+/g, " ").trim())
  }
}

/** 折起来的行右边显示一个值(AI 用哪家、几个使用者):`data-mirror="<id>"` 跟着那个元素的文字走。 */
function mirrorSettingsValues() {
  const targets = document.getElementById("settings-drawer")?.querySelectorAll("[data-mirror]") ?? []
  for (const target of targets) {
    const source = document.getElementById(target.getAttribute("data-mirror") ?? "")
    if (!source) continue
    const copy = () => { target.textContent = (source.textContent ?? "").trim() || "—" }
    copy()
    if (typeof MutationObserver === "function") new MutationObserver(copy).observe(source, { childList: true, characterData: true, subtree: true })
  }
}

export function closeSettingsDrawer() {
  const drawer = document.getElementById("settings-drawer")
  if (!drawer) return
  const returnToTask = drawer.contains(document.activeElement) ? connectionChecksReturn : null
  connectionChecksReturn = null
  drawer.classList.remove("is-open")
  document.getElementById("settings-backdrop")?.setAttribute("hidden", "")
  returnToTask?.()?.focus({ preventScroll: true })
}

/**
 * Attach drawer event handlers. Safe to call multiple times — only
 * the first call wires.
 *
 * @param {{ onToggleChange: (id: string, on: boolean) => void | boolean | Promise<void | boolean>, onOpen?: () => void }} opts
 */
export function wireSettingsDrawer(opts) {
  if (listenersAttached) return
  listenersAttached = true
  onDrawerOpen = opts.onOpen ?? null
  syncSettingsHints()
  mirrorSettingsValues()

  // 左栏:点一个区就切过去;上下键在区之间移动(到头绕回)。
  const rail = document.getElementById("settings-drawer")?.querySelector(".settings-rail")
  rail?.addEventListener("click", (e) => {
    const tab = e.target instanceof Element ? e.target.closest("[data-zone]") : null
    if (tab instanceof HTMLElement) selectSettingsZone(/** @type {SettingsZone} */ (tab.dataset.zone))
  })
  rail?.addEventListener("keydown", (e) => {
    const ke = /** @type {KeyboardEvent} */ (e)
    if (ke.key !== "ArrowDown" && ke.key !== "ArrowUp") return
    ke.preventDefault()
    const at = ZONES.indexOf(lastZone ?? "cc")
    const next = /** @type {SettingsZone} */ (ZONES[(at + (ke.key === "ArrowDown" ? 1 : ZONES.length - 1)) % ZONES.length])
    selectSettingsZone(next)
    document.getElementById(`settings-tab-${next}`)?.focus()
  })

  document.getElementById("settings-close")?.addEventListener("click", closeSettingsDrawer)
  // 遮罩接住面板外的点击:只关面板,不让底下的按钮跟着动(评审 I4)。
  document.getElementById("settings-backdrop")?.addEventListener("click", closeSettingsDrawer)
  // 状态自检的结果写在「和 CC → AI」里:点了就带过去(评审 I1)。
  document.getElementById("brain-selfcheck")?.addEventListener("click", () => openSettingsAt("provider"))
  // 从设置里点去了别的页面(加使用者、重新扫码进向导):面板别挡在新页面上(评审 I3)。
  const root = document.documentElement
  if (root && typeof MutationObserver === "function") {
    new MutationObserver(records => {
      // 只在模式真的换了时关(同值重设不算)。
      if (!records.some(r => r.oldValue !== root.getAttribute("data-mode"))) return
      if (document.getElementById("settings-drawer")?.classList.contains("is-open")) closeSettingsDrawer()
    }).observe(root, { attributes: true, attributeFilter: ["data-mode"], attributeOldValue: true })
  }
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
