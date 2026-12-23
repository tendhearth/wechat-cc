# 桌面设置重排 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把桌面右侧 380px、九块往下排的设置抽屉,改成居中面板:左边 4 个图标分区(和 CC / 连接 / 偏好 / 账号),右边只显示选中那一区,每行「图标 + 两到四个字 + 值或开关」,说明文字只在悬停和读屏里。

**Architecture:** 保留 `#settings-drawer` 这个元素和 `.is-open` 开关(main.js、守卫测试、Playwright 夹具都靠它),在里面加一条 `role=tablist` 的左栏和 4 个 `role=tabpanel` 区;现有控件(按钮 id、开关 id、模型菜单、账号挂载点)原样搬进各区,逻辑代码基本不动。分区切换和「记住上次停在哪」放进 `settings-drawer.js`。项目管理整块删掉。

**Tech Stack:** 原生 JS(`// @ts-check`)+ HTML + CSS;vitest(happy-dom)单元/守卫测试;Playwright(CI 的 desktop-e2e)。

**Spec:** `docs/superpowers/specs/2026-12-21-desktop-settings-design.md`

## Global Constraints

- 不加状态块,不挪现有连接状态的显示位置(它留在「连接」区)。
- 不少任何现在能做的事:重新连接、重新扫码、测试本机连接、状态自检、断开、换大脑/模型、对话模型、各服务默认模型、使用者列表、账号登录、会员激活/升级/移除、开机启动、自动同意、网络守护、小结、日历。
- 说明文字不显示;原文留作 `title`(悬停)和 `aria-describedby`(读屏)。
- 区名:`和 CC`、`连接`、`偏好`、`账号`。行名:`AI`、`谁能找 CC`、`微信`、`手机`、`连不上时`、`开机启动`、`自动同意`、`网络守护`、`小结`、`日历`、`账号`、`会员`、`关于`。
- 面板约 680×520 居中;视口宽 < 720px 时左栏变成顶上一排。
- 新样式写进 `apps/desktop/src/styles/settings-memory.css`:只用 `var(--th-*)`,不写十六进制色或 `rgb()`(该文件的守卫会查)。
- 图标只从 `apps/desktop/src/modules/icons.js` 取;缺的从 Iconify 的 hugeicons 集合补(只加用到的)。
- 删掉/放松的测试都要写进 PR 的 `## 删掉/放松的测试`。
- 浏览器测试不在本机跑:Playwright 走 CI 的 desktop-e2e,截图走 xgz-mini。

## Review Focus

1. 从别处「带到设置」的深链(主页能力行的「去设置」、换模型、连接检查、找不到 AI 时的恢复)打开面板时,停在对的区,目标控件可见 —— 不能停在别的区让人看不到。→ Task 4 测试。
2. 面板关着时上次停的区被记住;但深链要覆盖记住的区。→ Task 1 测试。
3. 开关保存失败回滚、保存中防重复点击 —— 搬家后照旧工作(现有 `settings-drawer.test.ts` 继续绿)。→ Task 1/2 跑现有测试。
4. 点面板外关闭:新左栏在面板里面,点它不能把面板关掉。→ Task 1 测试。
5. 窄窗口(< 720px)四个区仍然都点得到。→ Task 3 的 Playwright 用例。

---

### Task 1: 分区切换(settings-drawer.js)

**Files:**
- Modify: `apps/desktop/src/modules/settings-drawer.js`
- Modify: `apps/desktop/src/index.html`(`#settings-drawer` 里加左栏和 4 个区的空壳,把现有 `.drawer-section` 按下面 Task 2 的表先整块搬进对应区 —— 行的细化留给 Task 2)
- Test: `apps/desktop/src/modules/settings-zones.test.ts`(新,`// @vitest-environment happy-dom`,读真的 `index.html`,写法照 `modules/secondary-hierarchy.test.ts`)

