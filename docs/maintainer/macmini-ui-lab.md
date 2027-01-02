# Mac mini 离线 UI 测试

主人日常使用的 Mac 不运行图形测试，不接管鼠标、键盘、焦点或窗口，也不运行重型原生构建。`bun run verify` 在主 Mac 跑，不上测试机；主 Mac 1 分钟负载 ≥ 8 时不跑全量验证。UI 测试与重型原生构建在下面登记的两台 Mac mini 上执行，没有本机回退。根目录 `AGENTS.md` 是协作规则入口。

## 现在用哪两台（主人 2026-12-12 改定）

| | xgz-mini（默认） | homebot（备选） |
|---|---|---|
| 入口里的名字 | `xgz` | `homebot` |
| SSH 别名 | `xgz-mac-mini` | `homebot-mac-mini` |
| 机器名 + 账号 | `xgz’s Mac Mini` + `/Users/xgz` | `Homebot’s Mac mini` + `/Users/homebot` |
| 谁在用 | 有人天天在用 | 没人用的专用账号 |
| 能不能开真实窗口 | **不能** | 能 |
| 不开窗口的道：`status` `browser` `unit` `app-status` `app-prepare` `app-build` `app-maestro` | 跑，不点名机器时默认来这台 | 点名才来 |
| 开窗口的道：`embedded` `embedded-build` `embedded-desk` `embedded-desk-build` | **拒绝** | 跑，不点名机器时默认来这台 |
| lab 在哪 | `/Users/xgz/ci/cc-ui-lab` | `/Users/homebot/ci/cc-ui-lab`（实际在外置盘 `/Volumes/Build`） |

**homes-mac-mini 不再跑任何测试。** 它是大脑，跑着微信中枢和 brain 会话，只当 SSH 跳板。入口的机器名单（`apps/desktop/scripts/macmini-ui-protocol.mjs` 的 `MINIS`）里已经没有它，`home` 这个名字会被当成未知机器拒绝。

那台上的旧 lab 2026-12-13 已停用:常驻的 Appium LaunchAgent(`com.tendhearth.cc-ui-lab.appium`)已卸掉,目录改名为 `/Users/home/cc-ui-lab.retired-20261213`。可以重新下载或重新构建的东西(依赖缓存、工具链、构建产物、模拟器、源码快照,共 66.7 GB)已删;各次运行的证据(截图、录像、日志、回执)、配置、脚本和 Appium 运行目录留着,约 12 GB,要不要删由主人定。原路径 `/Users/home/cc-ui-lab` 下只剩几个同名的桩脚本:还停在旧提交上的会话连过去,会得到一句「这台不再跑测试,同步到 dev 后用 xgz-mini / homebot」并以 2 退出。

机器名单只有 `MINIS` 这一处是事实源。另外两处必须跟它一致，各有测试盯着：单独装在测试机上的启动器 `macmini-lab-bootstrap.mjs`（它不能 import 别的文件），和 Rust 里决定 QA 窗口包能不能启动的 `apps/desktop/src-tauri/src/qa_webdriver.rs`。

### xgz-mini 上的规矩：不弹窗、不抢焦点、不用人点

主人 2026-12-12 的原话：「测试弹窗在 xgz 上不行。应该不要去影响使用的人，而且大部分是无人值守，不可能弹窗还要点击。」

所以会开出真实窗口的道在这台上跑不起来，四处各拦一次：

1. 本机入口发 SSH 之前就报 `WINDOW_BLOCKED`，不连机器。
2. 测试机收到请求后，在读配置、排队、拿锁、建目录之前再查一遍，退出 2（和 `APP_BLOCKED` 一样，意思是「这台机器不做这件事」，不是测试失败）。
3. 驱动 QA 窗口的 `macmini-embedded-ui.mjs` 自己开头再查一遍，绕开执行器直接跑它也没用。
4. QA 窗口包本身只认 homebot 那一对机器名和账号，在别的机器上启动就退出。

新加一条道时，先在 `macmini-ui-protocol.mjs` 的 `WINDOW_COMMANDS` 里归好类；`macmini-ui-protocol.test.mjs` 有一条测试要求每条道都分过类，漏了会红。

不开窗口的道在这台上实际是什么样（2026-12-12 实跑时每 10 到 20 秒看一次那台机器的应用登记表）：

- 浏览器道用的是 `chrome-headless-shell`，没有界面代码。它会出现在系统的应用登记表里，类型是 `UIElement`：不上 Dock、没有菜单栏、不会变成前台应用。跑的全程前台应用没变过。
- App 道的模拟器用 `simctl --set <lab 里的设备集>` 启动，不打开 Simulator.app，也看不到、碰不到那个账号自己的模拟器。Maestro 是 JVM 程序，入口给它加了 `-Djava.awt.headless=true`，不初始化图形界面。
- 不用 sudo，不跑 `osascript`，不读写 `~/Documents`、`~/Desktop`、`~/Downloads`（经 SSH 起的进程碰这几个目录会在屏幕上弹权限框）。工具链、依赖缓存、快照、产物全在 `~/ci/cc-ui-lab` 里，那个账号下没有 `~/.bun`、`~/.cargo`、`~/.rustup`。
- 那台机器的系统防火墙是关着的，测试服务又只监听回环地址，不会出「是否允许接入网络连接」的框。防火墙以后要是打开了，先重看这一条。
- 占用：构建限两路并行（`CARGO_BUILD_JOBS=2`、`xcodebuild -jobs 2`），Playwright 单 worker；每个任务先拿家族锁 `~/ci/lock`，再等 1 分钟负载降到核数 × 1.5 以下才开始。
- 跑完不留进程：每一步结束，执行器把这一步留在自己进程组里的后台进程一并结束；任务被中断或超时，同样整组结束、关掉自有模拟器、放锁。圈设备集的那层 `xcrun` 是 `exec` 过去的，Maestro 停它起的 `simctl`（日志流、录屏）时信号落在 `simctl` 自己身上。
- 不会一直占着锁：App 的单条流程限时 10 分钟，到点记成这一条失败、接着跑下一条。一条流程失败以后，先把自有模拟器重启一遍再跑下一条：失败的流程可能在模拟手机上留下系统框（2026-12-13 是相机授权框，结束 App 它也不走），不重启的话后面每一条的测试驱动都起不来。
- 模拟手机**里面**出系统框不算这台机器弹窗：没有 Simulator.app，那块屏幕只在截图里看得到。

