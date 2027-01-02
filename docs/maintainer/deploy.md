# 部署(macOS / launchd)

**合并队列绿 = 合入门 = 部署门**:只用 Linux,跑守卫、高风险单测和端到端;三平台全部单测每晚一次、发版前一次(2026-12-23 起,规矩和来历见 [ci-and-flakes.md「两档」](ci-and-flakes.md#两档合并门和全量))。

部署前不再本机 `verify --full`,除非部署的 tree 没被 CI 跑过;这时先补验证,重型测试放专用 Mac mini。部署后主动跑 `selftest phone`、`selftest chat`、`selftest workbench` 和本次新增路由的闭环。4h soak 后台跑,只有改开机/关机/重启顺序才等待它,并用 `--min-restarts 1`。

只讲 macOS。Windows / Linux 没有 `self deploy`,那边照旧手工装包。

**这些命令更新的是跑命令的这台机器。** 2026-12-07 起日常主脑在另一台机器上,`self ship` 更新不到主脑。给主脑更新用 `self ship-to`,见下文[主脑在另一台机器上](#主脑在另一台机器上2026-12-07-起)。

## 正常流程

```bash
cd apps/desktop && bun run build-sidecar && cd -
wechat-cc self deploy            # 缺省:自动挑本机架构的二进制、失败自动回滚
wechat-cc self deploy --json     # 机器可读
```

> 1.7.5 起 macOS 的包叫 `Tendhearth CC.app`,主二进制 `Tendhearth CC`,sidecar `tendhearth-cc-cli`;老安装 / 回滚后还是 `wechat-cc.app` / `wechat_cc_desktop` / `wechat-cc-cli`。下文的 `<sidecar>` 指包里实际那个名字,`self deploy` 自己会挑。改名迁移见 [app-rename-migration.md](app-rename-migration.md)。

可用开关(spec §3):`--binary <path>`(源码模式缺省 `apps/desktop/src-tauri/binaries/tendhearth-cc-cli-<arch>-apple-darwin`,老 checkout 回落 `wechat-cc-cli-…`,`arm64→aarch64`、`x64→x86_64`;**打包版里必填**)、`--app <path>`(缺省从 LaunchAgent plist 的 `ProgramArguments[0]` 推;它指的文件已经不在 ⇒ `launchagent_stale`,先打开一次 app 或跑 `<sidecar> service repair`)、`--no-rollback`、`--no-sign`(见下「签名」)、`--allow-unsigned`、`--allow-missing-plugins`(插件门红了也放行,记 detail + 日志;给本来就没插件的机器,不必永久 `plugin disable`)、`--health-timeout-ms N`(缺省 60000)、`--wait-tasks`、`--force`(见下)、`--json`。

### 在跑的交办任务（2026-11-09）

`self deploy` 改文件之前、`self ship` 构建之前都会查询交办任务；构建后进入底层部署时再检查一次。使用 operator token 读取完整分页，列出仍在工作的任务 id、标题与阶段。已答复且没有后台工作或待决问题的保留会话，是可中断点，不阻挡部署。

- 交互运行：有任务在跑时选择「等它们到可中断点 / 强制继续」，回车默认等待。每轮最多等 20 分钟，到点再问；输入 `force` 强制继续，输入「取消」或 `q` 结束部署。
- 非交互运行：有任务在跑时必须明确加 `--wait-tasks` 或 `--force`。前者最多等 20 分钟，超时非零退出，任务仍继续运行；后者列出任务后继续。两个选项互斥。
- 读不到任务状态会拒绝部署；修复未运行的 daemon 时可明确用 `--force`。从 `<sidecar>.prev` 回滚始终保留救援通道，不被任务等待阻挡。

这道门不关闭任务，也不封住新任务入口。若检查后又来了任务或选择强制部署，部署的优雅关停会把被打断的原运行身份写进状态目录的 `workbench-restart-continuations.json`，任务错误记为 `daemon_restarted`。关停开始仅保存准备记录；只有旧写者 `close()` 确认成功（或该轮明确从未调用 spawn）才升级为可续接。关停中崩溃、第二次停止信号或缺证明的旧格式记录，都进入「执行程序没确认退出」的主人确认流程；本轮已知进程组供现有退出守望核对，空组清除上轮残留证据。新 daemon 仅消费已确认记录一次，沿原生会话发一轮「CC 重启打断了上一轮。先检查停在哪里，再接着完成原任务。」；请求 id 由原运行身份生成，重复投递不会开第二轮。

主人已经停止（包括关停等待 close 时停止）、归档、有新输入或新运行的任务不会被旧凭据唤醒。续接绑定原目录的设备/inode 身份，路径被替换时不派发。执行程序尚未确认退出、或重启时仍有待批准/待回答事项时不自动续接；原生会话无法恢复也不擅自新开，时间线说明需要确认后继续。明确仍在排队、从未开始执行的首请求保留原要求和材料重新派发，不使用历史重开令牌。执行者开机探测尚未成功时，凭据留盘，等它登记后再试一次。

只有有新鲜部署重启标记的关停会留下续接凭据，普通关机/取消及无凭据的开机对账仍不重跑。已经运行着旧版本 daemon 的首次升级，没有这份关停凭据时无法补造自动续接。

它按顺序做六件事(钥匙串里有 Developer ID 时再多两步,见「签名」):

1. **preflight** —— 新二进制存在、可执行、`--version` 退出 0(5s 上限)。不过就一个文件都不动。
2. **stage** —— `copyFile(new, <sidecar>.new)` + `chmod 755`。**在 backup 之前**,理由见下面「回滚别把备份吃了」。
3. **backup** —— `<sidecar>` → `<sidecar>.prev`。两种情况**故意不覆盖** `.prev`(都算这一步成功):
   - 这次装的就是 `.prev` 自己(`--binary <sidecar>.prev`);
   - 当前 sidecar 自己 `--version` 都过不了(崩溃循环 / 被 SIGKILL)—— 拿一个坏的去盖掉最后一个好的备份,等于把唯一的退路删了。这时步骤详情写 `kept previous backup: current sidecar is broken`。
4. **swap** —— `rename(<sidecar>.new → sidecar)`。**必须换 inode**,见下。
5. **restart** —— `launchctl kickstart -k gui/$(id -u)/com.wechat-cc.daemon`。
6. **health** —— 等 `~/.claude/channels/wechat/internal-api-info.json` 的 mtime 晚于 kickstart 时刻,再用 **file token** `GET /v1/health` 拿 200。`version.cli` 跟 preflight 那个版本串**对不上只记一条 detail 警告,不判失败**(daemon 报的构建元信息跟 sidecar 的 `--version` 串本来就可能不同形)。回滚那一次的健康门比对的是**旧版本**(backup 那步顺手探到的 `<sidecar> --version`),所以回滚成功不会冒出一条假的 version mismatch。

另外两步(2026-09-30,见下「内置插件」):重启之前 **plugins_source**(登记插件来源,永不致命);健康 200 之后 **plugins**(daemon 报了 `health.plugins` 才有这一步:先等它从 `null` 变成对象;「该在的」= 登记来源时记下的插件名 ∪ `plugins.json` 明确开着的 − 明确关掉的,其中有没被发现的,或登记的来源里已经一个插件都没有 ⇒ 红,走回滚;`--allow-missing-plugins` 放行)。

健康门不过 ⇒ 自动回滚(同样 copy+rename 换 inode)+ 再 kickstart + 再等健康;无论回滚成不成,都会打印 `launchctl print` 里的 `last exit reason` / `runs` 和 `launchd.err.log` 尾 40 行。退出码:成功 0,失败(已回滚)1,回滚也失败 3,平台不对 2。

## 一条命令走完:`wechat-cc self ship`(2026-10-23)

整合者合完一批以后用它,不再手敲「构建 → 部署 → 两条自检」四步。顺序就是该检查的顺序,**什么都还没动的时候**先问能不能动:

0. **装的是哪棵树**:工作区有未提交的改动 ⇒ 不装,退 6(没有开关能放行);HEAD 不是 `origin/dev`(先 fetch)⇒ 退 6,真要试一条分支加 `--allow-off-dev`,会照实打出 HEAD 和 origin/dev。不查的话 soak 会把一条功能分支的版本当 dev 报。在整合者自己那棵 detached、站在 origin/dev 上的树里跑。
1. **负载**:1 分钟负载 / 核数 > 1.0(`--max-load` 改)⇒ 不动,退 3。`--wait-min N` 每分钟再看一次,最多等 N 分钟。满载下自检超时会被当成真红、白白回滚(2026-10-22 主人玩游戏 + Xcode,load 328)。它看的是「机器给不给得出公正的判决」,不是「主人在不在」。
2. **网络守护**:读不到、或开着但不安全 ⇒ 不动,退 5。自检要调模型,直连会封号;部署完才发现跑不了自检,只能回滚。
3. **交办任务**：按上述等待规则处理，没到可中断点或状态未知 ⇒ 构建前退 3。随后**构建 sidecar**(`--skip-build` 跳过)⇒ 红退 4。
4. **`self deploy`**(上面六步,它自己红了自己回滚)⇒ 红退 1。
5. **自检**:工作台 + 对话,跟自改同一套,执行者 / 供应商取 agent-config 的 `self_change.selftest_executor` / `selftest_provider`(缺省 claude)。红 ⇒ 回滚到 `.prev`,退 2。
6. 绿 ⇒ 退 0,提示过几个小时看 `self soak`。

自改流水线的 deploy 步过的是同一道门:机器忙最多等一个小时,还忙就 `machine_busy`;守护不安全就 `network_unprotected`。两种都停在 deploy、不推 `fail_streak`,`--resume` 接着来。

## 合完自动部署

维护用 macOS 可以在 `dev` 的 CI 通过后自动部署，默认关闭。在源码工作区运行 `wechat-cc self autoship --enable` 会记下仓库地址。打包版也可从 `self_change.repo_url` 或已有中枢仓库查到地址。自动轮需要 `git`、`gh`、`bun` 和 `rustc`，以及访问仓库和 GitHub Actions 的权限。

- `wechat-cc self autoship --disable` 关闭自动部署，已启动的轮次会在备份与换盘前的最终复核中重读开关。
- `wechat-cc self autoship --status` 显示上次有效结论、当前跳过原因、暂停原因、未完成事务与停机状态。窗外另显示下次窗口。
- 独立配置文件为 `$STATE_DIR/self-change/autoship-config.json`，由 CLI 原子写入，权限为 0600。`auto_ship_interval_min` 缺省 20 分钟，最短 5 分钟。时间窗缺省为本地时间 01:00–07:00，含起点、不含终点；窗外但这台电脑已经 `auto_ship_idle_min`（缺省 30、最少 5）分钟没人碰过键鼠，也放行，探不到空闲时长按「有人」算。加这一条是因为 Mac 夜里多半睡着，睡着时 daemon 的定时器不走，只认夜间窗几乎装不上（2026-11-28 实测：03:03 装完一次后，到 04:29 一轮都没起）。用 `"auto_ship_window": {"start": "22:30", "end": "04:15"}` 可配置跨午夜窗口。手动 `self ship` 全天可用。daemon 每分钟重读配置。上一个 detached CLI 活着时，定时器继续等它退出。`wechat-cc self autoship` 的部署轮由 daemon 拉起，终端可直接运行带管理选项的命令。

每轮只尝试拿一次自改的中枢互斥锁，再尝试部署锁。遇到活跃的自改锁、残留的锁或接管标记，只跳过并在 `--status` 记录原因。准备失败也会暂停并通知一次，例如中枢 `origin` 与配置不符、建不了工作树或工作树有改动。修复后用 `--unhalt` 恢复。短暂 fetch 失败留给下一轮重试。

只有发起轮次的打包 daemon 与已加载的日用 LaunchAgent 匹配时才继续。CLI 通过本地 API 验证 PID、启动时间、状态目录和 sidecar 路径，再核对 LaunchAgent 的启动程序和当前 PID。源码和独立实例的跳过原因记在状态里。

自动轮 fetch `origin/dev` 后，要求已装 sidecar 的提交能确认为它的祖先。已是顶端、tree 相同或只有 Markdown 差异时结束。候选 SHA 必须有已绿的 dev 推送轮，包含 CI 明确复用队列回执的轻量轮。CI 红按 SHA 只尝试通知一次。部署失败记录包含 Git tree 和忽略 Markdown 后的内容指纹，相同 tree 或只改 Markdown 的候选继续跳过。自改部署相关失败，以及已知构建来源的手动 ship 自检或换盘后的健康、插件、拉消息门失败，共享该记录。账本故障使自动轮暂停并报告原因，部署结果、失败计数及通知照常处理。`--unhalt` 保留有效账本，遇到损坏内容时备份原文件后重建。

构建使用 `<workdir>/autoship` 中钉住候选 SHA 的工作树。负载、网络守护、交办门放行后运行 `bun install --frozen-lockfile` 并构建。签完暂存产物后，在备份与换盘前做最终复核。先核对远端 dev 顶端、工作树和已装版本。临门 fetch 上限为 25 秒，刷新失败或远端顶端变化时放弃本轮。再检查交办和负载，查询发起轮次的 daemon 有无在途会话、后台工作或关机，并确认网络守护放行。CLI 最后重读开关和时间窗。复核拒绝时清理暂存文件，安装文件和 `.prev` 保持原样，重启次数为零。复核通过后备份、换盘、重签整包并重启，再跑健康门和自检。

换盘后，打包 daemon 的自重启定时器可能先发现 inode 变化并由 launchd 拉起新版。结果同样是新版在运行，部署健康门和自检照常执行。

构建、部署或自检失败经 daemon 向主人尝试通知，带 SHA、阶段、回滚结果和当前版本。连续两次此类故障停机，成功或 `--unhalt` 清零。上次有效结论写入 `autoship.json`，当前跳过写入 `autoship-skip.json`，停机与计数写入 `autoship-state.json`，均在 `$STATE_DIR/self-change/`，原子写、0600。自改停机单独解除。`self change --no-deploy` 只限制这条自改，合入的提交仍可能被自动部署。

### 已知限制

- 评审 7：构建产物与健康门还没有用完整目标 SHA 做强绑定。
- 最终就绪查询是一次快照（最终复核也重读时间窗和空闲时长）。从复核通过到 launchd 执行重启，仍有备份、换盘和整包重签的间隔。这期间 daemon 仍可能收到新工作或开始关机；空闲放行时主人也可能正好回来，配置也可能变化。临近窗口终点放行的轮次可能在终点之后完成重启。
- 自改入口自己的 PID 锁仍沿用既有回收方式。`--unhalt` 只取部署锁。自改锁或 `lock.steal` 残留需要另行确认处理。
- 部署 CLI 被强制终止时，SQLite 锁由操作系统释放，已启动的系统命令可能短暂继续。已经进入换盘阶段的事务会留档，需要检查安装和备份。
- 评审 11：通知去重先落盘，当前没有待投通知账和补投。
- 评审 12：不同克隆对旧 sidecar 的短 SHA 可能有不同解释。
- 直接手动运行 `self deploy` 时，CLI 无法确认二进制的构建来源。健康门失败会走部署自身的回滚流程，共享部署失败账本不记这次失败，同一构建内容仍可能被自动轮选中。

## 部署完稳不稳:`wechat-cc self soak`(2026-10-23)

以前「部署后跑满一整天才合下一步」,大半是空等。现在看信号:从日志里最后一次 self deploy 的重启算起,有没有意外重启、`[MODULES]` 失败 / 降级、`uncaughtException`、开机失败、关机被迫退出;健康接口上子系统、心跳、拉消息是不是都好。够时长(缺省 4 小时)且干净 ⇒ 退 0;有异常 ⇒ 退 1;还不够时长 ⇒ 退 2。只读。

- 改到开机 / 关机顺序的(核心链那几步):`--min-restarts 1`,要求部署后至少优雅重启过一次 —— 没重启过,关机那条路这一版就没走过。手动走一次:`launchctl kickstart -k gui/$(id -u)/<label>`(整合者做,别的执行者不碰真机 daemon)。
- 日志轮转掉了部署那一行 ⇒ 判红并让你 `--since <ISO>`。
- 风险大的一步要更久,就 `--min-hours 24`;时长只是其中一条。

## 主脑在另一台机器上(2026-12-07 起)

日常主脑 2026-12-07 从主人的 MacBook 搬到了另一台 Mac。那台跑的是签名的 `Tendhearth CC.app`(LaunchAgent 指 `/Applications/Tendhearth CC.app/Contents/MacOS/Tendhearth CC --daemon run --dangerously`),不是源码。要这样的原因见[设计稿](../superpowers/specs/2026-12-07-hub-watchdog-and-screen-design.md)(#1198、#1199):权限框和系统设置里只该出现「Tendhearth CC」;launchd 起的裸 `bun` 没有文件夹权限,12-07 就是卡在一个没人点的权限框上整台停摆。

三件事因此和上文不一样:

- **`self ship` / `self deploy` 更新不到主脑。** 它们换的是跑命令那台机器上的 sidecar。
- **主脑那台没有签名证书。** Developer ID 证书只在 MacBook 的钥匙串里,所以包要在 MacBook 上打好、签好,再传过去。
- **主脑那台的自动部署是关的**(`<stateDir>/self-change/autoship-config.json` 里 `auto_ship: false`)。没有证书,自动轮只会被「不签却往 Developer ID 封好的包里换」那道闸拒掉。

### 现在怎么更新:`self ship-to`(2026-12-13 起)

整合者在有证书的那台(现在是 MacBook)上,站在已验证的 `origin/dev` 提交的 detached 工作树里跑。把 `$brain` 设为主脑的 SSH 别名。

```bash
wechat-cc self ship-to "$brain" --dry-run   # 演练:打包、签名、传过去、在那头验完就清掉,不换包
wechat-cc self ship-to "$brain"             # 真换
wechat-cc self ship-to "$brain" --status    # 读那台最近一次换包的结果
wechat-cc self ship-to "$brain" --rollback  # 换回 <包>.prev
```

它依次做:

1. **本机把关。** 工作树干净,HEAD 就是刚 fetch 的 `origin/dev`(试分支加 `--allow-off-dev`;fetch 失败按取不到算,不拿缓存的 dev 冒充)。本机要有 Developer ID 证书和 `entitlements.plist`,这条命令没有 `--no-sign`。
2. **只读摸底那台。** 同架构;已装包在,不是链接;LaunchAgent 指进这个包;签名团队和本机证书一致(不一致换过去会丢系统权限);暂存目录和已装包同卷;可用空间不少于 1 GB;一分钟负载不超过核数 × `--max-load`(缺省 1.0);读出现在的版本。
3. **打包。** `build-sidecar`(`--skip-build` 用已有的)。把本机已装的 `.app` 复制到临时目录当底包(`--base-app` 另指),换进新 sidecar 和两个 onnx 动态库,签名,把签好的 sidecar 复制到包外面探 `--version`(必须带 HEAD 的短提交号;不从包里执行,原因见下文「2026-12-15」),摘掉底包上钉着的公证票据(`Contents/CodeResources`,有才摘),重封,整包 `codesign --verify --deep --strict`。签名和重封跟 `self deploy` 是同一份代码。
4. **传。** 算整包清单哈希(每个文件的路径、权限、sha256,链接记目标),先在那头把已装的包克隆到旁边的 `.tendhearth-cc-ship/<版本>-<哈希前 12 位>/` 当底子,再用 `rsync` 经 SSH 只补不一样的(2026-12-29 起;两版之间实测传 11.7 MB,整包是 242 MB)。以前每次整包 `tar`,那天回家的线只有约 60 KB/s,十分钟传不完,更新断在这一步。最多传 30 分钟,60 秒没有动静就停。
5. **在那头验。** 用暂存包自己的 CLI 重算清单哈希、验签、探版本,三样都对才往下。`--dry-run` 到这里为止,清掉暂存,退出 0。
6. **换包。** 由那头一个脱离 SSH 会话的进程做(`self adopt-staged`,隐藏命令,别手工跑):拿部署锁(和那台的 `self deploy`、自动部署是同一把);有遗留事务就拒绝;有在跑的交办任务就拒绝;写事务记录;已装包改名成 `<包>.prev`(原来的 `.prev` 先挪成 `.prev.old`,新包健康后才删);暂存包改名进来;留「计划内重启」纸条后 `launchctl kickstart -k`。
7. **健康门。** 和 `self deploy` 是同一个,另外要求健康接口报的版本正好是这次的版本;插件、轮询也要过。**红了自动换回**:新包留成 `<包>.failed-<时间>`,`.prev` 换回来,再重启,再过一遍健康门。
8. **回报。** 结果原子写进那台的 `.tendhearth-cc-ship/<本次 id>.json`(`latest.json` 指向最近一次,同名 `.log` 是换包进程的输出)。本机每 2 秒经新的 SSH 连接读一次,最多等 5 分钟;这期间连接断了不算失败。读到结论后把暂存目录清掉。

退出码:

| 码 | 意思 |
|---|---|
| 0 | 换好了(或演练通过) |
| 1 | 换包失败。多半已经自动换回,看输出里的 `rolledBack` 和 `rollback_health` |
| 3 | 那台忙:负载高、有交办任务在跑,或另一条部署持着锁。什么都没换 |
| 4 | 构建失败 |
| 6 | 工作树不合适(脏,或不在 `origin/dev` 上) |
| 7 | 摸底没过。什么都没动 |
| 8 | 结果未知:5 分钟没读到结论。换包可能还在进行,也可能已经做完,用 `--status` 查,别急着重跑 |

和 `self ship` 不一样的地方:

- **不跑两条自检,也不等 soak。** `selftest` 和 `self soak` 看的是跑命令的这台。换完以后在主脑上按下面那几项看。
- **不查网络守护。** `self ship` 查它是因为部署后的自检要调模型;这里没有自检。
- **底包取自本机已装的 `.app`**,所以主程序(Tauri 壳)也会换成本机这一份。2026-12-13 核对:两台的主程序去掉签名后逐字节相同,换过去变的只有 sidecar 和两个动态库。本机的桌面 app 升级以后,壳会跟着换过去;不想带过去就用 `--base-app` 指一份和主脑相同的包。
- **`.prev` 留在 `/Applications` 旁边**,重启不会丢;每次成功只留上一包。`.failed-<时间>` 不会自动清,核对完手工删。
- **遗留事务**的提示会写明这是整包换包:在那台把备份整包改名回去再重启,或在这台 `--rollback`;处理完跑 `self autoship --unhalt`。

换完在主脑上看:`--version` 是新提交;日志里轮询起来了,中继登录成功,有 `[STALL] watchdog armed`;插件是 enabled + ready;「手」连回来了;`/v1/health` 正常。

**第一次真换(2026-12-13,`303ccdac0` → `7e1fb7de9`)**:先从 dev 演练一遍(`--dry-run`,全过),紧接着真换(`--skip-build`,用演练刚打的 sidecar),从敲命令到读回结果 2 分 18 秒,退出 0。事后在主脑上另外核对的:

- `--version` 和 `/v1/health` 都报 `1.8.14 (7e1fb7de9)`;整包验签过,Team 没变;launchd 里是新的 pid
- 插件 7/7 ready,轮询 1/1;日志里旧进程停轮询到新进程起轮询隔了半秒;中继登录成功、「手」连回、`[STALL] watchdog armed` 都在启动后 4 秒内
- 启动通知按计划内重启跳过了(`skip startup notify: planned restart (self-deploy)`),没有给微信发消息
- **屏幕录制和文件夹权限换包后仍是「已允许」**(同一个 Team、同一个 bundle id 重签,系统授权跟着走;这也是第 2 步要核对签名团队的原因)
- 旧包在 `/Applications/Tendhearth CC.app.prev`;暂存包清掉了,`.tendhearth-cc-ship/` 里只剩这次的结果 JSON、日志和 `latest.json`;没有遗留事务
- 换包后两个半小时复查:版本没变;daemon 里每半小时一次的自检会话照常出现(换包后 5 次);日志里没有换包带来的新错误

没验的:没有让主人发一条微信看它回(那次没人在场);「健康门红了自动换回」只有单测,没有在真机上触发过(要先送一个起不来的包过去)。

**回滚演练(2026-12-14 01:10 UTC,第一次真换的同一天晚些时候,同一台,`7e1fb7de9` → `303ccdac0` → `6ea7cb1e4`)**:`--rollback` 从敲命令到读回结果 6 秒,退出 0,`rollback_health` / `rollback_plugins`(7/7)/ `rollback_polling`(1/1)都过;轮询停了不到半秒,启动通知同样按计划内重启跳过,系统权限还是「已允许」。随后照常 `self ship-to` 换到当时的 dev(3 分 41 秒,含构建),主脑回到最新。演练里看清的几件事:

- **回滚不过交办门、不看负载**,是有意的(救援通道不该被任务挡住)。所以**演练**之前要自己先看:主脑上没有在跑的会话和交办(`/v1/health` 的 `sessions_live`、`/v1/workbench` 里没有 queued / running),两个版本之间没有数据库迁移(`git diff --stat <旧> <新> -- src/lib/db/migrations`)。
- **回滚以后没有 `.prev` 了**:被换下来的那一包改名成 `<包>.failed-<毫秒时间戳>` 留在 `/Applications`,没有东西会自动清它。下一次 `self ship-to` 会用当时装着的包重新做一份 `.prev`。那次把 `.failed-…` 挪进了主脑上的 `~/tendhearth-cc-rollback/`(和更早那包放一起),`/Applications` 里只留 `.prev`。
- **回滚后的包自己起不来,不会再自动换一次**:结果里 `ok: false`,事务留着。那时把 `.failed-<时间戳>` 手工改名换回去再重启(上面手工步骤的第 6 步),处理完跑 `self autoship --unhalt`。
- 回滚用的是主脑上**已装的** CLI 里的 `self adopt-staged`,所以装着的那包得有这个命令(`7e1fb7de9` 起有);往前更新用的是新包自带的 CLI,不受这个限制 —— 回滚到没有这个命令的老包以后,照样能用 `self ship-to` 更新回来。

**2026-12-15,演练停在本机打包那一步,主脑没动,但整合者那台的屏幕上弹了系统确认框**:

- 现象:`✗ sign … signed binary fails --version (exit null — killed or timed out after 30s)`。同一个签好的文件放在包外面,0.7 秒就返回。
- 原因:探测是从临时底包的 `Contents/MacOS/` 里执行 `<sidecar>.new`。那一刻整包的封条是破的(多了 `.new`,原生库也换了)。系统日志里 `syspolicyd` 依次记了 `SecCSResourceAdded`(-67054)、`GK evaluateScanResult: 3`、`Prompt shown … waiting for response`,`CoreServicesUIAgent` 弹出确认框,进程停在加载阶段等人点。
- 为什么 12-13、12-14 没撞上:那两次的底包是本机重封过、没公证的(`spctl` 报 Unnotarized Developer ID,没有钉票据);这一次整合者那台装的是公证过的发行版。公证过的包封条破了,系统才弹框。这一条是对照两份底包得出的,没有做过只改这一个变量的实验。
- 改法:签完的 sidecar 复制到包外面再探(签名在二进制里,复制件是同一份代码);重封前摘掉底包上已经对不上的公证票据,传过去的就和前两次是同一种包。
- 弹出来的框关不掉:结束 `CoreServicesUIAgent` 后系统会把它重新弹出来,只能由坐在那台电脑前的人点掉。所以**不要从封条破着的 `.app` 里执行任何东西**,在有人用的电脑上尤其如此。
- **`self deploy` 还有同样的隐患,没改**:它把 `<sidecar>.new` 暂存在已装的包里,备份那一步紧接着在封条破着的时候探现役 sidecar 的 `--version`。已装的包是公证过的发行版时,可能弹同样的框。现在没有哪台机器走这条路(主脑用 `self ship-to`,整包换);要在装着发行版的机器上跑 `self deploy` 之前,先把这一处改掉。

**2026-12-15,演练时传包传到一半,笔记本睡着了。** 整合者的笔记本在用电池,`caffeinate -s` 这时拦不住睡眠。SSH 断了,清暂存那一步也连不上主脑。连接恢复后,在主脑上手工删掉这次只传了一半的 `.tendhearth-cc-ship/<版本>-<哈希>/` 目录,再重跑演练。这次失败和代码无关。建议接上电源再跑,或者跑的时候别合盖。

**2026-12-15,主脑换到 1.8.17。** 这是第一次用公证过的发行版作底包,整合者的笔记本上装的是 1.8.16。上文「演练停在本机打包那一步」的问题修好后(#1237),从修复分支演练一次通过。合入后从 dev 的 `e46d7cc76` 再演练一次、真换一次,都通过了。本机系统日志里没有 `Prompt shown`。

换包后主脑报 1.8.17,整包验签通过,签名团队没变。插件 7/7 ready,轮询 1/1,中继登录成功,已接的手连回来了。日志里有 `[STALL] watchdog armed`,启动通知按计划内重启跳过。**这次没复查屏幕录制和文件夹权限。**

### 命令用不了时的手工步骤(12-07 到 12-09 这样做了五次)

`self ship-to` 出来以前,整合者照下面的顺序手工做;命令自己坏了的时候还可以照这个来。顺序来自当时的运维记录(步骤 2 里的那次探测是记录里没写、但该做的);具体命令行没有留档,以 `src/cli/self-deploy.ts` 里 sign / seal 两步的参数为准(见下文[签名](#签名换完-inode-顺手用-developer-id-重签2026-09-28))。

1. **在有证书的机器上打包。** 在站在已验证的 `origin/dev` 提交上的 detached 工作树里跑 `cd apps/desktop && bun run build-sidecar`。
2. **拼包并签名。** 复制一份已装的 `Tendhearth CC.app`,把新 sidecar(`tendhearth-cc-cli`)和两个 onnx 动态库(`libonnxruntime*.dylib`、`libonnxruntime_binding.dylib`)换进去,用和 `self deploy` 一样的参数给 sidecar 签名、再重封整个 `.app`。签完要在本机探一次 `--version`(`self deploy` 自己会探,手工时靠人记得):hardened runtime 下缺 entitlement 的 sidecar 会被内核直接杀掉,一行日志都没有。
3. **传过去并核对。** 整包经 SSH 传到主脑那台(直连超时就走 NAS 那条 rsync 路),两头比 sha256。包是 128 MB 左右。经 SSH 传的包不带隔离属性;没有公证,launchd 启动不受影响。
4. **留旧包、换包、重启。** 把正在跑的包挪成 `.prev`,新包放进 `/Applications`,重启 daemon。重启要从脱离当前 SSH 会话的进程里发,否则连接一断命令跟着没了。停机 3 到 20 秒。
5. **验。** `--version` 是新提交;日志里轮询起来了、中继登录成功、`[STALL] watchdog armed`;插件是 enabled + ready;「手」连回来了;`/v1/health` 正常。再让主人发一条微信看它回。
6. **回滚。** 把 `.prev` 换回 `/Applications` 再重启。当时还留着把主脑搬回 MacBook 的退路(主脑那台 `service stop` 并 `launchctl disable`,MacBook 上 `launchctl enable` 再 `bootstrap`)。这套做法不适用于下文[已接成手的电脑](#一台以前当过主脑的电脑)。

2026-12-13 核对(`self ship-to` 第一次真换之前):主脑跑的是 `1.8.14 (303ccdac0)`,Team `9Y6JAPDP7A`,`.prev` 在 `/tmp/Tendhearth CC.app.prev`。当天换到 `7e1fb7de9` 以后,`.prev` 在 `/Applications/Tendhearth CC.app.prev`;`/tmp` 里那份是更早的包,机器重启后就没了。

### 手工这条路比 `self deploy` 少了什么

`self deploy` 的保护是一次次事故换来的,手工这条路一样都没有(`self ship-to` 补上了前四条,以及最后一条里的负载和交办任务两道门;自检、soak 和网络守护它也没有,原因见上):

- 没有部署锁和事务记录,两个人同时换包不会互相拦。
- 没有健康门,也不会在健康门红了以后自动换回 `.prev`。
- 没有换包前的那次 `--version` 探测把关(步骤 2 的探测靠人记得做)。
- `.prev` 放在 `/tmp`:机器一重启就没了。**下次换包前先确认 `.prev` 还在,最好挪到 `/Applications` 旁边。**
- `selftest phone / chat / workbench` 和 `self soak` 看的是跑命令的那台,不是主脑。
- 负载、网络守护、在跑的交办任务这三道「现在能不能动」的门都没查。

## 不是主脑的电脑上也跑一个后台(小岛要用,2026-12-14)

屏幕顶上的小岛([设计稿](../superpowers/specs/2026-12-14-island-design.md))画的是**这台电脑自己的后台**登记的终端会话。主脑在另一台机器上时,人坐着的这台要有自己的后台,终端的 hook 报给它,小岛才有东西画。做法是把这台作为「手」接到主脑,不需要新的运行模式。

> **2026-12-14 第一次在当过主脑的 MacBook 上试,停在原来的第 2 步(挪旧状态目录)之前。** 目录还有别的任务在用。没挪东西,没出邀请,主脑没动。这台电脑只把桌面 app 从 1.8.14 换到 1.8.16,旧包留作备份,没开桌面窗口。从没装过 CC 的那条路还没在真机上走过。
> 12-15 给手另用一个新目录,接上了。见下文[一台以前当过主脑的电脑](#一台以前当过主脑的电脑)。

### 先知道的三件事(都对着代码核过)

- **没绑微信账号的后台只有两种情形肯启动**:配置里有 `yi_brain`(作为手接到了主脑),或者是主备里的备机。别的情形报 `no accounts bound` 退出(`src/daemon/foundation.ts` 里 `accounts.length === 0` 那一段)。
- **普通启动时,目录里有微信账号就会收微信,即使配了 `yi_brain`。** 新版的 `--hand-only` 和退役标记能挡住这件事,见下文。账号在 `<状态目录>/accounts/<botId>/`(`src/daemon/ilink-glue.ts`)。
- **别用 `wechat-cc service start` 试探。** `kickstart` 不成时它会先 `enable` 再 `bootstrap`(`src/cli/service-manager.ts`),之前 `launchctl disable` 掉的任务会被重新打开。

手的后台照常装载终端模块(`src/daemon/daemon-modules.ts`),hook 把会话登记在本机,小岛读的就是这份记录。1.8.17 起,经中继接上的手也能把终端事件转给主脑(#1233)。人在这台电脑前时,提醒和批准请求留在本机。人不在时才转给主脑,这时可以在微信里批。

微信这两件事是 12-14 读代码核到的。12-15 在真机上查到手的微信轮询数是 0。

- **手没绑微信账号时,后台不会向微信发请求。** 收消息是一个账号起一个轮询,没账号就一个也不起。发消息找不到账号凭据就返回(`src/daemon/foundation.ts`、`src/daemon/polling-lifecycle.ts`、`src/daemon/poll-loop.ts`、`src/daemon/ilink-glue.ts`、`src/lib/send-reply.ts`)。
- 桌面 app 的安装向导一进微信那一步就会自己取二维码。只显示二维码不会绑定账号。**在手上别扫这个码。** 扫码并在手机上确认后就绑上了,普通后台下次会按主脑启动,带 `--hand-only` 的后台会拒绝启动(`apps/desktop/src/main.js`、`apps/desktop/src/modules/qr.js`、`src/cli/setup-flow.ts`)。

### 一台从没装过 CC 的电脑

1. 装桌面 app,它带着 `wechat-cc` 命令行。打开以后是安装向导,别扫微信二维码。
2. 在**主脑**上出邀请:`wechat-cc hand relay-invite <id> --name <显示名>`,得到一条 `wcc-hand://v1#…` 链接(id 是位置参数,不是 `--id`)。命令会提示主脑重启一次。
3. 在**这台**上:`wechat-cc hand relay-join "<链接>"`。它只往 `<状态目录>/agent-config.json` 写 `yi_brain`,不装、不启动后台(`src/cli/hand-pairing.ts`)。
4. 在这台上用新版 `wechat-cc service install --hand-only --unattended false --no-permissions`。写 `~/Library/LaunchAgents/com.wechat-cc.daemon.plist` 并启动。没有第 3 步的 `yi_brain` 配置,安装前的检查就过不了。
5. 在这台电脑上跑 `wechat-cc hook install`。它往 `~/.claude/settings.json` 和 Codex 的 `hooks.json` 里加自己的条目,别人的条目不动。用 Codex 还得在 Codex 里输入 `/hooks`,审阅并信任 `wechat-cc`。做完后**新开的**会话才会报进来(`src/cli/hook.ts`、`src/cli/codex-hook-trust.ts`)。
6. 在屏幕左上角的应用菜单(「Tendhearth CC」)里勾上「屏幕顶上的小岛」。装好服务后重新打开新版桌面 app,也能在主界面的「更多 › 实验」里勾上。打开后 app 把 `{"enabled":true}` 记在 `~/Library/Application Support/com.tendhearth.wechat-cc/ui/island-v1.json`,下次启动时读(`apps/desktop/src-tauri/src/island.rs`)。

验:

```bash
wechat-cc service status          # 后台在跑
wechat-cc hook status             # 分来源看装没装,再看 Codex 的信任提示
```

12-14 在那台当过主脑的电脑上查过,Claude Code 和 Codex 的 hook 都已装好,Codex 还在等主人信任。

然后新开一条 Claude Code 会话,让它做一件要你点头的事:小岛上的数字亮起来,鼠标移上去能看到这一条。没有列出本机终端会话的命令行,小岛自己就是那个读数。

小岛左边那个点是空心的,就是它问不到本机的后台:先看 `service status`。

### 一台以前当过主脑的电脑

**2026-12-15 在一台以前当过主脑的 MacBook 上走到了第 5 步。** 手连上了主脑,终端会话登记在本机,人在电脑前时提醒也留在本机。打开桌面 app 后查了窗口列表,没人看着屏幕确认界面内容。全程没弹系统权限框或确认框。离开座位后在微信里批、Codex 的 hook 信任和从没装过 CC 的电脑那条路都还没验。

这套做法只适用于 macOS。真机用的是 macOS 27.2.1 和 1.8.17 发版草稿里的桌面包,安装前核对了公证、签名团队和包标识。要用带[工位设计](../superpowers/specs/2026-12-15-seat-design.md)第 1 步的桌面 app 和命令行。旧版不认退役标记,不要用它启动旧后台。

旧目录里还有微信账号和中继身份(`accounts/`、`relay-identity.json`、`agent-config.json` 里的 `yi_hub_relay` 和 `yi_hands` 等)。启动它会和现任主脑抢微信。**旧目录留在原处,手另用一个新目录。**

2026-12-14 在那台电脑上查了 launchd 的任务和脚本、打开的文件、仓库登记的工作树,发现三处还在用旧目录。只看 `lsof` 会漏掉两次运行之间的定时任务。

- 一个 launchd 任务每 10 分钟调一次 app 自带的 `--daemon plugin sync wxvault`,按默认路径读 `plugins/` 里登记的插件来源和 `plugin-data/wxvault/`。
- 另一个 launchd 任务盯着 `plugin-data/wxvault/sync-status.json`,文件一变就把镜像推到别处。
- 一个仓库还登记着 `worktrees/` 下六个交办任务的工作树,共约 17 GB,都没有未提交的改动。挪走目录,仓库就找不到它们了。

旧目录还存着解密后的私人微信记录和中继私钥。别拆开搬,也别把插件来源登记文件拷贝给手,以免新后台自动启用旧插件。

#### 接上

1. 确认主脑已在别处正常运行,这台的旧后台已停。可以看 `wechat-cc service status` 和 `launchctl print gui/$(id -u)/com.wechat-cc.daemon`,别用 `service start` 试。在旧目录放退役标记,再把旧 plist 备份到 LaunchAgents 外面。标记只看文件在不在,这次在里面写了日期和一句说明。

   ```bash
   touch ~/.claude/channels/wechat/brain-retired.json
   plist=~/Library/LaunchAgents/com.wechat-cc.daemon.plist
   if [ -f "$plist" ]; then cp -p "$plist" ~/wechat-cc-before-hand.plist; fi
   ```

   标记拦住后台启动和在这个目录安装只当手的服务,原来的定时同步照常。以后确实要重新启用这份状态,确认不会有两个主脑后再手动删标记。

2. 在**主脑**上运行 `wechat-cc hand relay-invite <id> --name <显示名>`。邀请链接里有密钥,只交给要接的这台电脑。命令会提示重启主脑的后台。先看日志,确认没有正在进行的对话轮次,再运行 `launchctl kickstart -k gui/$(id -u)/com.wechat-cc.daemon`。

   后台正常停止再起来,不会在微信里播报。这次日志里是 `skip startup notify: planned restart (shutdown:SIGTERM)`。重启后轮询、插件、中继登录都恢复了,已接的手也连回来了。

3. 回到**这台电脑**,选一个全新的目录。把 `<链接>` 换成刚才的邀请链接。

   ```bash
   hand=~/.claude/channels/wechat-hand
   WECHAT_STATE_DIR="$hand" wechat-cc hand relay-join "<链接>"
   ```

   网络守护的设置跟着状态目录走。`relay-join` 会把这台原来目录(`~/.claude/channels/wechat`)里的设置带到新目录,并说现在是开还是关;新目录已经有设置就不动。是关的而这台要走 VPN 才能用 Claude,就在同一个目录跑 `wechat-cc guard enable`。

   `relay-join` 成功后再用同一个目录安装服务。安装前,新目录里只有 `agent-config.json`,原来设过网络守护的话还有 `guard.json`。想先看计划,在下面的安装命令前加 `WECHAT_CC_DRY_RUN=1`,就能看到要写的 plist 和要跑的 `launchctl` 命令,什么都不改。

   ```bash
   WECHAT_STATE_DIR="$hand" wechat-cc service install --state-dir "$hand" --hand-only --unattended false --no-permissions --json
   ```

   - `--unattended false` 让这只手的后台启动时不带 `--dangerously`,全局权限模式是 `strict`。主脑交办的任务固定用 `trusted` 和 `strict`,不会逐项等人点头。Codex 可以直接写工作目录里的文件。
   - 不加 `--no-permissions`,在交互式终端里用桌面版命令行安装时,收尾会主动申请屏幕录制和文件夹权限,弹出系统对话框。
   - `--hand-only` 在安装和启动时都要检查。目录里要有合法的 `yi_brain`,不能有微信账号、主脑配置、待恢复的延续包或退役标记。启动后即便出现账号也不会轮询微信。执行者命令行默认不自动升级,在配置里明确打开才升。

   **`--hand-only` 管的是不接微信,不隔离文件。** 后台还会读 `~/.claude/settings.json` 和近期终端会话文件的头尾,可能清理 `~/.cursor/mcp.json` 里的遗留项,也可能在 `~/.gemini/config/mcp_config.json` 里登记服务。

   **这次标准错误里的 `Boot-out failed: 5: Input/output error` 不代表安装失败。** 旧服务已用 `launchctl disable` 停用。`launchctl bootout` 报这行是因为服务没加载。安装命令退出码是 0,装完核对了三处。

   - 服务标签变回 enabled,launchd 报 `state = running`。两个进程是 `<主程序> --daemon run --hand-only` 和 `<sidecar> run --hand-only`。
   - 手的日志有 `started pid=… accounts=0 mode=strict` 和 `yi: connected to brain via relay transport`,主脑的日志有 `yi hand <id> connected`。
   - 手的 `/v1/health` 报 `polling: {eligible: 0, started: 0}`。

4. 用 `WECHAT_STATE_DIR="$hand" wechat-cc hook status` 查 hook。这次 Claude Code 和 Codex 的 hook 都在,不用重装。没装的运行 `WECHAT_STATE_DIR="$hand" wechat-cc hook install`。原有的 Codex 信任不用重做,还没信任的要主人在 Codex 里用 `/hooks` 确认。

   **后台起来之前就开着的 Claude Code 会话,要等下一次提交提示或停下才登记。** Claude 的 hook 只挂在 `SessionStart`、`UserPromptSubmit`、`Stop`、`PermissionRequest`、`SessionEnd` 五个事件上。这次一条开着的会话停下来后,手的 `/v1/cli/sessions` 里有了 1 条记录。手的日志里有 `[CLI_FORWARD] 主人在这台电脑前，… 完成了，已在桌面提醒`,主脑没收到这条事件。

5. 打开桌面 app,在「更多 › 实验」里勾上「屏幕顶上的小岛」。主界面顶上应有一组小图：尾巴亮着的 CC 和「这台是手」，一小段连线，身体亮着的 CC 和「连着家里的电脑」。连不上时后半句是「现在连不上家里的电脑」，还不知道时只写「家里的电脑」。（1.8.17 这里是一行字「这台是手，连着主脑」。）

   也可以在 app 没开时先把 `{"enabled":true}` 写进 `~/Library/Application Support/com.tendhearth.wechat-cc/ui/island-v1.json`。这台电脑原来没有这个目录,这次先建目录、写文件,再用 `open -g -a "Tendhearth CC"` 打开 app。

   打开后,launchd 的 `runs` 和 `pid` 都没变,后台没重启。屏幕上的窗口列表多了两个窗口,顶部正中是小岛(245×32),左下角是按默认设置出现的桌面小人(121×168)。主窗口不在这个列表里。

#### 把这只手设成「我的电脑」

接上的手默认都是帮手:能接派的活,它的终端会话进不了 CC 的记忆。主人自己坐的电脑可以升一级,之后在那台终端里说过的话会跟到家里([设计稿](../superpowers/specs/2026-12-17-one-cc-many-computers-design.md))。两台都要是带这个功能的版本。

**先**在**手**上把不想送的项目设好。打开以后,那台记着的旧会话也会一起送,送出去的不会撤回。命令会写进后台正在用的那个目录,不用加 `WECHAT_STATE_DIR`:

```bash
cd <项目文件夹> && wechat-cc hand keep-local    # 整个仓库、它的工作副本和别的克隆都算
wechat-cc hand keep-local --list
wechat-cc hand keep-local <路径> --off          # 关着期间说的、取消时正在做的那一轮,都不补送(主人再开口就照常)
```

设了以后,这个项目的会话、停下的提醒和批准请求都只留在那台,离开座位后也不能在微信里批。文件夹改名、挪走以后照样认得。认不出一个文件夹是哪个项目时(比如早就删了),只要有名单就不送。取消只认点名的那一个:在子文件夹里取消不了上级,命令会说还被哪个管着。

再到**家里那台**打开,不用重启后台:

```bash
wechat-cc hand mine <id>          # 设成「我的电脑」,几分钟内开始送
wechat-cc hand mine <id> --off    # 撤回:新的不收,已经记下的留着;重新打开时会补上中间的
```

会话同步送什么:双方说的话、步骤类型、文件名、项目名和远端仓库地址(`host/owner/repo`)。命令、代码改动、输出和文件夹路径不送。密钥送出前先过滤,但可能有漏。

停下的提醒和批准卡片是原来就有的另一条路,所有的手都一样,只在主人离开座位后才走:提醒带最后一句话(先过滤密钥)和文件夹路径,**批准卡片带命令原文**,不然没法判断批不批。「我的电脑」送来的路径,家里不存。

- 断网时在手上照常记,连上后从断的地方接着送。
- 打开「我的电脑」后,手上新开 Claude / Codex 会话也会向家里要这个项目的近况并存在本机只读缓存里(7 天未刷新就不用;`keep-local` 项目不向家里要、也会清掉旧缓存;撤销「我的电脑」后下次连上立即清空缓存)。
- 用 `relay-invite` 重新出邀请后要再跑一次 `hand mine`。换了 id 也行,先撤掉旧的那个(`hand revoke`),老会话会接在原来的后面;旧的没撤之前,老会话里新说的话家里不收,也补不回来。
- 要把手退回没有这个功能的旧版,先在家里跑 `hand mine <id> --off`,不然那台新开的会话在家里是空的。

看它在不在送:手的日志里 `[FOLLOW]` 一行。`这台的终端会话会跟到家里` 是通了;`家里没把这台设成「我的电脑」,会话不送` 是还没点头;`… 条会话家里没收` 是那个会话号在家里已经属于另一台,例如主脑搬家前就开着的会话。家里是旧版时不写日志,每 5 分钟再问一次。

#### 验收和撤回

- 这次 `WECHAT_STATE_DIR="$hand" wechat-cc service status` 报 running,日志也在新目录。直接运行 `wechat-cc service status` 查的是旧目录,报 stopped,同时提示后台用的是哪个目录、命令前要加什么。终端 hook 和桌面会自己跟着服务定义走,进程里显式给的 `WECHAT_STATE_DIR` 优先。手动重装或修复也要带同一个 `WECHAT_STATE_DIR`。目录不一致时命令会停在写配置和更换服务之前。别在整个终端环境里改默认目录。
- 如果旧目录还有定时任务,也要查它们有没有照常跑。这台电脑每 10 分钟同步一次,放标记后、装好手后、打开桌面 app 后各查了一次,都是 `success`。
- 新开一条终端会话,让它做一件要你点头的事,看小岛亮起来。这次只核对了窗口,还没看过小岛显示的内容。
- **主脑和手 12-15 就都是 1.8.17 了(12-16 起是 1.8.18,12-24 起是 1.8.19),还没人走过微信批准这一步。** 离开座位,等到系统判定你不在,让新会话请求批准。微信应收到卡片,回 `y NN`(换成卡片上的码)后会话继续。

**撤回时先停用服务,再放回旧 plist。** `service uninstall` 不会替你执行 `launchctl disable`。

1. 退出桌面 app。运行 `WECHAT_STATE_DIR="$hand" wechat-cc service uninstall`,再用 `WECHAT_STATE_DIR="$hand" wechat-cc service status` 确认后台进程已退出。
2. 运行 `launchctl disable gui/$(id -u)/com.wechat-cc.daemon`。用 `launchctl print-disabled gui/$(id -u)` 核对 `com.wechat-cc.daemon` 已停用。
3. 有备份就把旧 plist 放回 `~/Library/LaunchAgents/com.wechat-cc.daemon.plist`。保留旧目录里的退役标记,不要启动旧服务。
4. 在主脑上运行 `wechat-cc hand revoke <id>`。最后只删这台新建的手目录。

#### 主人自己电脑上的桌面 app:`scripts/own-app.sh`(2026-12-28 起)

改了桌面界面才要换整个 app。以前走 GitHub 的桌面构建,2026-12-27 那次从触发到拿到包 15 小时,真正在编的 9 分钟;其余在等主人批准、等 GitHub 有空闲的 Mac。主人定了自己用的不走那条,**公开发版照旧走 GitHub 和 `release-signing` 批准**。

```bash
scripts/own-app.sh build                    # 站在 dev 的提交上:源码送到 homebot 编(不带任何私钥),传回来在这台签,打印 app 在哪
scripts/own-app.sh build --allow-branch     # 未合 dev 的开发分支也能编原生预览包(直接 open 看窗口,带标记、install 默认拒绝)
scripts/own-app.sh install <app>            # 不用每次问(见下):备份包和库 → 换包 → 重启后台 → 查健康 → 核对接线(service repair);起不来自动换回
```

- **桌面免重编热开发(Native Dev Shell,2027-01-02 起)**:装好一版带 `dev_shell` 的 `Tendhearth CC.app` 后,跑 `bun run dev:shell on` + `bun run dev:desktop`,重开一次 app,真原生窗口就从这份源码读画面、并按最新生成的路由名单放行新增 `/v1/*` 路由;演示模式 `dev:desktop:mock` 只在浏览器里看(没起 `dev:desktop` 时自动回退包内画面),改 UI 和加路由整个大改版期都不用重编 `.app`。纯前端/界面改动合进 `dev` 后**不需要 `self ship-to homes-mac-mini`**;后台改动按天或按需班车更新主脑,`self ship-to` 会自动核对目标提交在 GitHub 上的后台 CI 已绿(紧急抢修加 `--skip-ci`)。

- 签法和 tauri 打包时一样,指定要求和装着的逐字相同才放行,所以系统权限不用重新点。没有公证:只装在自己电脑上、不从网上下载,系统不查这个。**这个包不要发给别人。**
- 不等 `homebot` 的整机锁(主人 2026-12-28 同意):低优先级、两个核,和别人的任务同时跑。那把锁是给要屏幕、要独占的测试用的,编译两样都不要;前一次走锁,干活 3.5 分钟、排队 2 小时 11 分钟。自己的两次构建之间仍然一个一个来。
- 实测 2 分 15 秒(2026-12-28,锁被别的项目占着时);慢网里 4 分 57 秒(2026-12-29)。测试机的 `~/ci/cc-ui-lab/own-app` 里留着依赖缓存和一份仓库(`repo.git`,280 MB),每次只送它没有的提交。别删:依赖从零下载那次 48 分钟;仓库从零送,慢网里连着送了 48 分钟。以前每次送整份源码 189 MB,2026-12-28 那次光上传 42 分钟。
- **装到主人这台 MacBook 不用每次问**(主人 2026-12-28 同意)。四个条件:完整测试过了的提交(进了 dev 的都是)、没有会话在跑(脚本会查,有就不动)、有备份和自动换回(脚本做)、装完告诉主人装了什么。别的电脑和公开发版不在内。
- 桌面窗口不会替主人关:装完退出再打开才是新的。

#### 从发行包手换(做过两次:2026-12-16 换到 1.8.18,2026-12-24 换到 1.8.19)

手没有 `self ship-to` 那样的一条命令(那条是给主脑的)。也别在手上跑 `self deploy`:它会从封条破着的包里执行新程序。手用发行包换,下面每一步那次都这样做了。

1. **主脑先换,手后换。** 新旧两头混着也连得上,新功能要两头都到才齐。
2. 从 Release(草稿也行)把 dmg 下到一个空目录,只读挂上、不开访达窗口:`hdiutil attach <dmg> -nobrowse -readonly -noautoopen -mountpoint <空目录>`。核对三样,**不执行包里任何东西**:`xcrun stapler validate <dmg>`;`spctl -a -vv "<挂载点>/Tendhearth CC.app"` 要报 `Notarized Developer ID`;`Info.plist` 里的版本号。
3. 旧状态目录还有定时任务的话,等它这一轮跑完再动手。
4. 关桌面窗口,停后台,确认 `/Applications/Tendhearth CC.app/` 下一个进程都不剩:
   - 桌面窗口:给不带参数的那个 `Tendhearth CC` 进程发 TERM。别用 AppleScript 让它退出,那会要「自动化」权限。
   - 后台:`launchctl bootout gui/$(id -u)/com.wechat-cc.daemon`。
   - **为什么窗口也要先关。** 旧包接下来会被整个挪进备份目录,还开着的旧窗口就跟着在备份目录里跑。它之后检查更新、或者下次启动时修复服务,对着的都是备份目录里那一份。
5. 旧包整个挪去备份(名字带版本和日期),`ditto` 新包到 `/Applications`。拷贝失败:删掉半截的,把旧包挪回来,`launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.wechat-cc.daemon.plist` 把后台装载回去。
6. 对装好的包再过一遍 `codesign --verify --deep --strict` 和 `spctl -a -vv`,然后同一条 `launchctl bootstrap` 起后台。plist 不用改:程序路径、`--hand-only`、状态目录都没变。
7. 核对后台:`launchctl print gui/$(id -u)/com.wechat-cc.daemon` 是 running;本机接口 `/v1/health` 报新版本;`/v1/connections` 的 `homeConnection` 是 `connected`;手的日志里有 `connected to brain via relay transport`。
8. `open -g -a "/Applications/Tendhearth CC.app"` 把桌面窗口开回来,`-g` 不抢焦点。再看一眼后台的 pid 没变,打开桌面不该重启后台。
9. 卸载镜像。等旧目录的定时任务再跑一轮,确认还是成功。查这段时间系统有没有弹过确认框:`log show --start "<开始时间>" --predicate 'process == "syspolicyd" AND eventMessage CONTAINS "Prompt shown"'`,该是 0 条。

2026-12-24 那次照同样的步骤,换之前多备份了一份手的库(新版有迁移),从停下到连回主脑 5 秒。

12-16 那次的数:从停下到新后台连回主脑 9 秒;下一轮定时同步成功;没有系统确认框。这 9 秒里终端的 hook 连不上后台,设计上不拦会话,那次没有专门验。

撤回:同样的步骤,把备份挪回来。

## 签名:换完 inode 顺手用 Developer ID 重签(2026-09-28)

公司的 `Developer ID Application: Nate Gu & Co LLC (9Y6JAPDP7A)` 证书到手之后,`self deploy` 在本机钥匙串里探到它(`security find-identity -v -p codesigning`)就多做两步,否则一切照旧(build-sidecar 打的 ad-hoc):

- **sign**(stage 之后、backup 之前):`codesign --force --sign <证书 SHA-1> --options runtime --entitlements apps/desktop/src-tauri/entitlements.plist --identifier com.tendhearth.wechat-cc.cli <sidecar>.new`,签完**再探一次** `--version`。bun 编译出来的 sidecar 是 JIT 运行时,hardened runtime 下缺 entitlement 会被内核直接 SIGKILL、一行日志都没有 —— 所以这一探必须发生在换活之前:死了就退 1,现场一个字节没动、`.prev` 也没写。`--sign` 给的是 SHA-1 不是名字:换证书那阵子新旧两张同名同时有效,按名字签 codesign 会报 ambiguous。装的就是 `.prev` 自己(回滚配方)时**跳过**这一步:它已经活过,再签只会给回滚多开失败路。
- **seal**(swap 之后、kickstart 之前)会用 `codesign --force --sign <证书 SHA-1> --options runtime --entitlements …` 重签整个 `.app`，沿用 CI 的 Tauri 签法，包内其它二进制各带自己的签名。首次重签失败时，CLI 尝试换回 `.prev`（`restore_swap`）并再次重签（`restore_seal`），记录结果并退出 1，期间不会发出 kickstart。`--no-rollback` 只控制健康门阶段的回滚。健康门失败时，换回 `.prev` 后同样会重签（`rollback_seal`）。

**为什么要重封 .app 而不只签 sidecar**:TCC 把「完全磁盘访问」这类授权记在责任进程(主二进制,plist 指的那个)的**指定要求**上。ad-hoc 签名的指定要求是一串 cdhash,`tauri build` 一次就变一次;Developer ID 的是「identifier + team」,重建、换 sidecar 都不变。权限间歇掉的根因在这,不在 sidecar。

**第一次跑要知道的事**:活着的 .app 从 ad-hoc 变成 Developer ID,系统当它是个新客户端,「完全磁盘访问」等授权要**再点一次**;之后就稳了。本地 `tauri build` 没导出 `APPLE_SIGNING_IDENTITY` 时出来的仍是 ad-hoc 包,下一次 `self deploy` 会把它重封回 Developer ID。证书有效期到 2027-02-01,到期前按[发版手册「签名证书」](release.md#签名证书要主人每年换一次)换一张(Team ID 不变,指定要求就不变,授权不掉)。

**DevID 封过的 .app 里永远别再放 ad-hoc sidecar(2026-09-28 事故)**:#143 合入后用**已装的**打包版 CLI 部署,它还是没有「从 `--binary` 旁找 entitlements」那条修的老构建 ⇒ 没签,把 ad-hoc sidecar 换进了 Developer ID 封好的 .app。TCC 当它是新身份弹了框,sidecar 单线程卡在 `openat`、一行日志没有、`internal-api-info.json` 不出现,健康门与回滚的健康门都 60s 超时(exit 3);主人点「允许」才起来。两条:① `self deploy` 步骤里没出现 `sign` / `seal` 就别让它往下走;② 改的是 CLI 自己的部署逻辑时,第一次要从目标分支用**源码模式** `bun cli.ts self deploy` 跑,已装的 CLI 是旧逻辑。诊断口诀:进程在、没日志、info 不出现 ⇒ `sample <sidecar pid> 1`,主线程停在 `openat` 就是权限框,看屏幕。

`entitlements.plist` 找两处:先 repoRoot,再 `--binary` 所在 `binaries/` 的上一级 —— 打包版的 CLI(`wechat-cc self deploy`,也就是标准回路)repoRoot 是 .app 的 MacOS/,只有第二处能中。两处都没有 ⇒ 不签,步骤里也不会出现 sign / seal。`--no-sign` 强制不签。

**不签却往 Developer ID 封好的包里换 ⇒ 拒绝**(2026-10-10):不签时先 `codesign -dv` 看一眼 .app,带 TeamIdentifier ⇒ `signing` 步骤失败、什么都不动(09-28 事故:ad-hoc sidecar 塞进 DevID 包,TCC 框把 daemon 堵死)。从 `.prev` 回滚不拦;确实要换就加 `--allow-unsigned`。

**部署锁**位于 `~/.wechat-cc-self-deploy.lock.sqlite`。手动 ship、手动 deploy、自改和自动轮共用 SQLite 独占事务，持到健康门、自检或回滚结束。内层部署复用已持的锁。进程退出时系统释放锁，SQLite 文件保留。手动 deploy 和 ship 争锁退出 1，自动轮争锁退出 2。重启命令限时 30 秒，诊断查询限时 5 秒。

**部署事务记录**与锁文件相邻（后缀 `.transaction.json`）。原子更新备份后、换盘之前写入新旧版本、目标 sidecar、备份位置和开始时间。自动轮同时记录完整目标 SHA。日用状态目录中的旧 `autoship-transaction.json` 也会被读取。发现遗留记录时，所有前进部署都会拒绝，自动轮停机并尝试通知。可以用源码 CLI `bun cli.ts self deploy --binary <记录中的备份>` 救援。核对现场后运行 `self autoship --unhalt` 确认清理，救援回滚本身保留记录。正常部署通过健康门、外层自检全绿或确认自动回滚后会结清自己的事务。自改若从中断的 `selftest` 恢复，会先检查记录并停在原步骤。手动验收或回滚并确认事务后，可用 `self change --abandon <id>` 归档这条已合入的自改。

## 回滚别把备份吃了(2026-09-18 复审)

`bun cli.ts self deploy --binary <sidecar>.prev` 从源码工作区安装备份。早期实现会先把当前坏掉的 sidecar 复制到 `.prev`，再把这份坏文件装回去，同时毁掉备份和现场。

现在 stage 先把要装的字节拷到 `<sidecar>.new`(新 inode)再动别的,并且上面 backup 那两条豁免保证 `.prev` 不会被坏二进制盖掉。

## inode 陷阱(2026-09-17 真机,一整夜)

原地 `cp` 覆盖 `wechat-cc.app/Contents/MacOS/wechat-cc-cli` **一定会出事**:内核沿用旧 inode 的代码签名缓存,新二进制一起来就被 SIGKILL。症状长这样:

- 手敲 `.../wechat-cc-cli --version` 直接死,退出码 137;
- daemon 崩溃循环,`launchctl print gui/$(id -u)/com.wechat-cc.daemon` 里 `runs` 一路涨,`last exit reason` 可能写 `OS_REASON_CODESIGNING`;
- `internal-api-info.json` 永远不出现(daemon 根本没活到监听那一步),于是所有 CLI 都报「daemon 没在跑」。

**修法只有一个:换 inode。**

```bash
cp new-binary /path/to/wechat-cc.app/Contents/MacOS/wechat-cc-cli.new
mv -f /path/to/wechat-cc.app/Contents/MacOS/wechat-cc-cli.new /path/to/wechat-cc.app/Contents/MacOS/wechat-cc-cli
chmod 755 /path/to/wechat-cc.app/Contents/MacOS/wechat-cc-cli
launchctl kickstart -k gui/$(id -u)/com.wechat-cc.daemon
```

`self deploy` 干的就是这件事;手工兜底时别图省事写成 `cp -f`。

## 崩溃循环怎么看

```bash
launchctl print gui/$(id -u)/com.wechat-cc.daemon | grep -E 'runs|last exit reason|state'
tail -40 "$(plutil -extract StandardErrorPath raw ~/Library/LaunchAgents/com.wechat-cc.daemon.plist)"
ls -l ~/.claude/channels/wechat/internal-api-info.json    # mtime 没更新 = 这次没起来
```

`runs` 每隔几秒 +1 就是崩溃循环，先看 `last exit reason`（`OS_REASON_CODESIGNING` 通常指向上面的 inode 问题）。在带有 `apps/desktop/src-tauri/entitlements.plist` 的源码工作区运行下面的救援命令。

```bash
bun cli.ts self deploy --binary /path/to/wechat-cc.app/Contents/MacOS/wechat-cc-cli.prev
```

这条命令保留 `.prev`。Developer ID 包救援时，检查 `seal` 步骤成功。打包 CLI 可能找不到 entitlement，跳过重签后仍尝试重启。若重签失败或未执行，先用可用的 Developer ID 签名身份和源码里的 entitlement 完成整包重签，再重启。手工换回备份时同样先用 copy+rename 换 inode，再完成所需的重签。

## plist 为什么指主二进制而不是 sidecar

LaunchAgent 的 `ProgramArguments[0]` 是 app 主二进制(`…/Tendhearth CC.app/Contents/MacOS/Tendhearth CC`;老包 `…/wechat-cc.app/Contents/MacOS/wechat_cc_desktop`),参数 `--daemon`,**不是** sidecar。app 搬家 / 改名 / 原地更新换了二进制名之后,app 启动时的 `service repair` 会把它改过来并重新加载(见 [app-rename-migration.md](app-rename-migration.md))。原因是 macOS 把隐私授权(TCC)记在「责任进程」上:

- 主二进制在签了名的 bundle 里、带 Info.plist 的用途说明,系统设置里显示成「wechat-cc」;
- sidecar 是个裸二进制,显示「wechat-cc-cli」、没有说明,而且 ad-hoc 签名每次构建都变 —— 授权跟着失效,换一次 sidecar 就要重新点一次权限框。

主二进制 `--daemon` 只干一件事:把 sidecar 拉起来(`apps/desktop/src-tauri/src/daemon_mode.rs`)。claude / codex / agy / wxvault 都是它的后代,继承授权。来源与细节见 `src/lib/runtime-info.ts` 里 `appMainBinaryPath` 上面那段注释。

改 plist 之前先读那段注释;把它改回指 sidecar 会让主人每次部署都重新授权,并且间歇性掉 TCC 权限。

## 部署不会在微信里播报重启(2026-10-04)

`self deploy` 在每次 `kickstart`(含回滚那次)**之前**往状态目录写 `planned-restart.json`(reason = `self-deploy` / `self-deploy-rollback`);daemon 收到 SIGTERM/SIGINT 时也会先写 `clean-shutdown.json`。新 daemon 开机最早一步(写第一跳心跳之前)把两张纸条连同上一跳心跳读出来、删掉,`daemon/notify-startup.ts` 据此判断:

- 有任一张纸条 ⇒ **计划内**(部署、回滚、空闲加载新代码、换后端、`POST /v1/daemon/restart`、App 更新换包、`service` 命令、注销关机)⇒ 永不通知;
- 都没有 ⇒ **意外**(崩溃、SIGKILL / OOM、断电)⇒ 停机 ≥ 2 分钟或一小时内意外 ≥ 3 次才说一句人话(「CC 刚才意外重启了一次(大约 N 分钟没在线),现在已经恢复。」),每 6 小时至多一条,约 90 秒发不出去就丢弃,**从不补发**。阈值在 `agent-config.json` 的 `restart_notice`(`enabled` / `min_downtime_s` / `min_interval_h`)。技术细节只进日志:`grep NOTIFY channel.log`。

planned 纸条 10 分钟过期,只用一次。

## 「想访问其他 App 的数据」反复弹框 ⇒ 重新勾一次完全磁盘访问(2026-10-04)

症状:daemon 每次重启后弹「"wechat-cc" would like to access data from other apps」,点了「允许」下次重启又弹。根因(统一日志,`subsystem == "com.apple.TCC"`):

1. 访问者是知识库每 5 分钟(以及开机第 1 秒)跑的 wxvault `sync.py --changed-only`,读 `~/Library/Containers/com.tencent.xinWeChat/`;
2. tccd 先查完全磁盘访问:`Failed to match existing code requirement for subject com.tendhearth.wechat-cc and service kTCCServiceSystemPolicyAllFiles` —— 系统设置里的勾是 09-28 换 Developer ID **之前**(ad-hoc,cdhash 当指定要求)勾的,对现在的签名不算数;
3. 于是落到 `kTCCServiceSystemPolicyAppData`,它的「允许」按进程会话记(`Session scoped auth is invalid for client`),daemon 一重启就作废。

代码侧:后台刷新先用不弹框的探针(打开 TCC.db,无 FDA 时静默 EPERM)确认有完全磁盘访问,没有就跳过并在 `/v1/health.fs_access.full_disk_access` / `doctor` 里说。主人侧**一次性**:系统设置 › 隐私与安全性 › 完全磁盘访问,把 Tendhearth CC(#218 之前的包显示为 wechat-cc)用「−」删掉、再「+」加回 `/Applications/wechat-cc.app` 并打开(只拨开关不会刷新旧的指定要求),然后重启 daemon。现在的指定要求是「identifier + Team ID」,之后换包、重签都不会再掉。

## 中继壳页 `relay/pset.html` 是生成物(2026-09-29)

它由 `relay/pset.src.html` + 协议包的 IIFE 生成:改源文件后跑 `bun run build:mobile`,不要手改。它**不随 daemon 发布**,合并后仍要手动拷到 VPS 静态目录,步骤与哈希核对见 [relay/README.md](../../relay/README.md) 的「壳页 pset」。手机协议 v2 这一轮没有改中继代码(`relay/*.ts`),中继本体不用重新部署。

## 内置插件:不随包,靠登记的来源(2026-09-30)

wxvault / wxsearch / wxmedia / wxperson / wxfacts / wxgraph 这些一等插件**按设计不进安装包**(1747de09:目录通配曾把 wxvault 软链后面 105MB 解密私人微信库打进安装包;解密代码也有法律风险)。`build-sidecar` 的资源断言守着这条,每次构建也会打一行「内置插件不随包」。**也不要把插件拷进 `.app`**:wxvault 目录里有 `keys.jsonl` 和 `out/decrypted/`,整包重封还会把几百 MB 的模型缓存一起哈希。

打包版 daemon 找插件的顺序(`src/daemon/plugins/paths.ts`,只认真有 `<name>/wechat-cc.plugin.json` 的目录,只有 README 的空壳不算):

1. `WECHAT_CC_BUNDLED_PLUGINS_DIR`(plist 里显式给的 / app 传的);
2. **状态目录里登记的来源** `~/.claude/channels/wechat/plugins/bundled-source.json`;
3. `.app` 自己:`<MacOS>/plugins`、`Resources/plugins`、`Resources/_up_/_up_/_up_/plugins`;源码模式是 `<repo>/plugins`。

登记来源两种办法,都写在状态目录里(换 sidecar、重打 .app 都不丢):

```bash
wechat-cc plugin source ~/Documents/tendhearth/wechat-cc/plugins   # 手动;不带参数 = 查看当前解析结果
bun cli.ts self deploy                                             # 源码模式部署时自动登记:本 checkout 的 plugins/,
                                                                   # 没有就取主 checkout 的(git common dir 的上一级)
```

插件本身是主 checkout `plugins/` 下的本机软链(gitignore),指向 `~/Documents/tendhearth/wxvault`、`~/Documents/tendhearth/wechat-cc-plugins/packages/*`;新机器照 `plugins/README.md` 自己建。daemon 要能读 `~/Documents`(health 的 `fs_access`)。

**信任口径**:登记的来源按「内置」算,默认开 —— 那个文件夹里新放进去的东西下次启动就会跑,不用 `plugin enable`。只登记自己掌控的目录;第三方插件放用户目录(默认关)。`/v1/health` 是 guest 档:admin 以下只看得到 `plugins` 的计数和缺了哪些名字,路径和 not-ready 原因只给 admin。

**09-11 → 09-30 事故**:LaunchAgent 从 `bun cli.ts`(主 checkout,`<repo>/plugins` 找得到)换成 `.app` 之后,打包版 daemon 一个插件都没加载,三周里只有客户回顾那行 `disabled` 作旁证。现在每次启动都打 `[BOOT] plugin: bundled plugins dir … (via …)` 或 `no bundled plugins dir found`,开着却丢了的插件打 `WARNING`,`/v1/health.plugins` 给出快照,部署健康门据此判红。
