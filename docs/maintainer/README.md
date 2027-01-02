# Tendhearth CC 维护者手册

对外使用 **Tendhearth CC**，角色称呼为 **CC**。修改文案前先看[产品命名规范](../reference/product-naming.md)，不要把命令、包名、状态目录或发布标识一起替换。

给**维护这个仓库的 LLM**(也包括 CC 自己)看的一页索引。目标:任何一个新来的模型不靠人类的口头知识,也能跑完「改 → 验 → 部署 → 再验 → 推 → 看 CI」。

## 协作规则入口

以根目录 [AGENTS.md](../../AGENTS.md#三条硬规矩) 为准:各自分支和工作区开发,单一整合者合入 `dev`;`master` 仍只接受 squash PR。

## 多 agent 协作

两个 agent 可以同时改代码,但不能同时写同一个工作区。工作树负责隔离文件,整合者负责让两份改动最终一起成立。

1. **开工先分配。** 每个任务记录负责人、工作区路径、分支和起点提交,并明确本批的整合者。从已确认的 `dev` 提交创建独立分支和 worktree;已有别人使用的工作区不得接管。未指定整合者时可以开发和提交,不能自行开始共享部署或推送 `dev`。
2. **按职责拆任务。** 尽量让两个实现者修改不同模块。共享接口、数据库迁移和依赖锁文件提前约定负责人及先后顺序;确实需要修改同一处时,先完成的一方提交,另一方基于该提交继续。worktree 不会消除接口和行为上的冲突。
3. **交付可复核的提交。** 开发者交付分支、提交号、基线、改动范围、验证结果和已知限制。整合者在自己的集成工作区逐项合入,不去开发者目录修改文件。冲突退回对应负责人处理或由整合者明确接手,不能通过整文件覆盖来消除冲突。
   评审只报影响正确性的、跳过风格;动开机顺序 / 迁移 / 权限的再要一道没看过写代码过程的评审(Codex `review --base dev`)(见 [verify.md](verify.md#评审只报影响正确性的))。
4. **验证整合结果。** 分支各自通过不代表组合正确。用 `ci land` 把 PR 排进 dev 的合并队列:不用先同步 dev,队列把组合起来的结果跑一遍合并门,绿了才进;合完检查部署 tree 的 CI 覆盖;覆盖后无需本机 verify --full,随后部署和主动自检。纯文档改动检查差异、链接与规则一致性,无需构建部署。不得重写共享的 `dev` 历史,进 `master` 仍走 squash PR。
5. **运行环境也要分开。** worktree 不隔离端口、数据库、daemon、账号配置和已安装的 app。并行验证使用各自的测试数据目录和端口,不要连生产数据做试验。共享 daemon 的重启、桌面安装、部署和 `dev` 推送归整合者串行执行;自动 `self change` 也纳入这份安排。这是协作约定,不代表已有跨进程锁自动替你排队。

收尾只清理自己负责且已确认不再使用的分支和工作树。遇到集成工作区有未知改动或正在被别人使用,先交接,不能 `reset`、`clean` 或替别人 `stash`。

## 怎么加

- [加一个执行者](add-an-executor.md):一份事实(`executor-facts`)+ 一份能力(`provider-capabilities`)+ 两处构造,其余推导,漏了由测试点名。
- [加一个微信命令](add-a-command.md):一张表、顺序就是优先级;放哪一族(admin / mode / control / 文本命令)、族内两两互斥、路由快照怎么看。
- [加一个功能](add-a-feature.md):一个目录 + 一个模块(`src/features/<名>/index.ts`),路由自己挂、命令自己交;样板是日历。新功能只有这一种写法。
- [加一页](add-a-page.md):路由表一行(档位 / 令牌 / 宿主 / 链接 / 模块)、gen:routes 和要发版的那几格、错误码表、三端客户端怎么接、漏了哪步谁会红。

## 最短路径

```bash
# 0. 内循环:桌面/共用画面热预览 + 秒级单测(开发分支 git push 不拦截)
bun run dev:desktop                  # 改 apps/desktop/src 与 apps/app/src 自动重打 shared-ui.js 并热刷新
bun run verify --quick               # 跳过 tsc / depcheck,只跑改动牵连单测(几秒)

# 1. 同一方向攒批完成后在独立分支(或战役分支)合 dev:只跑一次 verify + 一个 PR
bun run verify                       # 只跑改动牵连到的;守卫在合并队列里跑(scripts/verify.ts 开头写了判法)
wechat-cc ci land <PR>               # PR 的 CI 绿了排进合并队列,队列里合并门绿才合入
# 部署 tree 已被 CI 覆盖就不再 verify --full;未覆盖才补,重型测试放 mini
cd apps/relay && bun run test        # 改了中继 / 协议包时(另有 test:e2e,见 relay.md)

# 2+3. 仅改了后台 daemon 时由整合者串行部署(纯前端/桌面界面改动不 ship 主脑、不跑 selftest;大改版期主脑按天班车更新)
wechat-cc self ship                  # 机器忙退 3、守护不安全退 5,都是什么都没动;--wait-min N 等机器闲
#   分步跑也行:build-sidecar → self deploy → selftest workbench --image --resume / selftest chat --resume(加 --keep 保留 scratch)
wechat-cc selftest phone                # 手机协议 v2 真机闭环(需开「出门也能用」),ship 不含它
# 部署后台后主动 selftest phone/chat/workbench + 新路由;4h soak 后台跑
# 只有改开机/关机/重启顺序才等 soak(--min-restarts 1)

# 4. 确认合入后的 tree 覆盖;无回执才等完整 CI
wechat-cc ci triage --wait --rerun   # 退出码 0 绿 / 1 真红 / 2 没运行或 gh 出错 / 3 是已知 flake

# 5. 自动自改也纳入整合安排,不与人工部署/推送并发(专用工作树 + 五道闸门 + 主人微信拍板)
wechat-cc self change "<需求>"       # --no-deploy 只合 dev;--list / --resume / --unhalt
```

第 4 步不再是人的判断:`ci triage` 自己拉日志、按「这轮动过的文件」分桶、对照 `src/cli/ci-flakes.json`,给出 `green / flake / real / unknown` 和一个退出码;`--rerun` 时已知 flake 会自动重跑,**第二次仍红一律算真红**。判不出来的 `unknown` 只打证据,绝不自动重跑。细则见 [ci-and-flakes.md](ci-and-flakes.md)。

任何一步失败都有机器可读的输出:`selftest --json` 给 `{ ok, checks: [{ name, ok, detail }] }`(`archived` 也是其中一项 —— 自检自己收尾没收干净同样算 FAIL),`self deploy` 失败会自己回滚并把 launchd 的退出原因打出来。部署完立刻自检是设计内的用法:接线窗口里的 503 由 CLI 自己等。

开关一览(手册里提到的每一个都真的存在):

| 命令 | 开关 |
| --- | --- |
| `self deploy` | `--binary` `--app` `--no-rollback` `--no-sign` `--allow-missing-plugins` `--health-timeout-ms` `--wait-tasks` `--force` `--json` |
| `self ship` | `--wait-min` `--max-load` `--skip-build` `--allow-off-dev` `--wait-tasks` `--force` |
| `selftest workbench` | `--executor`(必填) `--image` `--resume` `--json` `--timeout-ms` `--keep` |
| `selftest chat` | `--provider`(必填) `--text` `--resume` `--json` `--timeout-ms` |
| `ci triage` | `--sha` `--branch` `--wait` `--rerun` `--max-reruns` `--timeout-min` `--json` |
| `self change` | `<需求>` `--resume` `--list` `--unhalt` `--approve <id>` `--deny <id>` `--from` `--budget-usd` `--no-deploy` `--json` |
| `service repair` | `--no-reload` `--json`(app 搬家 / 改名后自修 LaunchAgent、hook、`~/.local/bin/wechat-cc`;见 app-rename-migration.md) |
| `cli status` / `cli upgrade <name>` / `cli rollback <name>` | `--check`(status)`--force`(upgrade)`--json` |

## 索引

| 文件 | 讲什么 |
| --- | --- |
| [deploy.md](deploy.md) | sidecar 构建、`self deploy`、inode 陷阱、launchd 崩溃循环怎么看、plist 为什么指主二进制 |
| [app-rename-migration.md](app-rename-migration.md) | 1.7.5 macOS 改名(`Tendhearth CC.app` / 主二进制 / sidecar):updater 原地安装的证据、首启自改名、`service repair`(LaunchAgent / hook / `~/.local/bin/wechat-cc`)、1.7.4→1.7.5 真机验证清单 |
| [release.md](release.md) | 给用户发版:四个人工步骤、两道 `release-signing` 批准、tag 镜像、R2 更新源;和 `self deploy` 的区别 |
| [verify.md](verify.md) | `selftest` 三种用法(workbench / chat / phone)、两种 token 分别够得着什么、必须主人在场的检查清单 |
| [butler-checkup.md](butler-checkup.md) | 本机编造题体检、成本估计、档案、探针与下步上下文预算接口；原生后端隔离限制 |
| [task-permissions.md](task-permissions.md) | 当前任务的同命令批准、脚本指纹与快照全文、微信 `yt` 码和失效边界 |
| [macmini-ui-lab.md](macmini-ui-lab.md) | 测试放哪台机器（xgz-mini 只跑不开窗口的、homebot 开窗口、homes 不跑）、离线验证入口、远端原生输入与系统授权的实际边界 |
| [desktop-notification-click.md](desktop-notification-click.md) | 桌面通知事项回跳、seen、平台限制与离线测试边界 |
| [notebook.md](notebook.md) | 本子的划掉、删除、离线缓存和备份边界 |
| [mobile-presence.md](mobile-presence.md) | 手机此刻、待处理入口、成果与回忆,断线提交和冻结资产的接线边界 |
| [ci-and-flakes.md](ci-and-flakes.md) | 合并门和每晚全量两档、Windows 排除清单的规矩、`ci triage` 与 flake 登记表、PR 与合并纪律 |
| [self-change.md](self-change.md) | 让 CC 自己改自己:五道闸门、修复轮上限、退出码、停机与 `--unhalt`、微信不通时怎么拍板(`--approve` / 桌面卡)、禁改清单、费用、微信「自改」 |
| [cli-auto-upgrade.md](cli-auto-upgrade.md) | 外部 agent CLI(claude / codex / cursor-agent / agy)自动升级:官方升级器、只在空闲时、升级后自检 + 协议烟测、自动退回与坏版本、`wechat-cc cli status\|upgrade\|rollback` |
| [reply-delivery.md](reply-delivery.md) | 回复交付只剩一条路(D3 删了 legacy / shadow 与 `reply_delivery` 回滚)、排查看哪几行日志 |
| [speech-audit.md](speech-audit.md) | S4 历史送达证据回填、只读对账与七天影子观察口径 |
| [migrations.md](migrations.md) | `user_version` 是计数、新迁移要改的三处测试、指纹与 `foreign_keys` 坑 |
| [practices.md](practices.md) | **干活的**规矩:动手前看什么、怎么证明、什么时候问主人(每条带出处)—— CC 自己跑开发时读的就是它 |
| [rules-from-real-machines.md](rules-from-real-machines.md) | 真机(而不是单测)抓到的规矩清单 —— 写代码前先扫一眼 |

## 协议包在哪

手机 ↔ 中继 ↔ 后台的加密与消息在 `packages/protocol`(`@wechat-cc/protocol`),API、向量再生、纯净规则见它的 [README](../../packages/protocol/README.md)。**新运行时接入(比如 RN app)一句话:实现 `ProtocolSocket` 五个方法(含 `onOpen`),把它交给 `makeProtocolClient`,自己别碰加密。**

## 加一条路由

桌面 `/v1/*`、手机 `/m/*`、设置页 `/set/*` 都一样:**在 `packages/protocol/src/routes.ts` 加一行,跑 `bun run gen:routes`**,生成物 `apps/desktop/src-tauri/generated/workbench-routes.json` 一起提交。档位、operator 等令牌的放行、打包版 / dev 代理白名单、手机链接令牌能不能走,都写在那一行里;daemon 的 `ROUTE_MIN_TIER`、`routeAllow`、`PHONE_ROUTES`、`LINK_*` 和 lib.rs / `workbench-proxy.ts` 都从它推出来。字段说明在文件头,规矩见 [rules-from-real-machines.md](rules-from-real-machines.md#路由登记)。

**链接令牌(`/set` 链接里 10 分钟的 `t…`)的范围 = 链接页面实际调用的路由**(架构复查 10-21 理念 2「权限跟着入口走」)。链接页面是手机网页 `apps/mobile/src`、设置页 `src/features/phone/settings-panel-html.ts`、中继壳页 `relay/pset.src.html`,外加 App 与 `selftest phone` 配对那一步;`scripts/link-routes-from-source.guard.test.ts` 扫这些源码,要求 routes.ts 里 `link: 'read' | 'write'` 的集合与扫出来的**相等**,不靠人逐条判「这条算不算私事」。所以:
- **给链接页面加一条调用:先写进页面,守卫会红着告诉你去 routes.ts 开哪一行(写 `reason`)。**页面删掉一处调用,守卫也会红着让你把那条收成 `'none'`。
- 页面里只在设备令牌下才走的调用(`isDevice` 分支),在调用前紧挨着写 `/* link-scan: device-only */`,不计入链接范围。
- 扫描器认不出的调用形状(路径先放进变量、`method` 不是字面量……)直接报错,不会静默跳过;认得哪些形状写在 `scripts/link-routes-scan.ts` 文件头。

## 为什么有这份手册

2026-09 那几天,四个功能的闭环里单测一个真 bug 都没抓到,全靠真机 smoke;而 smoke 是临时写的脚本、部署是手工 `cp`、规矩全在控制器的私人记忆里。手册 + `selftest` + `self deploy` 就是把这三段搬进仓库。

真机报文也在仓库里:`src/test-support/fixtures/cursor-acp-2026-09-17.jsonl`(脱敏后的 cursor-agent ACP 报文),回放契约测试 `src/adapters/executors/acp/fixtures.test.ts`,重新生成用
`bun scripts/acp-fixture-from-transcript.ts <transcript.jsonl> src/test-support/fixtures/cursor-acp-2026-09-17.jsonl`。

## 旧路由退休证据（P3h）

`wechat-cc routes retire-check [--json]` 只读 `<stateDir>/route-usage.json`，不连 daemon、不打开数据库、不删别名。
每条旧键的结构化条件在 `WIRE_ROUTE_ALIASES.retirement`：App ≥ build 3（P3f），网页 P3g；桌面 P3e 的发行版本尚未确定，`minimum: null` 必须阻止退休，发版时由整合者登记真实版本号。

daemon 按 UTC 日记录客户端种类、构建/版本、别名键、次数，同时记录新键请求与隧道保活的活跃版本；不存设备标识、令牌、查询参数或正文。只留最近 30 天（保守包含边界日），使用独立小文件原子写入，不需要迁移。旧 App 没报 build、旧桌面没报版本、缓存网页没带 P3g 标记均记 `unknown` 并阻止退休。selftest 用单独的构建标记，不冒充 App。

首次观测不足 30 天、文件缺失或损坏、对应客户端版本未达到门槛、近 30 天仍有调用，命令均输出保留与原因。升级前出现过的旧版本也保留到它退出窗口，避免把一次新版本请求当成所有设备已升级。观测文件重建会重新等待 30 天。每次只按输出另开 PR 删除一行；本功能没有删除任何路由。