### 不点名机器时去哪台

```sh
node apps/desktop/scripts/macmini-ui.mjs status                 # xgz
node apps/desktop/scripts/macmini-ui.mjs browser                # xgz
node apps/desktop/scripts/macmini-ui.mjs app-maestro chat       # xgz
node apps/desktop/scripts/macmini-ui.mjs embedded-desk          # homebot（开窗口）
node apps/desktop/scripts/macmini-ui.mjs browser homebot        # 点名：xgz 连不上时
# app-prepare / app-build / app-maestro 只能在 xgz:homebot 的 lab 在外置盘,macOS 不让模拟器服务写,点名也会被拒
node apps/desktop/scripts/macmini-browser-snapshot.mjs after            # 快照送到 xgz
node apps/desktop/scripts/macmini-browser-snapshot.mjs after homebot    # embedded-desk 要用的快照得送到 homebot
```

一台连不上时入口直接失败，不会自己换到另一台。

### SSH 别名

仓库只认两个别名：`xgz-mac-mini`、`homebot-mac-mini`；实际地址、走哪条路、私钥都不进仓库，由发起测试的那台机器自己的 `~/.ssh/config` 决定。入口强制 `BatchMode`、已知主机校验、6 秒连接超时，关掉 agent 和端口转发。

到 xgz-mini 有两条路：从发起测试的机器直连它的内网穿透地址，或者经 homes 跳一下（homes 只转发连接，不跑东西）。别把别名钉死在其中一条上：2026-12-13 02:40 实测，从 homes 到 xgz 的包全丢（走的是中继，只发不收），同一时刻从主工作 Mac 直连正常；03:12 又轮到直连那条超时了 45 秒。主工作 Mac 上现在配成「直连优先，直连不通才跳」：

```
Match originalhost xgz-mac-mini !exec "nc -z -G 3 <xgz 的地址> 22 >/dev/null 2>&1"
  ProxyJump homes-mac-mini
Host xgz-mac-mini
  HostName <xgz 的地址>
Host homebot homebot-mac-mini
```

**连接中途断了怎么办？** 长任务在测试机上独立运行。合盖、睡眠、换网络只会中断跟随。客户端发现 SSH 断开后每 5 秒重连一次，按已经收到的 stdout 和 stderr 字节数分别补发，最后返回原任务的退出码。重连预算 `CC_UI_REATTACH_MS` 默认沿用 `CC_UI_JOB_TIMEOUT_MS`（缺省 4 小时）。超时后可用下方的 `jobs` 和 `attach` 找回结果。首次重连查不到任务就返回原连接失败，不自动重跑。短任务和快照仍随原连接运行。

**Ctrl-C 会停任务，合盖不会。** 发起长任务的那条命令收到 SIGINT / SIGTERM 时，客户端会请求取消一次，分别以 130 / 143 退出。断网时取消可能送不到，恢复连接后用 `jobs` 核对，必要时再发 `cancel`。手动 `attach` 不一样：在那里按 Ctrl-C 只是不看了，任务照跑，要停它得明说 `cancel`。

**短任务和快照还是老样子。** `status`、开真实窗口的验收本身、三种快照接收仍随发起它的那条连接运行：连接一断，测试机上的进程下一次输出时发现客户端没了，按挂断处理，整组结束、关自有模拟器、放锁再退出（退出码 129）。

**以前不是这样（2026-12-13 以前）。** 所有任务的寿命都绑在发起它的那条 SSH 连接上，结果只经这条连接回来，连接一断这一趟就白跑。四十分钟的 App 全套从笔记本上发起，12-13 一晚上断了两次：00:40 笔记本合盖，当时测试机上的任务当场崩溃，一个死进程占着家族锁两个小时（#1205 修成干净收尾：掐线后 30 秒内放锁）；03:12 线路真断了一次，任务按挂断收了尾，但那一趟还是白跑。所以才把长任务改成脱离连接运行。

**2026-12-13 在 xgz-mini 上验过**（`app-maestro pair-invalid`，执行器随请求下发，启动器没换）：

- 任务跑到 25 秒时杀掉本机的 SSH 连接。测试机上任务照跑，家族锁还在它手里；这时 `jobs` 0.7 秒返回，显示 `running`。客户端提示连接断了，自己重连接着看，最后退出码 0；本机收到的 stdout 4430 字节，和测试机上 `out.log` 逐字节相同，不重不漏。
- 任务结束后 `attach <id>` 从头回放出同样的 4430 字节，退出码 0；对不存在的 ID 退出 66。
- 发起命令收到两次 SIGINT（模拟连按两次 Ctrl-C，第二次落在取消请求送出的途中）：4 秒后以 130 退出，测试机上任务的回执是 143，家族锁放了，没有残留的 Maestro、录屏进程，执行器 pin 也清了。取消请求自己一个进程组，就是为了第二次 Ctrl-C 打不到它。
- 同一天用它跑了两次 App 全套（各 45 分钟）。第一次在第 10 分钟杀掉本机的 SSH 连接：客户端提示后每 5 秒重连，接上以后一直跟到结束，退出码和测试机上的回执一致（1，那一趟有两条流程红，原因见下面「流程之间经钥匙串串味」）；本机收到的 stdout 133307 字节，和测试机上 `out.log` 的 sha256 相同。第二次没掐线，37 条全过，退出码 0。被杀的那条连接会在测试机上留下一个指向死进程的执行器 pin，不占缓存，下一次请求交付时由启动器清掉。**真的合盖、睡眠没有试过**，只模拟了连接被杀。

