# 主脑卡死看门狗 + 屏幕截图（「看一眼那台电脑」）设计稿

> 日期：2026-12-07 · 基线：`origin/dev`（`fa84d611`）· 状态：设计已与 owner 对齐，待实现
>
> 起因：2026-12-07 PAI Phase C 第一次把主脑切到 homes-mac-mini，daemon 主线程被一次同步 `readdir(~/Documents)` 卡在 macOS 权限框上（launchd 起的 bun，没人点）。微信停回、手机 App 显示离线；排查用了 `sample`、`fs_usage`、SIGTERM，最后靠屏幕共享才看见那个框。根因已由 #1197 修掉（探针移出主线程），但**这一类问题**——无人值守的机器卡在只有屏幕上才看得见的东西上——还会再来：权限框、登录框、系统更新提示、崩溃报告框。
>
> 本文只覆盖 owner 确认的两级：**① 按需截图** 和 **② 卡死时自动报警 + 截图**。实时看屏 / 远程控制（VNC 式）**不做成核心能力**，留作以后的可选项。

---

## 0. 一条总原则：权限只在安装时要，用的时候绝不弹框

owner 的决定（2026-12-07）：**所有系统权限都在 Tendhearth 安装 / 设置时一次要完，使用中不许再弹任何权限框。**

理由正是这次事故：后台进程一碰到「还没问过」的权限，系统就弹框并**阻塞那次调用直到有人点**；无人值守的主脑上没人点。#1197 让 daemon 卡住时不再冻住，但框本身还在屏幕上等着，功能也拿不到权限。

落到规则上：

1. **设置时**：引导页（桌面版）和 `wechat-cc service install`（源码版）把本功能要的权限和已有的文件夹权限一起请求，**必须从 daemon 自己的进程里触发**——权限记在「责任进程」上，终端 / SSH 里授权过不代表 launchd 起的 daemon 有权限（homes 上就是这样：SSH 里读 `~/Documents` 正常，launchd 起的 bun 卡死）。
2. **运行时**：daemon 只做**静默检查**（不会弹框的 API），从不调用会弹框的请求 API。检查结果是「没权限」时，功能降级并**用消息告诉 owner 去哪里打开**，而不是去碰会弹框的路径。
3. 用 repo guard 钉住：daemon 代码里不许出现会弹框的权限请求调用（见 §5）。
4. **向系统要权限的永远是「Tendhearth CC」**（owner 2026-12-07）：用户在弹框里和 系统设置 › 隐私与安全性 的列表里只应看到「Tendhearth CC」和我们自己写的用途说明，点「允许」就完事，绝不出现 `bun`、`node`、`tendhearth-cc-cli` 这类名字。
   - 做法：daemon 一律由签名的 App 本体启动——LaunchAgent 跑的是 `Tendhearth CC.app/Contents/MacOS/Tendhearth CC --daemon run`（现行桌面版已是如此，bundle id `com.tendhearth.wechat-cc`，Developer ID 签名）。系统按这个可执行文件把权限记在 App 上，用 Info.plist 里的用途说明；daemon 派生的子进程（`screencapture`、`sample`、bundle 里的 `tendhearth-cc-cli`）继承同一个责任进程，权限框也显示 Tendhearth CC。
   - Developer ID 签名保持稳定（同一个 Team ID），升级后授权不失效——2026-09 从 ad-hoc 换签名导致完全磁盘访问作废的事不再发生。
   - **源码版（裸 `bun cli.ts run`）只给开发者用**：它的权限记在 `bun` 上，弹框写的是「bun」，不是给用户的路径。daemon 启动时检测自己不在 App 包里运行，就在日志和 `doctor` 里明确提示「权限会记在 bun 上，正式使用请装 Tendhearth CC」。本功能的权限步骤只在 App 模式下提供；源码版跳过并提示。

---

## 1. 第一级：按需截图

### 1.1 用户看到的样子

- owner 在微信或手机 App 里说「看看屏幕」/「截个屏」（或命令 `/屏幕`），几秒后收到一张主脑这台电脑当前屏幕的图片，附一行文字：机器名、时间、是否有窗口在等人点（能判断时）。
- 没有权限时回一句话而不是图片：「这台电脑没给 Tendhearth CC『屏幕录制』权限，截不了屏。去 系统设置 › 隐私与安全性 › 屏幕录制 打开 Tendhearth CC。」——文案不出现内部术语。

### 1.2 实现要点