**Interfaces:**
- Produces:
  - `export type SettingsZone = 'cc' | 'conn' | 'pref' | 'acct'`(JSDoc typedef)
  - `export function selectSettingsZone(zone: SettingsZone): void` —— 左栏 `[role=tab][data-zone]`:选中的 `aria-selected="true"`、`tabindex="0"`,其余 `false` / `-1`;`#settings-zone-<zone>` 去掉 `hidden`,其余三个加 `hidden`;记下 lastZone(模块变量,不落盘)。
  - `export function openSettingsDrawer(zone?: SettingsZone): void` —— 先 `selectSettingsZone(zone ?? lastZone ?? 'cc')`,其余照旧。
  - `openSettingsConnectionChecks(returnToTask)` 改为先 `openSettingsDrawer('conn')`。
- 标记约定(Task 2/3/4 用):左栏 `<nav class="settings-rail" role="tablist" aria-orientation="vertical" aria-label="设置分区">`,四个 `<button role="tab" id="settings-tab-<zone>" data-zone="<zone>" aria-controls="settings-zone-<zone>">`,里面 `<span data-hg-icon="…" aria-hidden="true"></span><span>区名</span>`;区是 `<section id="settings-zone-<zone>" class="settings-zone" role="tabpanel" aria-labelledby="settings-tab-<zone>">`,区内第一行 `<h3 class="settings-zone-title">区名</h3>`。左栏和区都放在 `.drawer-body` 外面那层新的 `<div class="settings-layout">` 里:`.settings-layout > .settings-rail + .drawer-body`,4 个区是 `.drawer-body` 的直接子元素。

- [ ] **Step 1: 写失败的测试**(`settings-zones.test.ts`,happy-dom 里载入 index.html 后 `wireSettingsDrawer({ onToggleChange: async () => true })`;每条用例前 `vi.resetModules()`)

```ts
it('第一次打开停在「和 CC」,之后记住上次停的区', async () => {
  const m = await import('./settings-drawer.js'); m.wireSettingsDrawer({ onToggleChange: async () => true })
  m.openSettingsDrawer()
  expect(visibleZones()).toEqual(['settings-zone-cc'])
  m.selectSettingsZone('pref'); m.closeSettingsDrawer(); m.openSettingsDrawer()
  expect(visibleZones()).toEqual(['settings-zone-pref'])
  expect(tab('pref').getAttribute('aria-selected')).toBe('true')
  expect(tab('cc').getAttribute('tabindex')).toBe('-1')
})
it('深链指定的区覆盖记住的区', async () => {
  /* selectSettingsZone('pref'); close; openSettingsDrawer('conn') ⇒ visibleZones() === ['settings-zone-conn'] */
})
it('左栏上下键换区并循环', async () => {
  /* 焦点在 #settings-tab-acct 上按 ArrowDown ⇒ 选中 cc 且 document.activeElement.id === 'settings-tab-cc';ArrowUp 从 cc ⇒ acct */
})
it('点左栏不会把面板关掉', async () => {
  /* open;tab('conn').click() ⇒ drawer 仍有 is-open,visibleZones() === ['settings-zone-conn'] */
})
it('连接检查深链切到「连接」并展开「连不上时」', async () => {
  /* openSettingsConnectionChecks(() => null) ⇒ visibleZones() === ['settings-zone-conn'],#settings-connection-checks.open === true */
})
```
`visibleZones = () => [...document.querySelectorAll('.settings-zone')].filter(z => !z.hasAttribute('hidden')).map(z => z.id)`;`tab = z => document.getElementById('settings-tab-' + z)!`。

- [ ] **Step 2: 跑,确认失败**

Run: `bunx vitest run apps/desktop/src/modules/settings-zones.test.ts`
Expected: FAIL(`selectSettingsZone` 不存在 / 找不到 `.settings-zone`)

- [ ] **Step 3: 实现** —— index.html 加左栏和 4 个区壳,现有 section 整块搬进:`cc` ← 「CC 用什么」「谁能找 CC」;`conn` ← 「微信」「手机」;`pref` ← 「偏好」「实验」(实验照旧 hidden);`acct` ← `#account-setting`、「Pro 会员」。「项目管理」整块删掉。settings-drawer.js:加 `selectSettingsZone`、`openSettingsDrawer(zone)`、左栏 click 和 ArrowUp/ArrowDown(`keydown` 挂在 `.settings-rail` 上);删 `loadProjectsAdmin`、`handleProjectsAdminClick`、`projectsDeps`、`pendingDelete*` 和对应 import;`wireSettingsDrawer` 的 `deps` 参数删掉。`sessions.js` 里 `readFavorites` / `toggleFavorite` / `deleteProjectByAlias` 若再无其他使用者,一并删掉(连同只测它们的测试,写进 PR 的删测说明)。