### xgz-mini 的环境（2026-12-12 装）

全部在 `/Users/xgz/ci/cc-ui-lab` 里，没用 sudo，没用 brew 装东西，没改任何 shell 配置：

| 路径 | 是什么 |
|---|---|
| `active.json` | `root`、`browserSourceRoot`、`browserRuntimeRoot` 都指向 `base-20261212`；接收快照后多出 `browserRoot`、`appRoot`。 |
| `macmini-lab-bootstrap.mjs` | 启动器，`lab-install` 装的，版本 1 |
| `base-20261212/project` + `snapshot.json` | 公开源码缓存，`486f6547` 的单提交浅克隆，直接从 GitHub 取 |
| `base-20261212/toolchain/bin/bun` | Bun 1.3.14（与 CI 同版本），核对过官方 SHASUMS256 |
| `base-20261212/cache/browser` | Playwright 1.61.1 配的 `chromium_headless_shell-1228` 和 `ffmpeg-1011` |
| `base-20261212/offline-tests.sb` | 断网规则，与 homebot 那份逐字节相同（sha256 `c3255e9f…f75d7`） |
| `bun-cache` | 公开 JS 依赖缓存。快照接收时断网安装依赖，全靠它 |
| `app-tools/java` | Temurin JRE 21.0.13.1，核对过 Adoptium 给的 sha256 |
| `app-tools/maestro` | Maestro 2.12.1（发布包 sha256 `54dbb071…dd9d7`） |
| `app-tools/ruby`、`app-tools/libyaml` | Ruby 3.3.6、libyaml 0.2.5，源码编译，各自核对过 sha256。系统自带的 Ruby 2.6 装不了现在的 CocoaPods（依赖要 ≥ 3.3）。OpenSSL 用的是那台机器 brew 里已有的 `openssl@3` |
| `app-tools/gems` | CocoaPods 1.16.2 |

还没装的：Rust（`unit` 的原生单测要用，登记的位置是 `rust/toolchains/stable-aarch64-apple-darwin`）。这条道在这台上还没跑过。

Rust 是有意没装的（2026-12-13 定）：`unit` 道里的原生单测跑的是 lab 的底座源码，不是当前提交（见下面「`unit` 跑的是什么」），装了也验不到你的改动。当前提交的 Rust 单测 2026-12-13 起由 CI 的 `desktop · rust tests` 跑（见 [ci-and-flakes.md](ci-and-flakes.md)）。

**依赖变了要重新预热，这一步现在还得人来做。** 快照接收和测试都是断网的：`bun.lock` 里出现缓存没有的包，或者 Playwright 升级后要换浏览器版本，`macmini-browser-snapshot.mjs` 或 `browser` 会失败。预热的做法是在测试机的 lab 里取一份目标提交，联网跑一次 `bun install --frozen-lockfile --ignore-scripts`（`BUN_INSTALL_CACHE_DIR` 指到 `bun-cache`）和 `playwright install --only-shell chromium`（`PLAYWRIGHT_BROWSERS_PATH` 指到 `cache/browser`）。两台测试机的 `BUN_INSTALL_CACHE_DIR` 都指向 `~/ci/cc-ui-lab/bun-cache`，预热时同样要拿家族锁并把临时 `HOME` 放在 lab 内。App 道已经有 `app-prepare` 做这件事；桌面浏览器道缺一个对应的登记入口，是欠的账。

### 查看和取消长任务

`browser`、`unit`、`app-prepare`、`app-build`、`app-maestro` 和 `embedded` 系列的 `-build` 构建都脱离 SSH 运行。真实窗口验收本身仍沿用原路径。以下命令默认查 xgz，任务在 homebot 上时要在末尾加 `homebot`。

```bash
node apps/desktop/scripts/macmini-ui.mjs jobs [xgz|homebot]
node apps/desktop/scripts/macmini-ui.mjs attach <id> [xgz|homebot]
node apps/desktop/scripts/macmini-ui.mjs cancel <id> [xgz|homebot]
```

`jobs` 每行列出一项任务的 ID、命令、开始时间、状态和已知退出码。手动 `attach` 从头回放两份日志，追到任务结束，找不到 ID 时退出 66。`cancel` 向任务进程组发 SIGTERM，等它收尾、放锁并写出结果，最多等 60 秒。对已结束的任务再次取消也会成功。

任务目录是测试机上的 `~/ci/cc-ui-lab/jobs/<id>/`（0700）。里面有原始请求 `body`、进程信息 `state.json`、`out.log`、`err.log` 和退出回执 `result.json`。每次新建任务时删除已结束超过 7 天的目录。运行中或缺回执的目录保留。进程消失但没有回执时，`jobs` 显示 `lost`，`attach` 报错并退出 1。任务自己的退出码恰好是 255 时，回执里照实记 255，跟随和 `attach` 按 1 报告：255 是 SSH 报「连接没了」的码，原样交回去客户端会把一个已经结束的任务当成断线，一直重连。

### 写 App 流程时留意