- 走**管理命令**通道（`src/daemon/admin-commands.ts`，`isAdmin` 判定），**不经过模型**：截图不进对话上下文、不发给任何 LLM。只有 owner 明确说「帮我看看这张图里是什么」时才作为附件进对话。
- 截图：macOS 上 `screencapture -x -t png <file>`（`-x` 不出声），由 daemon 进程 spawn，责任进程即 daemon 本身。多显示器时每块屏一张（`-D` 逐个）。
- 发送：复用现有出站图片路径（微信经 CDN 上传，走 `wechatFetch`，海外机器自动经出口代理；手机 App 经 relay 隧道）。
- 只回给发命令的 owner 私聊；**群聊里一律拒绝**并提示「截图只在私聊里给」。
- 文件放 `<stateDir>/screens/`，权限 0600，保留 24 小时后自动删；不在延续包导出清单里（导出是白名单，本目录不加进去），迁移同步也排除。
- 每次截图记一行审计日志 `[SCREEN] capture by=<chat> reason=command|watchdog files=N`。
- 非 macOS（199 这类 Linux 无头机）：回「这台机器没有屏幕可截」。

### 1.3 多台机器

v1 只截**主脑这台**。「看看 xgz-mini 的屏幕」需要算力节点上报截图能力并经 relay 回传，跟节点接入（Phase C 的 relay-join）一起做，不在本稿范围。

---

## 2. 第二级：卡死看门狗 + 自动报警

### 2.1 要解决的问题

daemon 是单主线程。主线程一卡（同步系统调用、死循环、权限框），微信轮询、relay 隧道、内部 API **全停**，而且它自己没法报警——报警代码也跑在同一个线程上。今天的表现就是：owner 只看到「微信不回、App 离线」，不知道为什么。

### 2.2 设计

- **看门狗跑在独立的 Worker 线程里**（`new Worker(...)`，同进程，所以权限身份和主线程一致，截图权限同一份）。主线程卡死时 Worker 的事件循环照常运转。
- **心跳**：主线程每 1 秒往一块 `SharedArrayBuffer` 写当前时间（`Atomics.store`）；Worker 每 2 秒读一次。主线程负载高时偶尔慢几百毫秒不算事。
- **判定卡死**：心跳停了超过 `stallMs`（默认 30 秒，可配）。
- **卡死后 Worker 依次做**（每步失败不影响下一步，整个流程对同一次卡死只做一遍）：
  1. **取证**：`sample <pid> 3` 抓主线程调用栈（自己的进程，不需要 root），摘出最顶上几帧写进日志——今天要是有这一步，`openat ~/Documents` 一眼就能看见。
  2. **截图**：先静默检查屏幕录制权限（§3.2），有权限才 `screencapture`；没权限就只发文字。
  3. **通知 owner**：直接用 ilink `sendmessage` 发给 owner 私聊（Worker 自己读 bot token 和 `context_tokens.json` 里 owner 最近的 context token，不依赖主线程）。文案例：「家里那台 Mac mini 上的 Tendhearth CC 卡住了 45 秒，看起来在等屏幕上的一个框（截图见下）。点掉它就会恢复；要是没有框，回复『重启』。」
  4. **记事故**：写进现有健康事故存储（`health-incidents.json`，与 `wire-health.ts` 同一份），桌面「此刻」页和 `/v1/health` 恢复后能看到。
- **恢复**：心跳恢复后，主线程照常把事故标记为已恢复，并发一句「恢复了（卡了 N 秒）」。
- **不自动重启**（v1）：如果卡在权限框上，重启只会再弹一次；自动重启的策略（例如卡死超过 10 分钟且调用栈不像在等人）以后单独决定。owner 回「重启」时，由 Worker 执行 `process.exit` 让 launchd 拉起。
- **发消息的出口**：Worker 发微信同样走 `wechatFetch`（海外机器经出口代理）。手机 App 那条路（relay 隧道）在主线程上，卡死时用不了——所以报警只保证走微信。

### 2.3 和现有健康检查的关系

`wire-health.ts` 管的是「连接失败」类故障（ilink 报错、模型额度用完），由主线程在出错时上报；看门狗管的是「主线程根本不动」。两者写同一份事故存储，文案风格一致；`HEALTH_NOTIFY` 目前只写日志，看门狗是第一个真正发消息给 owner 的健康通知，之后 `wire-health` 的 actionable 通知可以复用这条发送路径。

---

## 3. 权限：在设置时一次要完

### 3.1 设置时（新增「屏幕录制」一步）