- [ ] **Step 4: 跑,确认通过;旧的开关测试也绿**

Run: `bunx vitest run apps/desktop/src/modules/settings-zones.test.ts apps/desktop/src/modules/settings-drawer.test.ts`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add apps/desktop/src && git commit -m "feat(设置): 左边四个分区,记住上次停的区;去掉项目管理"
```

### Task 2: 每一行(index.html 内容)

**Files:**
- Modify: `apps/desktop/src/index.html`(`#settings-drawer` 内)
- Modify: `apps/desktop/src/modules/icons.js`(补图标)
- Modify: `apps/desktop/src/modules/settings-drawer.js`(悬停文字)
- Modify: `apps/desktop/src/main.js`(`关于` 的版本号)
- Modify: `apps/desktop/src/settings-memory.guard.test.ts`、`apps/desktop/src/modules/secondary-hierarchy.test.ts`(结构断言跟着改)
- Test: `apps/desktop/src/modules/settings-zones.test.ts`(加用例)

**Interfaces:**
- Consumes: Task 1 的区和左栏标记。
- Produces: 行标记 `<div class="drawer-row settings-row"><span class="settings-ic" data-hg-icon="…" aria-hidden="true"></span><span class="settings-label">行名</span>…右边…</div>`;`#settings-version`(关于行右边的值)。

各区的行(从上到下):

| 区 | 行 | 图标 | 右边 / 展开后 |
|---|---|---|---|
| cc | AI | `cc-home` | `<details id="settings-ai">`,summary 用 `b3-disclosure` 结构,标签「AI」,值显示 `#settings-brain-value` 的当前文字;展开后是现有 默认大脑、默认模型、对话模型、`#provider-model-settings`、`#brain-health` |
| cc | 谁能找 CC | `user-group` | `<details id="settings-people">`,值:人数(`#accounts-meta` 现有文字);展开后 `#accounts-current`、`#accounts-subhead`、`#accounts-body` 原样 |
| conn | 微信 | `bubble-chat`(补) | `#hero-card` 原样(在线/断了);`#dash-restart`、`#dash-view-details`、`#dash-rebind` 留在这行下面,不进折叠 |
| conn | 手机 | `smart-phone-01`(补) | `#open-phone-settings` 原样 |
| conn | 连不上时 | `wrench-01`(补) | `#settings-connection-checks` 的 summary 标签改成「连不上时」;里面放 `#dash-test-conn`、`#brain-selfcheck`、`#dash-refresh`、`#dash-connection-options`、`#dash-health-history` |
| conn | (区顶提示) | — | `#dash-health-banner`、`#dash-fs-access`、`#dash-guard-line` 放在本区第一行之前,原样(出问题才显示) |
| pref | 开机启动 / 自动同意 / 网络守护 / 小结 / 日历 | `power` / `checkmark-circle-02` / `shield-01`(补)/ `file-lines` / `calendar-03`(补) | 现有开关和 `-feedback` 位原样;`.lab` 文字改成行名 |
| acct | 账号 | `square-lock-01` | `#account-setting` 原样(它自己渲染) |
| acct | 会员 | `star` | `<details id="settings-license">`,值:`#license-status` 的文字;展开后输入框、激活、升级、移除。删掉「插件给 CC 加能力…」那句 |
| acct | 关于 | `information-circle`(补) | `#settings-version`:打开面板时填 `v<版本>`(`fetchDaemonVersion` 返回的 `expected`,没有就用 `running.cli`,都没有就 `—`) |

所有开关行的 `.sub` 加上 `settings-hint` 类(视觉上藏起来,样式在 Task 3),`id` 和 `aria-describedby` 不动。`wireSettingsDrawer` 里给每个 `.toggle-row` 的 `.settings-label`(或 `.lab`)设 `title` = 同行 `.sub` 的文字;`#recap-toggle-description` 这类会被改写的,改写后重设一次(打开面板时统一重设即可)。

- [ ] **Step 1: 写失败的测试**(加到 `settings-zones.test.ts`)