- **iOS 上 `hideKeyboard` 是从屏幕正中划一小下，正中要是个按钮就会被当成点击。** 单行输入框按回车就失焦，用回车收键盘。
- **先滚到再点。** 就地展开的选项可能在屏幕外。
- **流程只在英文界面下验证过。** 自有设备的系统语言是英文；流程里写的中文备选没有被跑到过。
- **流程之间会经钥匙串串味。** App 把选的语言存在钥匙串里，`launchApp: clearState` 清不到，所以运行器在每条流程开始前执行 `simctl keychain <自有设备> reset`；重置失败就把这一条记成失败。
- 流程失败可能在模拟手机上留下系统框，结束 App 它也不走，所以失败以后运行器先重启自有模拟器。
- 从笔记本发起长任务时用 `caffeinate -s` 包一层（只在接电源时保持唤醒）。

### homebot 换提交、换依赖时

- **JS 依赖缓存**：`~/ci/cc-ui-lab/bun-cache`，联网预热到目标提交。
- **Cargo 缓存**：`cc-pet-feel-20261101/cargo-cache`。那台连不上 crates.io 的索引，所以这个 Cargo home 里的 `config.toml` 把 crates.io 换成 USTC 的 sparse 镜像；完整性仍由 `Cargo.lock` 的 checksum 把关，构建照旧 `--offline --locked`。预热：拿目标提交的 `apps/desktop/src-tauri` 到 lab 里的临时目录，用这个 `CARGO_HOME` 联网跑一次 `cargo fetch --locked`，再加 `--offline` 确认离线能过，删掉临时目录。持家族锁做。
- **快照要从有名字的分支上送**：`macmini-browser-snapshot.mjs` 在 detached HEAD 上会拒绝。

## mini 做什么、不做什么（2026-11-27 主人同意）

- **断言以 CI 为准。** 合并门跑核心几页，每晚跑整个 `apps/desktop/playwright`（Chromium）。mini 原来的标准 browser 道只跑其中 19 个 spec、同一个内核，通过与否是 CI 的子集，不再当验收门。
- **mini 的浏览器道只出截图。** 跑的是会往 `WECHAT_CC_DESIGN_SHOTS` 写图的那些 spec（`macmini-ui-entry.test.mjs` 按仓库现状核对这份清单：加了出图的 spec 就得加进来）。截图给人和模型看排版、对照前后版本；这是 CI 给不了的。
- **mini 独有、继续是门的：** App（iOS 模拟器 + Maestro）、原生桌面（Tauri 窗口内）、截图审阅。
- 「UI 验收必须先在 mini 通过」（AGENTS.md）指的就是这三样；单纯 Playwright 断言绿不绿看 CI。

## 所有 job 共用机器锁（2026-11-06）

并行任务可设置 `CC_UI_EXPECTED_SOURCE=<40位提交>` 固定本轮期望源码；本地严格校验并经 SSH 传递，远端持锁后、创建输出/运行任何测试前核对。App 与 browser 都拒绝排队期间换掉的快照，避免把另一任务的界面误记为本轮验收。

所有 mini 上的 job 必须走本仓库入口、拿 `~/ci/lock`；禁止 SSH 直接运行临时 `/private/tmp/*.mjs`、单独 vitest/Playwright、构建或另开 verify。新客户端随请求交付执行器，见下一节。`status` / `app-status` 只读探测，只有交付缓存时短暂持锁。

锁用原子 mkdir，`info` 为 `pid=/since=/owner=`，owner 是 `wechat-cc <lane> <sha7>`，pid 是远端执行 job 的进程。过期规则与家族 runner 一致：无 pid 过期；pid=0 预留超过 900 秒过期；其余 pid 不存在过期。排队打印「家族 check 在跑 <owner>,等它」。拿锁后等 1 分钟负载 ≤ 核数 × 1.5 才开始，等待期间保持锁。完成、失败、INT/TERM/HUP 或超时均停止自有子进程并核对拥有权释放；SIGKILL/断电无法执行清理，下次按死 pid 回收。

新版回收者用 `~/ci/lock.reclaim.sqlite` 串行复核过期的 `info`，原子移走目录后再次核对，只清理移走的目录。旧 runner 仍用原来的方式持锁。刚建立且尚无 PID 的目录先留两秒给旧 runner 写入预留信息。旧 runner 自身的过期回收流程仍按其现有协议运行。

本地入口可设置 `CC_UI_LOCK_WAIT_MS`（默认 4 小时）、`CC_UI_LOAD_WAIT_MS`（默认 30 分钟）、`CC_UI_JOB_TIMEOUT_MS`（默认 4 小时）。只接受正整数毫秒，经 SSH 传给远端。任务预算从远端启动器开始接收请求时计算，包含请求头、交付排队和导入，执行器只拿剩余预算。超时停止自有进程组，不停止其他家族任务。任务收尾可持锁删除自己建立且未被 `active.json` 引用的临时任务目录。App 和 browser 快照由接收器按下述规则自动保留和清理。

## 执行器随请求交付

维护者对每台已登记的测试机手动运行一次 `node apps/desktop/scripts/macmini-ui.mjs lab-install [xgz|homebot]`，默认 xgz（两台都在 2026-12-12 装过，版本 1）。安装走原 SSH 目标，先检查机器身份，持家族 `~/ci/lock`，打印现有启动器和新启动器的版本、摘要，再在 lab 真实目录内原子替换 `macmini-lab-bootstrap.mjs`。更换前保留上一版的内容摘要备份。这份启动器只负责交付协议，日常执行器改动随客户端生效。

