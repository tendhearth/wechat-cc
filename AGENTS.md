# Tendhearth CC

> 家族规范：本 App 属于 tendhearth 宇宙（Nate Gu & Co.）。命名、语气、动物出场、网址和联系邮箱以 `~/Documents/Project Nategu/docs/tendhearth-family.md` 为准；视觉由本 App 自己决定。

Tendhearth CC 是住在用户自己电脑上的个人 AI,日常称呼为 CC。daemon 管会话、执行者与权限;桌面、手机和微信是同一个 CC 的操作入口。原生手机 app 在 `apps/app`,浏览器/PWA 在 `apps/mobile`。对外文案遵守[产品命名规范](docs/reference/product-naming.md);`wechat-cc` CLI、仓库地址与持久化标识继续保留。

**维护者(包括 LLM)从这里开始:[`docs/maintainer/README.md`](docs/maintainer/README.md)。**

> 项目指令只有这一份。Claude Code(v2.1.277+)直接读 `AGENTS.md`,Codex 本来就读它——**别再加 `CLAUDE.md`**:两份并存时 Claude 只读 CLAUDE.md、完全忽略这份,2026-09 就是这么漂出两套规矩的。真要在读不到 AGENTS.md 的环境跑(Amazon Bedrock、关掉遥测),或者你本地有 `CLAUDE.local.md`(它会把这份顶掉),加一份只有一行 `@AGENTS.md` 的 CLAUDE.md。

## 三份总图(动手前先看对应的那一份)

| 想知道 | 读 |
|---|---|
| 某件事的文档在哪、哪一份还可信 | [`docs/INDEX.md`](docs/INDEX.md) |
| 现在往哪走、卡在哪、欠什么账 | [`docs/roadmap.md`](docs/roadmap.md) |
| 定了什么、为什么这样定、什么被否决过 | [`docs/全景导图.md`](docs/全景导图.md)(HTML 是生成物,永不手改;改完 md 跑 `bun run build:map`) |

## 三条硬规矩

1. 多人/多 Agent 并行时各自在独立 worktree 中改文件,不得同时写同一工作区;单任务改完直接合入 `dev` 推送,不再强制走 PR 与合并队列。
2. 进 `master`（公开发版）只走 PR,而且只用 squash merge,跑满三平台全量 CI。
3. 只修改分配给自己的工作区和分支。其他工作区只读,不得替别人切分支、清理、暂存或覆盖未提交修改。

## 标准回路（Trunk-Based 直推 `dev` + 出口把关，2027-01-02 定）

**写代码与发车彻底分家**:日常开发追求秒级反馈、零等待 CI;严防死守只放在两个真出口——**更新 `homes-mac-mini` 主脑**与**发版进 `master`**。

- **日常直推 `dev`（0 秒等 CI、不开 PR、不排合并队列）**:
  - 改完代码跑本地增量 `bun run verify`（`tsconfig.json` 已开增量,几秒跑完）或 `bun run verify --quick`,本机确认无误直接合入并 `git push origin dev`,立刻开始下一件事。
  - `dev` 推送后的 GitHub Actions（~3.5 分钟 Linux 雷达）和每晚三平台全量（`nightly.yml`）是**后台异步雷达**,人跟 Agent 不停下来干等,红了异步修。
  - `pre-push` 钩子默认只拦直推 `master`,推 `dev` 与开发分支零拦截。主线不许删,新功能接进主线(`src/daemon/__e2e__/journeys.e2e.test.ts`)。
- **桌面开发免重编 `.app`（Native Dev Shell）**:
  - 运行一次 `bun run dev:shell on` + `bun run dev:desktop`（演示模式 `dev:desktop:mock` 只在浏览器里看，原生窗口不接）:已签名的原生 `Tendhearth CC.app` 直接从这份源码读画面、改了自动重载(开关开好后要重开一次 app)（自动监听 `apps/desktop/src`、`apps/app/src`、`packages/protocol/src/routes.ts`）,并按源码里最新生成的名单放行新增 `/v1/*` 路由给本机 daemon 鉴权;没起 `dev:desktop` 时自动回退包内画面。**只要没改 `src-tauri/*.rs`,整个大改版期无需跑 `tauri build` / `own-app.sh`。**
  - `apps/desktop/src/generated/shared-ui.js` 已移出 Git（构建/开发/测试自动生成）,零合并冲突。老桌面原生 DOM/CSS 冻结翻修,用 `apps/app` 共用画面迁完一页直接删一页。
