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

## 标准回路

开发者在自己的分支完成修改、验证和提交,交给整合者。主线不许删,新功能要接进某条主线(`src/daemon/__e2e__/journeys.e2e.test.ts`);别的测试随便删改,也不要求补;同一改动只完整查一遍(队列那一遍),之前不另跑测试机的网页道 —— 只有页面样子变了、要看截图时才跑。一件事一个 PR,不拆成几个各查一遍。见 `docs/maintainer/verify.md`。整合者用 `ci land` 把 PR 排进 `dev` 的合并队列(队列绿了才进),确认部署 tree 被 CI 覆盖后部署。分工、冲突处理和运行环境隔离见[维护者手册](docs/maintainer/README.md#多-agent-协作)。

```bash
# 开发分支本地验证:只跑改动牵连到的(typecheck + depcheck + 牵连的测试);守卫和端到端在合并队列里跑,不用本机先跑
# 全绿才记下这份内容;git push 时 pre-push 钩子查(装一次:git config core.hooksPath scripts/git-hooks)
bun run verify
# 合并队列绿 = 合入门 = 部署门(只用 Linux:守卫 + 高风险单测 + 端到端);不用先跟 dev 同步(ci land 会排进队列)
# 三平台全部单测每晚跑一次,红了开 issue;发版 PR 也全跑
# 部署 tree 已被 CI 覆盖,不再本机 verify --full;未覆盖才补(重型测试在 mini)
wechat-cc ci land <PR>
wechat-cc ci triage --wait --rerun --sha <合入提交>

# 以下由整合者在已验证的 dev 版本上串行执行
wechat-cc self ship                                            # 负载 → 网络守护 → 构建 → self deploy → 两条自检(红了回滚)
# self ship 更新的是跑命令的这台;日常主脑在另一台机器上时(2026-12-07 起是 homes-mac-mini)用 self ship-to,见 deploy.md「主脑在另一台机器上」
wechat-cc self ship-to homes-mac-mini                          # 这台签好整包 → 传过去 → 那头验 → 换包 → 健康门(红了自动换回);先 --dry-run
# 主人自己电脑上的桌面 app(改了界面才要):测试机编、这台签、这台装,不经 GitHub;install 不用每次问主人(2026-12-28 同意):完整测试过了、CC 空闲才装,装完告诉主人
scripts/own-app.sh build                                       # 打好签好,打印 app 在哪
scripts/own-app.sh install <app>                               # 备份 → 换包 → 查健康(起不来自动换回)
# 部署后主动自检:selftest phone / chat / workbench + 新路由闭环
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