客户端从当前工作树取明确登记的 Node 模块与 browser harness，按文件名排序，将文件字节编码为确定性的 JSON 小包。SSH stdin 依次传 4 字节大端头长度、带协议版本及 SHA-256 的 JSON 头（含包）、原请求正文。启动器限制头大小，检查机器与 SSH 会话，拒绝不支持的协议、摘要不符及非法文件名。随请求交付的锁模块用 lab 下的 `executor.lock` 串行保护缓存。短任务和快照交付时仍先拿家族锁。长任务和管理请求交付时只拿缓存锁，确保任务持有家族锁时仍可查询、跟随和取消。启动器持缓存锁核验已有缓存或在同一文件系统发布完整的只读 `executors/<sha256>/`；相同摘要复用目录，命中时也逐文件验字节。lab 顶层可按既有规则是外置盘链接，缓存及其条目必须在 lab 的真实目录内。哈希用于完整性校验；执行客户端提交的代码仍以受信任的 SSH 账号为权限边界。

发布后启动器在缓存中登记当前进程，释放锁，再从固定入口 import 执行。长任务子进程以自己的 PID 另登记一份 pin，退出时同步写回执并移除 pin。运行、准备和快照仍用原来的家族锁、离线限制与源码检查，启动器不会递归持锁。App 完整 Git archive 与已验证增量均沿原正文格式流式交给接收器；browser 接收器从请求包取三份规格、Playwright 配置与名单夹具，并把覆盖摘要写进快照回执。测试使用这份快照内的 harness，修改 harness 后要重新接收快照。产品源码仍只取目标 Git 提交。每次请求（含快照接收）顺手整理执行器缓存，保留最近用过的三份和仍被进程使用的全部版本。快照接收器继续独立执行原有快照保留规则。

旧客户端继续使用 lab 里的 `run.mjs`、`app-run.mjs`、`browser-run.mjs`、`app-snapshot.mjs` 和 `browser-snapshot.mjs` 及其旧目录；安装不动这些文件。新客户端固定调用启动器，版本不兼容时明确失败。多个工作树的执行器按哈希并存，`active.json` 的当前快照选择仍是共用的；验收应设置 `CC_UI_EXPECTED_SOURCE` 防止其他任务切换快照。确认没有旧客户端后再另行退役旧入口及其副本。第一次安装失败时可直接回到旧客户端；升级失败时可持家族锁把打印出的启动器备份原子换回原名。

### 已知限制

- 缓存校验与 Node 导入之间仍有时间差。拥有缓存父目录写权限的同账号进程可以在校验后替换目录或模块。摘要校验和只读目录依赖该账号协作，无法约束同账号写入。
- 缓存使用标记只记录启动器 PID。若启动器被 SIGKILL，脱离的子进程可能仍需读取该版本，后续清理却可能按保留规则回收它。
- 现场保留的旧 browser 包装器仍可能在 `design-unify-b1` 和 `design-unify-b1-fixes` 的旧提交上缺少 `roster-fixture.ts`，导致 Playwright 收集规格失败。新请求包随规格提供该夹具。

## lab 放外置盘

homebot 的 lab 在外置盘上（`~/ci` 整个在 `/Volumes/Build`），`status homebot` 会报 `lab_on_external_volume`。经 SSH 起的进程读外置盘不受限制；图形会话里的 launchd 任务（模拟器服务就是）读写会报 `Operation not permitted`，所以那台不跑模拟器。执行器以 lab 和候选路径的 `realpath` 做包含检查，拒绝经链接跳出 lab 的路径。

App（完整归档或校验增量）和 browser 快照在原子更新 `active.json` 后，持同一把机器锁清理旧快照。保留 `active.json` 任意字段引用的快照，即使字段指向快照内的文件或子目录。另按目录名末尾的时间戳分别保留最新两份未引用的 App 快照和 browser 快照。清理范围是 lab 真实目录的直接子目录，且目录名须匹配 `^(app|browser)-[0-9a-f]{40}-[0-9]+$`。符号链接、runtime、executor 和工具目录均跳过。每次删除失败只记一行日志，本次快照仍算激活成功。

## 健康检查

`status` 的输出带 `health`：lab 所在盘的剩余空间、`~/ci/lock` 有没有人拿着（拿了多久、持有进程还在不在）、App 和 browser 快照各几份、lab 的真实路径。每个要排队的任务拿锁之前也看一遍，有问题打一行 `{"step":"lab-health","warnings":[…]}`，只提醒、不拦。会报的：剩余不足 20 GiB（`disk_low`）、持有进程已死（`lock_stale`，下一个任务会收回）、活着但拿了两小时以上（`lock_held_long`）、某种快照超过 4 份（`snapshots_piling_up`，说明自动清理没起作用）、lab 在外置盘上（`lab_on_external_volume`）。读不到的部分记成 `*_unknown`，检查本身不会让任务失败。

## homebot 的隔离入口（2026-11-01 加入，2026-12-12 起是开窗口的道唯一能跑的机器）

`Homebot’s Mac mini` 是家族检查机，没人用的专用账号。只接受 `/Users/homebot` 与该机器名的精确组合；不能交换两台机器的用户名，也不接受主人的 Mac。环境限定为 `/Users/homebot/ci/cc-ui-lab/cc-pet-feel-20261101`，与其他项目分开。

```sh
node apps/desktop/scripts/macmini-ui.mjs status homebot
node apps/desktop/scripts/macmini-ui.mjs embedded-build homebot
node apps/desktop/scripts/macmini-ui.mjs embedded homebot
```

该目标使用 `homebot-mac-mini` SSH 别名；实际地址与私钥不进仓库。需要任务自己的 SSH 配置时，可通过 `CC_UI_SSH_CONFIG` 指向主机上的绝对文件路径，仍强制已知主机校验、关闭代理和 X11 转发。一台连不上时入口直接失败，不会自己换到另一台；要换就点名。