- **出口把关与主脑班车制**:
  - **纯前端 / 桌面 / 手机 App 画面改动**合入 `dev` 即收工,**不跑 `self ship-to homes-mac-mini`,也不跑 `selftest`**。
  - **后台改动**按天或按需走「班车制」更新主脑:`wechat-cc self ship-to homes-mac-mini` 会自动核对目标提交在 GitHub 上的后台 CI 已绿（紧急抢修可加 `--skip-ci`）,红了自动换回。
  - 跨模型独立评审（Codex）仅限动了**开机/关机顺序、数据库迁移、权限判定**三条红线的改动。清理已合入旧 worktree 用 `bun run worktree:prune --apply`。分工与隔离见[维护者手册](docs/maintainer/README.md#多-agent-协作)。

```bash
# 0. 桌面免重编热开发(一次开启 dev:shell,真原生窗口实时热刷新 + 认最新路由名单)
bun run dev:shell on                                           # 开关本机开发壳(off 关 / status 查)
bun run dev:desktop                                            # 自动重打 shared-ui.js、自动 gen:routes、热刷新

# 1. 日常开发直推 dev(0 秒等 CI / 无 PR / 无合并队列)
bun run verify                                                 # 增量 tsc + 牵连单测(几秒);只跑单测用 verify --quick
git push origin HEAD:refs/heads/dev                            # 后台异步跑 Linux 雷达,不等它;想单点查桌面整套用 gh workflow run ci.yml -f scope=desktop

# 2. 出口发车(仅后台改动按天/按需更新主脑;纯前端改动跳过)
wechat-cc self ship-to homes-mac-mini                          # 自动核对目标提交后台 CI 已绿 → 签好整包 → 传过去 → 验 → 换包 → 健康门(红了自动换回)
scripts/own-app.sh build && scripts/own-app.sh install <app>   # 仅改了 Rust 壳或要固化新版自用包时(不经 GitHub)
wechat-cc self soak                                            # 改开机/关机/重启顺序时加 --min-restarts 1
bun run worktree:prune --apply                                 # 安全清理已合入且干净的陈旧 worktree
```

细节:部署见 `docs/maintainer/deploy.md`,验证见 `verify.md`,CI 与 flake 见 `ci-and-flakes.md`,迁移见 `migrations.md`,自改见 `self-change.md`,真机规矩见 `rules-from-real-machines.md`。

## 测试放哪台机器（主人 2026-10-30 指定，2026-12-12 改定）

- 主工作 Mac 不得被自动测试接管鼠标、键盘、焦点或窗口；也不在这里跑浏览器、截图、模拟器类测试和重型原生构建。`bun run verify` 这类轻量检查在主 Mac 跑。
- **默认测试机是 xgz-mini**（SSH 别名 `xgz-mac-mini`）。那台有人天天在用，任务又多半没人看着：**不弹窗、不抢焦点、不需要任何人点一下**，所以只跑不开窗口的项目——无界面浏览器截图、App（iOS 模拟器 + Maestro）、原生构建。会开出真实窗口的项目在这台上两头都被拒绝。
- **备选测试机是 homebot**（SSH 别名 `homebot-mac-mini`），没人用的专用账号。要开真实窗口的原生桌面验收只在这台跑；xgz-mini 连不上时，不开窗口的项目也可以点名放到这台。
- **homes-mac-mini 不跑任何测试**：它是大脑，跑着微信中枢和 brain 会话，只当 SSH 跳板。测试入口的机器名单里没有它。
- 测试机只运行离线测试包、本地模拟接口及测试驱动；不启动真实 CC daemon，不调用真实模型或微信，不复制模型凭据、微信登录、私人数据库或生产插件。工具和缓存只放在测试机的 `~/ci/cc-ui-lab` 里，不往那个账号的主目录装东西。
- 原生控制程序必须实际在测试机执行，不能把本机电脑控制或本机屏幕共享操作当作远端验收。测试服务只监听测试机回环地址，通过 SSH 访问，不启用不安全脚本执行或绕过系统授权。
- 真实外网联调、签名和最终日常部署留在已有网络保护的主机，由整合者串行执行。UI 验收必须先在测试机通过（指 App 模拟器、原生桌面和截图审阅；网页断言以 CI 为准，见 `docs/maintainer/macmini-ui-lab.md`），日常应用有完整整包回滚备份后再更新。