```ts
it('每个区只有短行名,开关说明藏起来但留作悬停和读屏', () => {
  const labels = (z: string) => [...document.querySelectorAll(`#settings-zone-${z} .settings-label`)].map(e => e.textContent!.trim())
  expect(labels('cc')).toEqual(['AI', '谁能找 CC'])
  expect(labels('conn')).toEqual(['微信', '手机', '连不上时'])
  expect(labels('pref')).toEqual(['开机启动', '自动同意', '网络守护', '小结', '日历'])
  expect(labels('acct')).toEqual(['账号', '会员', '关于'])
  for (const row of document.querySelectorAll('#settings-drawer .toggle-row')) {
    const sub = row.querySelector('.sub')!
    expect(sub.classList.contains('settings-hint')).toBe(true)
    expect(row.querySelector('.settings-label')!.getAttribute('title')).toBe(sub.textContent!.trim())
  }
  for (const row of document.querySelectorAll('#settings-drawer .settings-row'))
    expect(row.querySelector('.settings-ic[data-hg-icon]')).not.toBeNull()
})
it('一个能做的事都没少', () => {
  for (const id of ['dash-restart','dash-rebind','dash-test-conn','brain-selfcheck','dash-stop','settings-brain','settings-model','settings-owner-model','provider-model-settings','accounts-body','open-phone-settings','account-setting','license-key-input','license-activate-btn','license-upgrade-link','license-deactivate-btn','autostart-toggle','unattended-toggle','guard-toggle','recap-toggle','calendar-toggle'])
    expect(document.querySelector(`#settings-drawer #${id}`), id).not.toBeNull()
  expect(document.getElementById('projects-admin-list')).toBeNull()
  expect(document.getElementById('settings-drawer')!.textContent).not.toContain('插件给 CC 加能力')
})
it('重新连接和重新扫码不藏进折叠,检查类按钮在「连不上时」里', () => {
  for (const id of ['dash-restart', 'dash-rebind']) expect(document.getElementById(id)!.closest('details')).toBeNull()
  for (const id of ['dash-test-conn', 'brain-selfcheck', 'dash-connection-options'])
    expect(document.getElementById(id)!.closest('#settings-connection-checks')).not.toBeNull()
})
it('每个图标名都在图标表里', async () => {
  const { icon } = await import('./icons.js')
  for (const el of document.querySelectorAll('#settings-drawer [data-hg-icon]'))
    expect(icon(el.getAttribute('data-hg-icon')!), el.getAttribute('data-hg-icon')!).not.toBe('')
})
```
(最后一条按 `icons.js` 里查不到名字时的实际返回值写断言。)

- [ ] **Step 2: 跑,确认失败**

Run: `bunx vitest run apps/desktop/src/modules/settings-zones.test.ts`
Expected: FAIL(行名对不上 / `settings-hint` 不存在)

- [ ] **Step 3: 实现** —— 按上表改 index.html;icons.js 补 `bubble-chat`、`smart-phone-01`、`wrench-01`、`shield-01`、`calendar-03`、`information-circle`(hugeicons stroke-rounded 的 path,`stroke-width` 统一 1.5,和表里现有图标同一写法);settings-drawer.js 加悬停文字;main.js 在 `onOpen` 里填 `#settings-version`。新的三个 `<details>` summary 都用 `b3-disclosure` 两个子 span 的结构(守卫会查)。

- [ ] **Step 4: 改守卫测试的结构断言**
  - `settings-memory.guard.test.ts`:「`.drawer-body > .drawer-section` 的顺序」改成断言 4 个区 id 顺序 `['settings-zone-cc','settings-zone-conn','settings-zone-pref','settings-zone-acct']` 和左栏 4 个 tab 的文字 `['和 CC','连接','偏好','账号']`;断开确认框的断言保留;「keeps headings simple」里按新容器(`#settings-zone-*`)查同样的控件。
  - `secondary-hierarchy.test.ts`「puts optional self-check behind disclosure…」:`dash-test-conn` 从「不在折叠里」挪到「在 `#settings-connection-checks` 里」;summary 文字断言改成「连不上时」。—— 这是放松,写进 PR。

- [ ] **Step 5: 跑**