两台 mini 的入口统一持有家族 `~/ci/lock`。已有检查锁时排队；结束时核对自己写入的拥有权内容，只释放本次锁。公开 Bun/Cargo/浏览器依赖放在新 lab；安装阶段可以下载公开依赖，测试与 UI 构建仍使用拒绝外连的限制和空状态。原 Home’s lab、全局检查配置、家庭数据、relay 与其他项目不修改。

QA identifier、debug/production 编译限制与回环 4199 驱动不因换机器而放宽；QA 窗口包现在只认 homebot 这一对身份。具体新环境的安装、离线探针和验收状态以每批回执为准，入口存在本身不代表原生验收通过。

## `unit` 跑的是什么

**`unit` 跑的是 lab 里的底座源码，不是你当前的提交**（两台上的底座都是 2026-11-06 的 `486f654`）。它和 `browser`、`embedded*`、App 那几条道不一样，不走快照。所以它通过只说明测试机这套环境还能用，不能当成对当前改动的验收：当前提交的 JS 单测看 CI 的 `build`，桌面壳的 Rust 单测看 CI 的 `desktop · rust tests`。

`affected`、`full`、`full-platform` 已停用，两端直接拒绝；verify 在主 Mac 运行。每轮日志和结果位于快照（或底座）下 `artifacts/<时间>-<命令>/`。

编主人自己用的完整应用不走这里：`scripts/own-app.sh build`，不占整机锁（`deploy.md`「主人自己电脑上的桌面 app」）。

## 离线边界

`embedded-build`、`embedded`、无界面浏览器、Rust 通过 lab 里的 `offline-tests.sb` 运行，允许回环请求并拒绝外连。实际探针确认 `127.0.0.1` 可用，向保留的外部地址建立连接被系统以 EPERM 拒绝。依赖安装阶段只下载公开开发工具，测试阶段 Cargo 使用 `--offline --locked`。

原生 QA 页面使用现有的合成 API、受限 IPC 包装与独立空状态目录，入口只允许 `com.tendhearth.cc-motion-qa-20261029` 这一个包。

**硬件鼠标和键盘输入没有覆盖。** 以前想用 Appium 补（`native-smoke`、`capture`、`doctor`），macOS 要人在那台机器上点授权，两台测试机又都没装，没有跑通过，2026-12-29 删了。

## Tauri 应用内测试已跑通

主人后续指定优先应用内驱动。`embedded` 只运行 mini 上的独立 QA 包，使用已发布的 `tauri-plugin-wdio-webdriver =1.5.1`，通过标准 HTTP 协议直接驱动，无需 npm 测试客户端。显式 Cargo feature `qa-webdriver` 只允许 debug、专属 QA identifier，以及 `/Users/homebot` + `Homebot’s Mac mini` 这一对精确身份（2026-12-12 前还认 `/Users/home` + `Home’s Mac mini`；有人在用的 xgz 那台不在其中，QA 窗口在那里起不来）；发布构建启用该 feature 会编译报错。普通构建不注册驱动，测试服务固定监听 `127.0.0.1:4199`。QA 模式同时拒绝 CLI/daemon 参数和 native CLI 执行。

2026-10-30 在 mini 锁屏状态下，已实际验证真实 WebKit 页面、改变后的非空 PNG 截图、原生后台命令拒绝，以及真实浮窗 240×300 → 269×336 → 240×300 的尺寸变化。截图来自 `WKWebView.takeSnapshot`，不是桌面截屏；像素解码证明存在多种颜色，界面变化后像素摘要不同。整个进程树使用现有离线限制和独立空状态目录，没有系统鼠标输入或 XCTest 授权。

应用内驱动的鼠标事件是 `isTrusted=false` 的 DOM 事件，不产生 AppKit 原始鼠标事件。驱动返回成功不能证明原生窗口拖动；拖动回归必须独立读取实际窗口几何，并记录硬件输入覆盖范围。拖动回归另外通过 WebKit → Rust → AppKit 读取实际位移、尺寸、首次点击策略和关闭前的磁盘保存结果。2026-10-30 基线窗口未移动且原生 `acceptsFirstMouse=false`；修复后在未激活窗口上观察到 AppKit 位移 −80/+40 点，尺寸仍为 240×300，`acceptsFirstMouse=true`。这证明应用内拖动链路，硬件鼠标投递与跨屏捕获仍是覆盖边界。

macOS 使用浏览器全局逻辑坐标的位移与原生窗口起点移动窗口，不再依赖经过异步 IPC 后的 `NSApp.currentEvent`。控制器串行等待原生位置确认，合并中途移动，松手保存实际位置；失焦、取消和控制按钮会结束当前手势。Windows/Linux 保留已有系统拖动。QA 页面只在测试包记录命令完成回执与界面就绪状态；普通构建没有这些标记。每次新开窗口都等待模块绑定结束，读就绪状态采用可恢复的幂等 WebKit 探针，拖动和写命令不自动重试。

桌面设置与交办也可以用同一个独立 QA 身份验收。先把已推送的候选提交送进浏览器快照，再用同一提交运行原生构建与验收。

```sh
node apps/desktop/scripts/macmini-browser-snapshot.mjs after
CC_UI_EXPECTED_SOURCE="$(git rev-parse HEAD)" node apps/desktop/scripts/macmini-ui.mjs embedded-desk-build
CC_UI_EXPECTED_SOURCE="$(git rev-parse HEAD)" node apps/desktop/scripts/macmini-ui.mjs embedded-desk
```

这条路径在快照里构建，复用 lab 的公共工具与 Cargo 缓存，运行前核对源码提交、tree 和二进制。真实桌面页面使用合成 IPC，走一遍选择 Agy 模型和读取失败后重试交办选项。回执和截图位于该快照的 `artifacts`。覆盖的是原生 WKWebView 中的页面与 DOM 交互，锁屏时系统鼠标和键盘验收仍需另行执行。

