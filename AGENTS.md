# Tendhearth CC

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

1. 功能开发和修复从 `dev` 起独立分支,在各自独立的 worktree 中完成;`dev` 用于集成与验收。同一批任务指定一名整合者,串行负责合入 `dev`、部署和推送。**没人被指定时,开 PR 的那个会话就是整合者**,自己把 mini 验收、合入、部署做完。要说「等整合者」之前,先核实确实有另一个人在整合:`git log origin/dev` 里最近有别人在合,或者 `gh pr list --base dev` 里有别人的 PR。核实不了就别等。2026-11 有过五个 PR 一直挂着,等的是一个并不存在的整合者。
2. 进 `master` 只走 PR,而且只用 squash merge。
3. 只修改分配给自己的工作区和分支。其他工作区只读,不得替别人切分支、清理、暂存或覆盖未提交修改;不得让两个执行者同时写同一工作区。

## 标准回路（大改版快速迭代与交付分流，2027-01-01 定）

开发分为**本地内循环**与**合入交付**两条节奏,不要为了看一眼界面或调一个小点就走一遍 PR + 合并队列 + 部署:

- **本地秒级看效果**:改桌面或手机共用画面时跑 `bun run dev:desktop`(或 `dev:desktop:mock`),监听 `apps/desktop/src` 与 `apps/app/src` 保存自动重打 `shared-ui.js` 并热刷新浏览器;需要看真实 macOS 原生窗口时跑 `scripts/own-app.sh build --allow-branch` 直接打开预览包,**不用先合进 `dev`**。远端查桌面整套 Playwright 用 `gh workflow run ci.yml --ref <分支> -f scope=desktop`(约 3 分钟),只查合并门用 `-f scope=gate`(约 4 分钟),**不要默认触发 25 分钟全量 CI**。
- **攒批合入 / 战役分支**:同一方向的连续改版在同一分支连推,或多执行者先快进汇合到一条战役分支(如 `overhaul/<主题>`),分支日常 `git push` 零拦截(`pre-push` 只拦直推 `dev` / `master`)。内循环自测用 `bun run verify --quick`(只跑牵连单测,几秒);等整块做完看顺眼了,合 `dev` 前只跑 **1 次** `bun run verify`、开 **1 个** PR 走 `wechat-cc ci land`。主线不许删,新功能要接进某条主线(`src/daemon/__e2e__/journeys.e2e.test.ts`);别的测试随便删改,也不要求补;同一改动只在队列里完整查一遍,只有页面样子变了、要看截图时才跑测试机网页道。见 `docs/maintainer/verify.md`。
- **部署分流与主脑班车制**:纯前端 / 桌面 / 手机 App 画面改动(没改后台 daemon 和宿主路由白名单)合进 `dev` 即收工(自用桌面要换包时走 `own-app.sh`),**不跑 `self ship-to homes-mac-mini`,也不跑 `selftest`**。后台非紧急改动在大改版期按天或攒批走「班车制」更新 `homes-mac-mini`,不逐 PR 传包重启主脑。跨模型独立评审(Codex)仅限动了**开机/关机顺序、数据库迁移、权限判定**三条红线的 PR。分工、冲突处理和运行环境隔离见[维护者手册](docs/maintainer/README.md#多-agent-协作)。

```bash
# 0. 内循环(本地热预览 + 秒级单测,分支 git push 零拦截)
bun run dev:desktop                                            # 桌面 + apps/app 共用画面自动重打热刷新(mock 模式用 dev:desktop:mock)
scripts/own-app.sh build --allow-branch                        # 还没进 dev 也能编原生预览包直接 open 看窗口(install 默认拒绝装进 /Applications)
bun run verify --quick                                         # 跳过 tsc / depcheck,只跑改动牵连单测(几秒,不记 verify 印章)

# 1. 攒成一整块准备合 dev 时:只跑一次完整 verify + 开一个 PR 排进合并队列
bun run verify                                                 # typecheck + depcheck + 牵连单测;全绿记进 git-common-dir(跨 worktree 共享)
# 合并队列绿 = 合入门 = 部署门(只用 Linux:守卫 + 高风险单测 + 端到端);不用先跟 dev 同步(ci land 会排进队列)
# 三平台全部单测每晚跑一次,红了开 issue;发版 PR 也全跑
wechat-cc ci land <PR>
wechat-cc ci triage --wait --rerun --sha <合入提交>

# 2. 按改动分流部署(纯前端 / 界面改动跳过主脑部署与 selftest;后台非紧急改动按天班车更新主脑)
wechat-cc self ship                                            # 负载 → 网络守护 → 构建 → self deploy → 两条自检(红了回滚)
# self ship 更新的是跑命令的这台;日常主脑在另一台机器上时(2026-12-07 起是 homes-mac-mini)用 self ship-to,见 deploy.md「主脑在另一台机器上」
wechat-cc self ship-to homes-mac-mini                          # 这台签好整包 → 传过去 → 那头验 → 换包 → 健康门(红了自动换回);先 --dry-run
# 主人自己电脑上的桌面 app(改了界面才要):测试机编、这台签、这台装,不经 GitHub;install 不用每次问主人(2026-12-28 同意):完整测试过了、CC 空闲才装,装完告诉主人
scripts/own-app.sh build                                       # 打好签好,打印 app 在哪
scripts/own-app.sh install <app>                               # 备份 → 换包 → 查健康(起不来自动换回)
# 只有部署了后台 daemon 时才跑主动自检:selftest phone / chat / workbench + 新路由闭环
# 4h soak 后台跑;只有改开机/关机/重启顺序才等它(--min-restarts 1)
wechat-cc self soak

# dev push 的 tree 等于已绿 PR merge-ref tree ⇒ 轻量覆盖轮;否则完整 CI,master 不变

# 自动自改也要纳入同一整合安排,不要与人工部署/推送同时运行
wechat-cc self change "<需求>"                                  # 让 CC 自己走完上面整套(五道闸门 + 主人微信拍板)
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