Run: `bunx vitest run apps/desktop/src/modules/settings-zones.test.ts apps/desktop/src/modules/settings-drawer.test.ts apps/desktop/src/settings-memory.guard.test.ts apps/desktop/src/modules/secondary-hierarchy.test.ts apps/desktop/src/modules/account-setting.test.ts`
Expected: PASS

- [ ] **Step 6: 提交**

```bash
git add apps/desktop/src && git commit -m "feat(设置): 每行图标 + 短名,说明只在悬停;连不上时收拢检查按钮;会员、关于"
```

### Task 3: 外形(CSS)

**Files:**
- Modify: `apps/desktop/src/styles/settings-memory.css`(新样式全放这里)
- Modify: `apps/desktop/src/styles.css:1270-1360` 一带(`.settings-drawer` 的定位、宽度、滑入动画)
- Modify: `apps/desktop/src/styles/desk-two-pane.css`、`secondary-minimal.css`、`cc-surfaces.css` 里针对抽屉宽度/位置的规则(有冲突才改)
- Test: `apps/desktop/playwright/settings-zones.spec.ts`(新)

**Interfaces:**
- Consumes: Task 1/2 的类名:`.settings-layout`、`.settings-rail`、`.settings-zone`、`.settings-row`、`.settings-ic`、`.settings-label`、`.settings-hint`。

要点:`.settings-drawer` 打开时居中(`inset: 0; margin: auto; width: min(680px, 100vw - 48px); height: min(520px, 100vh - 48px)`),圆角、阴影用 token;开/关用淡入 + 轻微缩放,打开态 `transform: none`(现有 Playwright 断言打开态 transform 是单位矩阵)。`.settings-layout` 横排,左栏固定宽约 92px、图标 20px 在上字在下;`.drawer-body` 自己滚动。行:图标方块 30px、行名、右边值靠右。`.settings-hint` 视觉隐藏(和 `.wb-sr-only` 同一写法)。`@media (max-width: 719px)`:`.settings-layout` 竖排,左栏变成顶上一排四个等宽按钮。

- [ ] **Step 1: 写 Playwright 用例**(`settings-zones.spec.ts`,用 `fixtures` 的 `test`、`clickRevealed`)

```ts
test('设置是居中面板,四个区,点哪区只显示哪区', async ({ page, shimUrl }) => {
  await page.setViewportSize({ width: 1280, height: 800 }); await page.goto(shimUrl)
  await clickRevealed(page, '#settings-open')
  const box = (await page.locator('#settings-drawer').boundingBox())!
  expect(Math.abs(box.x + box.width / 2 - 640)).toBeLessThan(4)
  await expect(page.getByRole('tab')).toHaveText(['和 CC', '连接', '偏好', '账号'])
  await page.getByRole('tab', { name: '偏好' }).click()
  await expect(page.locator('#autostart-toggle')).toBeVisible()
  await expect(page.locator('#settings-brain')).toBeHidden()
  await expect(page.locator('#settings-drawer')).toHaveClass(/is-open/)
})
test('窄窗口:四个区排在顶上一排,都点得到', async ({ page, shimUrl }) => {
  await page.setViewportSize({ width: 640, height: 800 }); await page.goto(shimUrl)
  await clickRevealed(page, '#settings-open')
  const ys = await page.getByRole('tab').evaluateAll(els => els.map(e => Math.round(e.getBoundingClientRect().top)))
  expect(new Set(ys).size).toBe(1)
  await page.getByRole('tab', { name: '账号' }).click()
  await expect(page.locator('#license-status')).toBeVisible()
})
test('开关说明看不见,悬停文字在', async ({ page, shimUrl }) => {
  await page.goto(shimUrl); await clickRevealed(page, '#settings-open')
  await page.getByRole('tab', { name: '偏好' }).click()
  await expect(page.locator('#recap-toggle-description')).toHaveCSS('position', 'absolute')
})
```

- [ ] **Step 2: 本机只做类型和单元检查;Playwright 用例在 CI 跑**(主 Mac 不跑浏览器)

Run: `bunx tsc -p apps/desktop --noEmit`(或仓库里桌面的 typecheck 脚本)
Expected: 无错误

- [ ] **Step 3: 写 CSS**

- [ ] **Step 4: 提交**