`embedded-desk` 在小岛之前先验网页点选（`macmini-embedded-web-pick.mjs`）：单独的窗口只开得了本机网页、网页调不到 app 的任何命令也走不出本机、截图拍得成（`web-pick.jpg` 在产物里）。驱动的点击不是真的鼠标，网页里那段脚本不认，「点一下选中」由 `playwright/web-pick.spec.ts` 用真的鼠标点验。

`embedded-desk` 的最后一段验屏幕顶上的小岛（`macmini-embedded-island.mjs`，2026-12-14 在 homebot 上跑通）。它用主窗口那个开关背后的同一条命令 `island_set_enabled` 打开小岛；小岛页面的数据来自合成 IPC 里两条假的后台路由（`GET /v1/subscribe/terminal` 回两条写死的会话，其中一条在等；`POST /v1/cli/focus` 只记下被问了什么）。原生事实经 `qa_webdriver_native` 读 AppKit（只读）：类链里有 `CCIslandPanel` 和 `NSPanel`、样式带「不激活」、不能成为键盘窗口和主窗口、层级高于主菜单、显示着、无边框且底色全透明、贴着屏幕顶边居中、大小等于页面要的大小；展开和点一行收起以后再各读一遍。然后关掉（窗口没了、app 里没有多出来的窗口、主窗口还能开关设置），再打开并带着它退出（QA 包里一条只认固定口令的事件，走的是菜单「退出」那条路），看退出码是 0、系统没有给 QA 包写崩溃报告。回执在 `embedded-report.json` 的 `island` 一段，失败时还带 QA 包输出里和小岛有关的行。

这一段同样不发系统级输入：展开是往页面发一条宿主 → 页面的 `island://pointer` 事件，点一行是 `HTMLElement.click()`。所以系统的鼠标跟踪、「真点一下不激活 app」、刘海屏、切桌面空间和多块屏都没验到，回执的 `notExercised` 逐条列着。锁屏时 app 不在最前面、没有键盘窗口，「键盘窗口没变」验到的是开之前、开之后都没有。QA 包的小岛开关记在它自己的数据目录里（`ui/island-v1.json`），每趟起包之前和收尾时都写回「关」。

## App / Maestro lane

App 与桌面共用 mini 身份校验、BatchMode SSH、两端命令白名单、执行锁和每轮日志；没有主工作 Mac 回退。App 源码独立登记在 `active.json.appRoot`，不覆盖桌面的 `root`。快照只能来自**已经推到 GitHub 的提交**（在某个 `origin/*` 分支上，`git branch -r --contains` 查得到）；分支名只许字母、数字和 `._/-`。原来这里是一份手写的分支名单，每次验收都要临时往里加名字（2026-11-27 改掉）；名单代表的意思是「只送别人看得到的代码」，现在直接查这一条。仅传 Git archive 或校验过的增量，不复制 node_modules、忽略文件、账号或原生签名材料。

App 的新客户端与快照发送器共用启动器，并与桌面共享 `active.json` 和家族锁。旧版 `app-run.mjs`、`app-snapshot.mjs` 与 `app-executor/` 在过渡期按原路径保留。

```sh
# 在主机调用；只传源码，接收器在 mini 持锁创建新目录并原子更新 appRoot。
node apps/desktop/scripts/macmini-app-snapshot.mjs app-maestro-build3
# 也可选择 origin/dev；不写机器名去 xgz。App 的准备、构建和流程只能在 xgz，别把快照送去 homebot。
node apps/desktop/scripts/macmini-ui.mjs app-status
node apps/desktop/scripts/macmini-ui.mjs app-prepare  # 只准备公开依赖，允许下载
node apps/desktop/scripts/macmini-ui.mjs app-build
node apps/desktop/scripts/macmini-ui.mjs app-maestro terminal-sessions
node apps/desktop/scripts/macmini-ui.mjs app-maestro push-open
node apps/desktop/scripts/macmini-ui.mjs app-maestro account-login
node apps/desktop/scripts/macmini-ui.mjs app-maestro account-empty
node apps/desktop/scripts/macmini-ui.mjs app-maestro account-relogin
node apps/desktop/scripts/macmini-ui.mjs app-maestro cc-acts
node apps/desktop/scripts/macmini-ui.mjs app-maestro all
```

`app-maestro [flow|all] [xgz]`（只有 xgz 能跑）只接受协议中登记的流程名称，不接受文件路径、选项或任意命令。`all` 枚举快照中所有顶层 YAML，遇到未登记流程拒绝运行；子流程不单独作为套件。每条流程独立保存结果，全套中某条失败不吞掉其余结果。退出非零时看 `app-results.json` 与每步日志；构建失败时流程尚未执行，不能记成断言失败。

首次准备由整合者在测试机的 lab 内下载公开工具（xgz 那台 2026-12-12 装的版本和校验值见上面「xgz-mini 的环境」）：`app-tools/maestro/bin/maestro`、`app-tools/java/Contents/Home`（Java 21 runtime）及 `app-tools/gems/bin/pod`（需要时将 Ruby 与 libyaml 同样装在 app-tools 内）。不要运行会修改全局 shell 配置的安装器，不用 sudo。`app-status` 只读，不启动模拟器。工具、Expo/Bun 和 Pods 的公开依赖下载是准备阶段；先用 `app-prepare` 在 App 快照中安装锁定的 JS 依赖并缓存 CocoaPods 所需公开资源，prebuild 与 Pods 均在此显式准备阶段完成（Hermes 的 podspec 即便已有缓存也会查询远端元数据）。准备回执记录快照与 Podfile.lock 摘要；之后 `app-build` 的 Release 构建与 Maestro 子进程沿用拒绝外连、允许回环的 `offline-tests.sb`。缺缓存时明确失败，不在测试命令中隐式联网。