- **桌面版引导页**：在已有的文件夹授权步骤旁加一步「允许看屏幕（出问题时给你截图）」，点按钮时由 **daemon**（即 Tendhearth CC 进程，见 §0 第 4 条）调 `CGRequestScreenCaptureAccess()`，系统弹出「Tendhearth CC 想录制这台电脑的屏幕」，owner 点允许 / 在设置里打开即可。Info.plist 不需要新增用途说明键（屏幕录制没有对应的 `NS...UsageDescription`），但引导页文案要说清楚用途：「只在你让它截屏、或者它卡住需要给你看现场时才截。」
- **命令行装服务（`wechat-cc service install`，装的是 App 本体那条 LaunchAgent）**：服务起来后，CLI 调内部 API 新增的 `POST /v1/permissions/request`（只接受本机 operator token），由 daemon 进程依次触发文件夹和屏幕录制的授权，CLI 提示「请到这台电脑屏幕前点『允许』」并等待结果（每项限时 2 分钟）。在 SSH 里执行、屏幕前没人时，结果记为「待授权」，并打印用屏幕共享完成的办法。源码版（裸 bun）不提供这一步，只提示改用 App。
- 设置结果写进 `<stateDir>/permissions.json`（每项：granted / denied / pending + 时间），`doctor` 和 `/v1/health` 读它。

### 3.2 运行时（只做静默检查）

- 屏幕录制：`CGPreflightScreenCaptureAccess()`——只查不问，从不弹框。
- 文件夹：已有的 `createFsAccessMonitor`（#1197）。**新增约束**：`permissions.json` 里没记录过「设置时已请求」的文件夹，运行时不去 `readdir` 它（那会触发首次弹框），直接报「设置时没授权」。
- 完全磁盘访问：已有的 `hasFullDiskAccess()`（读 TCC.db，本就不弹框）。

### 3.3 已知风险：macOS 15 起的屏幕录制「定期再确认」

macOS 15（Sequoia）起，系统会对使用屏幕录制的 App **定期**（目前约每月）弹一次「是否继续允许」。这会违反 §0 的原则。

- **先实测**：在 homes（macOS 26）上验证 launchd 起的 daemon 调 `screencapture` 是否会触发这个再确认、多久一次；桌面版（签名的 .app）和源码版（裸 bun）分别测。
- **兜底**：截图前一律先静默检查；检查不通过就不截、只发文字，并在文字里说「屏幕录制权限过期了，去系统设置重新打开」。宁可没有截图，也不在无人值守的机器上触发新的框。

---

## 4. 隐私

- 截图只发给 owner 私聊；群聊、联系人、其它设备一律不发。
- 截图不进模型上下文，除非 owner 在对话里明确要求。
- 本地只留 24 小时；不进延续包、不进备份、不进跨机迁移。
- 审计日志记录每一次截图的触发者和原因。
- 默认开启的仅限：看门狗报警（文字）；看门狗截图和按需截图要求设置时已授权屏幕录制，没授权就只有文字。

---

## 5. 测试与守卫

- **真实阻塞测试**：主线程上同步打开一个没有写端的 FIFO（与 #1197 的测试同法），断言 Worker 在 `stallMs` 内判定卡死、调用通知（注入的 fake sender），主线程解除阻塞后判定恢复。win32 跳过。
- 单元：心跳抖动不误报；同一次卡死只通知一次；没权限时不调用截图、发纯文字；群聊里的截图命令被拒；`screens/` 过期清理。
- **repo guard**（新增，文件首行 `// @repo-guard`）：`src/daemon` 下不许出现 `CGRequestScreenCaptureAccess` 等会弹框的请求调用；只允许出现在设置 / 权限请求路由里。
- 真机验收（homes）：用屏幕共享在 homes 上手动制造一个挡住 daemon 的权限框，确认 1 分钟内收到带截图的微信消息；点掉后收到「恢复了」。

---

## 6. 交付顺序

1. 看门狗 Worker + 文字报警（不依赖任何新权限，先上）。
2. 设置时权限步骤（`/v1/permissions/request`、`permissions.json`、引导页一步）+ 运行时静默检查 + guard。
3. 截图（按需命令 + 看门狗附图）。
4. homes 真机验收（含 §3.3 再确认实测）后，再考虑非主脑机器的截图。

## 7. 不做的

- 实时看屏 / 远程控制：以后作为可选能力，默认关闭，不进核心。
- 让模型自己定时看屏幕（computer use）：另议。
- 自动重启：v1 不做，见 §2.2。