```bash
git add apps/desktop && git commit -m "feat(设置): 居中面板 + 左栏;窄窗口顶上一排"
```

### Task 4: 深链和 Playwright 夹具

**Files:**
- Modify: `apps/desktop/src/main.js`(`openModel`、`routeToAccessSettings`、`routeToProviderSettings`、`openCapabilityPlace`、`onOpen` 里的聚焦)
- Modify: `apps/desktop/src/modules/atelier-gallery.js:298`(看它想带去哪,给对应的区)
- Modify: `apps/desktop/playwright/fixtures.ts`(`reveal`)
- Delete: `apps/desktop/playwright/settings-projects.spec.ts`
- Modify: `apps/desktop/playwright/secondary-surfaces.spec.ts:170`、`design-unify-shots.spec.ts:122-123,165`(去掉 `#projects-admin-list`;`.drawer-section > h3` 换成 `.settings-zone-title`)
- Test: `apps/desktop/src/modules/settings-zones.test.ts`(深链用例)

**Interfaces:**
- Consumes: `openSettingsDrawer(zone?: SettingsZone)`、`selectSettingsZone`(Task 1)。

深链落点:`openModel` → `'cc'` 并展开 `#settings-ai`;`routeToProviderSettings` → `'cc'` 并展开 `#settings-ai`;`routeToAccessSettings` → `'conn'`;`openCapabilityPlace` 里 `id === 'guard'` → `'pref'`,`where === 'settings'` 其余 → 不指定;`onOpen` 原来对 `globalModelHost` / `ownerModelHost` 的聚焦保持,但要在展开 `#settings-ai` 之后。

- [ ] **Step 1: 写失败的测试**

```ts
it('「换模型」深链停在「和 CC」并展开 AI', async () => {
  /* 按 main.js 的做法把 openModel 的落点抽成 settings-drawer.js 的
     export function openSettingsAt(target: 'model' | 'provider' | 'access' | 'guard'): void
     测:openSettingsAt('model') ⇒ visibleZones() === ['settings-zone-cc'] 且 #settings-ai.open === true;
        openSettingsAt('access') ⇒ ['settings-zone-conn'];openSettingsAt('guard') ⇒ ['settings-zone-pref'] */
})
```

- [ ] **Step 2: 跑,确认失败**

Run: `bunx vitest run apps/desktop/src/modules/settings-zones.test.ts`
Expected: FAIL(`openSettingsAt` 不存在)

- [ ] **Step 3: 实现** `export function openSettingsAt(target: 'model'|'provider'|'access'|'guard'): void`(settings-drawer.js),main.js / atelier-gallery.js 改用它。夹具 `reveal`:打开抽屉后,目标在 `.settings-zone[hidden]` 里时,先点 `#settings-tab-<zone>`(zone 取 `closest('.settings-zone').id` 去掉前缀)。删 `settings-projects.spec.ts`,改另外两个 spec。

- [ ] **Step 4: 跑全部桌面单元测试**

Run: `bunx vitest run apps/desktop`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add apps/desktop && git commit -m "feat(设置): 各处带到设置时停在对的区;夹具会先点区"
```

### Task 5: 验证、截图、开 PR

- [ ] **Step 1:** `bun run verify`(主 Mac 负载 < 8 时),全绿。
- [ ] **Step 2:** 截新旧对比图到 xgz-mini:`node apps/desktop/scripts/macmini-browser-snapshot.mjs after` 后 `node apps/desktop/scripts/macmini-ui.mjs browser`;旧图用 dev 上已有的 before 快照(没有就在 dev 的检出上跑一次 `before`)。若 `design-shots.spec.ts` 拍设置那张需要改选区,顺手改。取回设置面板的截图(1280 宽和 640 宽各一张,4 个区各一张)。
- [ ] **Step 3:** 提交、推送、`gh pr create --base dev`,PR 描述带 `## 删掉/放松的测试`(settings-projects.spec 整个删:主人同意去掉项目管理;secondary-hierarchy 里测试本机连接挪进「连不上时」;guard 的结构断言按新分区改写;若删了 sessions.js 的收藏/删除函数及其测试也列上)。
- [ ] **Step 4:** 截图给主人看,点头后再 `ci land`、部署。