构建使用模拟器 SDK、仅模拟器 ad-hoc 签名、Release 内嵌 JS，带 `TENDHEARTH_UITESTS=1` 的模拟器验收标记以支持开发深链，不运行真机脚本或真实配对；不需要 Metro、Apple 账号、设备注册或生产凭据。`app-build` 写与快照对应的构建回执；更换快照必须重新构建。模拟器 device set 与 App 的 HOME 均位于 `appRoot` 下，只选择命名为 `CC UI Lab App` 的自有设备；不选择或清空已有个人模拟器。Maestro 的 PATH 中放置 lab 内 `xcrun` 包装器，所有 `simctl` 子命令显式添加同一个 `--set`；只改 HOME 无法改变 CoreSimulator 默认设备集。Xcode 27 的 xcodebuild 目的地枚举不包含自定义设备集，因此 lane 解压 Maestro 官方 JAR 中的模拟器 runner，通过同一 `simctl --set` 安装与启动，再用 Maestro 自带的 `USE_XCODE_TEST_RUNNER=1` 连接该 runner。Maestro 2.12 每条流程先选择空闲端口；执行器读取该轮 debug 日志中与自有 UDID 对应的端口，再以 `SIMCTL_CHILD_PORT` 启动 runner。HTTP 只监听回环；不能预先启动固定 22087 的 runner，否则 CLI 会选择另一端口。这只接管 runner 生命周期，不修改系统授权。每轮显式安装该快照生成的包，指定 UDID 运行 Maestro，并在结束后关闭自有设备。

运行 `computers-*` 流程前，在 lab 的 `active.json` 显式设置 `"appAccountEnabled": true`，再运行 `app-prepare` 和 `app-build`。验收构建资格本身只开放测试账号源及夹具。

与桌面一样，Seatbelt 的证据范围是所启动的构建/驱动子进程；CoreSimulator 系统服务派生的 App 不因驱动在沙盒中就自动获得相同网络限制。只运行无配对演示流程，不能把它当作真实推送、真实中继或模型验收。mini 锁屏或 XCTest 首次系统授权可能阻塞；由主人在 mini 正常解锁/确认，不改 TCC、不绕过身份验证。

Expo SDK 57 的 JSI 依赖在编译时嵌套调用 SwiftPM；macOS 不允许在外层 Seatbelt 中再次套沙盒。`app-prepare` 会先解析其本地 Package.swift、缓存清单元数据，并仅修改已知依赖脚本的 `env -i` 环境转发：固定 PATH、TMPDIR 与 CFFIXED_USER_HOME 到 lab，并显式设置两阶段共用的 `packageCachePath`。脚本其它内容和 SwiftPM 沙盒/插件校验选项不变，未知脚本形状直接拒绝；准备回执包含修改后的脚本摘要。正式编译仍受原有外层断网规则限制，缓存失效时失败并要求重新准备。

### Lab 专用宏插件沙盒例外（整合者批准）

`app-build` 仅在 lab 的 xcodebuild 命令行传入 `OTHER_SWIFT_FLAGS=$(inherited) -disable-sandbox`，关闭 Swift 宏插件的内层沙盒。原因是现有外层 Seatbelt 中再次调用 `sandbox_apply` 会返回 EPERM；允许 exec/read/temp/IPC 不能解决嵌套沙盒限制。外层 `offline-tests.sb` 及其网络拒绝保持原样，构建仍拒绝外连。此参数不写入 iOS 工程、EAS、Xcode 默认值或正式发布配置，也不应用于准备与 Maestro 通道。干净构建必须删除此前控制构建的 derived data 和成功回执后重跑，不能以缓存命中代替宏编译证据。

### 桌面浏览器快照

`browser` 与其他通道共用启动器，使用独立的 `active.json.browserRoot`，不影响原生桌面和 App 的快照选择。可在持锁维护时以 `browserRuntimeRoot` 固定已核验的公开浏览器及 profile 根，以 `browserSourceRoot` 固定 486f6547 源码缓存。两者的真实路径均须在 lab 内，接收器仍核验 commit 与 blob。

`macmini-browser-snapshot.mjs before|after`：`before` 取 HEAD 与 `origin/dev` 的共同基线，`after` 取已推送的 HEAD，用来出改动前后的对照截图。只传 Git archive 差异包与完整目标 tree 清单。接收器拿家族锁后创建空的 `browser-<sha>-<time>/project`，没变的文件从公共源码缓存复制并逐个核对 Git blob，变化的文件来自差异包。清单重建的 tree、commit 对象、每个 blob 与可执行 mode 都必须匹配目标，不匹配即失败；拒绝路径逃逸、链接与额外路径。之后离线安装这份快照自己的依赖，核对 workspace 包仍解析到该快照。不复制 node_modules、原生生成物、账号或其他忽略文件。App 的 `--receive-verified` 走同一套核验，只更新 `appRoot`。

before / after 覆盖请求包中同一份截图 harness，不覆盖产品代码；摘要记在 `snapshot.json`。`before` 只跑 `design-unify-shots` 和 `cc-alive-shots` 两份对照。

入口拿锁后核对快照未在排队期间切换，预检 4198 空闲（占用即失败，不杀未知进程），测试 HOME、TMP、状态与输出均在本轮目录。全程 headless、拒绝外连，不启动 Xcode、模拟器或真实 daemon。截图在该快照 `artifacts` 的 `design-shots/` 下。快照保留按「lab 放外置盘」一节的规则执行。
