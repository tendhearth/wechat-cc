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
| 不开窗口的道：`status` `browser` `unit` `production-build` `app-status` `app-prepare` `app-build` `app-maestro` | 跑，不点名机器时默认来这台 | 点名才来 |
| 开窗口的道：`embedded` `embedded-build` `embedded-desk` `embedded-desk-build` `native-smoke` `capture` `doctor` | **拒绝** | 跑，不点名机器时默认来这台 |
| lab 在哪 | `/Users/xgz/ci/cc-ui-lab` | `/Users/homebot/ci/cc-ui-lab`（实际在外置盘 `/Volumes/Build`） |

**homes-mac-mini 不再跑任何测试。** 它是大脑，跑着微信中枢和 brain 会话，只当 SSH 跳板。入口的机器名单（`apps/desktop/scripts/macmini-ui-protocol.mjs` 的 `MINIS`）里已经没有它，`home` 这个名字会被当成未知机器拒绝。

那台上的旧 lab 2026-12-13 已停用:常驻的 Appium LaunchAgent(`com.tendhearth.cc-ui-lab.appium`)已卸掉,目录改名为 `/Users/home/cc-ui-lab.retired-20261213`。可以重新下载或重新构建的东西(依赖缓存、工具链、构建产物、模拟器、源码快照,共 66.7 GB)已删;各次运行的证据(截图、录像、日志、回执)、配置、脚本和 Appium 运行目录留着,约 12 GB,要不要删由主人定。原路径 `/Users/home/cc-ui-lab` 下只剩几个同名的桩脚本:还停在旧提交上的会话连过去,会得到一句「这台不再跑测试,同步到 dev 后用 xgz-mini / homebot」并以 2 退出。

机器名单只有 `MINIS` 这一处是事实源。另外两处必须跟它一致，各有测试盯着：单独装在测试机上的启动器 `macmini-lab-bootstrap.mjs`（它不能 import 别的文件），和 Rust 里决定 QA 窗口包能不能启动的 `apps/desktop/src-tauri/src/qa_webdriver.rs`。

### xgz-mini 上的规矩：不弹窗、不抢焦点、不用人点

主人 2026-12-12 的原话：「测试弹窗在 xgz 上不行。应该不要去影响使用的人，而且大部分是无人值守，不可能弹窗还要点击。」

所以会开出真实窗口的道在这台上跑不起来，四处各拦一次：

1. 本机入口发 SSH 之前就报 `WINDOW_BLOCKED`，不连机器。
2. 测试机收到请求后，在读配置、排队、拿锁、建目录之前再查一遍，退出 2（和 `NATIVE_BLOCKED`、`APP_BLOCKED` 一样，意思是「这台机器不做这件事」，不是测试失败）。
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
node apps/desktop/scripts/macmini-ui.mjs app-maestro chat homebot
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

**短任务和快照还是老样子。** `status`、`doctor`、开真实窗口的验收本身、三种快照接收仍随发起它的那条连接运行：连接一断，测试机上的进程下一次输出时发现客户端没了，按挂断处理，整组结束、关自有模拟器、放锁再退出（退出码 129）。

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
| `active.json` | `root`、`browserSourceRoot`、`browserRuntimeRoot` 都指向 `base-20261212`；接收快照后多出 `browserRoot`、`appRoot`。这台不装 UI 驱动，所以没有 `endpoint` 和 `runtime` |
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

还没装的：Rust（`unit` 的原生单测和 `production-build` 要用，登记的位置是 `rust/toolchains/stable-aarch64-apple-darwin`）和 `production-build` 要的 `public-inputs/sd-cli`。这两条道在这台上还没跑过。

Rust 是有意没装的（2026-12-13 定）：`unit` 道里的原生单测跑的是 lab 的底座源码，不是当前提交（见下面「homes 那台当测试机时的环境」里讲各条道的那一段），装了也验不到你的改动。当前提交的 Rust 单测 2026-12-13 起由 CI 的 `desktop · rust tests` 跑（见 [ci-and-flakes.md](ci-and-flakes.md)）。等哪天要在这台上跑 `production-build` 再装。

**依赖变了要重新预热，这一步现在还得人来做。** 快照接收和测试都是断网的：`bun.lock` 里出现缓存没有的包，或者 Playwright 升级后要换浏览器版本，`macmini-browser-snapshot.mjs` 或 `browser` 会失败。预热的做法是在测试机的 lab 里取一份目标提交，联网跑一次 `bun install --frozen-lockfile --ignore-scripts`（`BUN_INSTALL_CACHE_DIR` 指到 `bun-cache`）和 `playwright install --only-shell chromium`（`PLAYWRIGHT_BROWSERS_PATH` 指到 `cache/browser`）。两台测试机的 `BUN_INSTALL_CACHE_DIR` 都指向 `~/ci/cc-ui-lab/bun-cache`，预热时同样要拿家族锁并把临时 `HOME` 放在 lab 内。App 道已经有 `app-prepare` 做这件事；桌面浏览器道缺一个对应的登记入口，是欠的账。

### 查看和取消长任务

`browser`、`unit`、`production-build`、`app-prepare`、`app-build`、`app-maestro` 和 `embedded` 系列的 `-build` 构建都脱离 SSH 运行。真实窗口验收本身仍沿用原路径。以下命令默认查 xgz，任务在 homebot 上时要在末尾加 `homebot`。

```bash
node apps/desktop/scripts/macmini-ui.mjs jobs [xgz|homebot]
node apps/desktop/scripts/macmini-ui.mjs attach <id> [xgz|homebot]
node apps/desktop/scripts/macmini-ui.mjs cancel <id> [xgz|homebot]
```

`jobs` 每行列出一项任务的 ID、命令、开始时间、状态和已知退出码。手动 `attach` 从头回放两份日志，追到任务结束，找不到 ID 时退出 66。`cancel` 向任务进程组发 SIGTERM，等它收尾、放锁并写出结果，最多等 60 秒。对已结束的任务再次取消也会成功。

任务目录是测试机上的 `~/ci/cc-ui-lab/jobs/<id>/`（0700）。里面有原始请求 `body`、进程信息 `state.json`、`out.log`、`err.log` 和退出回执 `result.json`。每次新建任务时删除已结束超过 7 天的目录。运行中或缺回执的目录保留。进程消失但没有回执时，`jobs` 显示 `lost`，`attach` 报错并退出 1。任务自己的退出码恰好是 255 时，回执里照实记 255，跟随和 `attach` 按 1 报告：255 是 SSH 报「连接没了」的码，原样交回去客户端会把一个已经结束的任务当成断线，一直重连。

### 2026-12-12 在 xgz-mini 上实际跑过的

都经仓库入口、拿家族锁，源码是本分支已推送的提交 `3b0f50f8f`：

| 道 | 结果 |
|---|---|
| `lab-install` | 装上启动器（排在别的家族检查后面等到锁才装） |
| `status` | 退出 0；`windows: false`，不连 UI 驱动 |
| `macmini-browser-snapshot.mjs after` | 通过：增量源码核对、断网安装 1732 个包 |
| `browser` | 第一次 30 条失败，全是 `spawn bun ENOENT`：夹具从 PATH 起 bun，而 PATH 里只有账号主目录的 `~/.bun/bin`，这台账号下没装。把登记的那份 Bun 放进 PATH 后 **90 条全过**，出了 96 张截图 |
| `macmini-app-snapshot.mjs` | 通过（核验过的增量） |
| `app-status` | 工具齐：Bun 1.3.14、Expo 57.0.26、Xcode 27.2、Java 21、Maestro 2.12.1、CocoaPods 1.16.2。第一次跑完那个账号主目录里多出 `~/.maestro`（JVM 的主目录不看 `$HOME`），已改成落在 lab 里并删掉了那个目录 |
| `app-prepare` | 通过 |
| `app-build` | 通过：断网沙盒内 Release 构建 `BUILD SUCCEEDED`，约 4 分钟 |
| `app-maestro chat` | 通过。模拟器全程没有窗口：系统登记表里多出的只有 CoreSimulator 自己的渲染服务（`SimMetalHost`、`SimRenderServer`），前台应用没变，结束后自有设备关机 |
| `app-maestro all` | 37 条里 **35 条通过**，约 42 分钟。没过的两条是流程自己的问题，见下。这一趟跑的时候那台机器上正有人在用（前台是别人的应用），132 次采样前台应用一次没变，登记表里多出的只有类型为 `BackgroundOnly` 的 CoreSimulator 渲染服务，残留进程数一直是 0。**2026-12-13 两条流程和钥匙串串味都修好以后重跑：37 条全过**（见下） |

App 全套一共发起了七次才跑完，前六次每次撞出一个问题，都修在这次的改动里：

| 第几次 | 停在哪 | 原因 | 怎么修的 |
|---|---|---|---|
| 1 | 第 30 条 `pair-link`，等了 13 分钟手动停的 | 测试驱动没起来，Maestro 每 120 秒重等一轮，没有尽头；另外每条流程都留下一个孤儿 `simctl`，攒了 30 个 | 单条流程限时 10 分钟；圈设备集的那层 `xcrun` 改成 `exec`；每一步结束把同组的后台进程收掉 |
| 2 | 同一条，10 分钟整被结束，下一条接着卡 | `pair-invalid` 失败时在模拟手机上留下相机授权框，挡住后面每一条的测试驱动（`Failed to background test runner within 30.0s`） | 先试了「下一条开始前结束 App」，见第 6 次 |
| 3 | 第 14 条 | 发起测试的笔记本合盖。测试机上的任务当场崩溃，死进程占着家族锁两个小时 | 客户端没了按挂断处理：收尾、放锁再退出 |
| 4 | 第 21 条 | 直连线路超时 45 秒 | 没什么可修的；测试机这次自己收了尾 |
| 5 | 第 5 条 | 笔记本电池供电下空闲睡眠 | 从笔记本发起长任务时用 `caffeinate -s` 包一层（只在接电源时保持唤醒） |
| 6 | 第 30 条 | 「结束 App」没用：框是系统的，App 没了它还在主屏上（截图确认） | 换成流程失败后重启自有模拟器 |
| 7 | 跑完 | — | `pair-invalid` 失败 → 重启 → `pair-link` 17 步全过 |

**两条流程本身是红的，和换机器无关。2026-12-13 另开一条改动修好了，两条都是流程自己的问题，产品代码没动：**

- `demo-walkthrough`：语言选项在开关下方就地展开，开关贴着屏幕下沿时选项在屏幕外，找不到 `settings-language-en`。改成点开关之后先滚到选项再点。
- `pair-invalid`：iOS 上 Maestro 的 `hideKeyboard` 是从屏幕正中划一小下。出了错误提示以后页面往下挪了三行，扫码按钮正好在屏幕正中，这一划被当成点击，弹出相机授权框，键盘收不掉。（当时以为是第二次点输入框时误触的，读了 Maestro 驱动才知道是收键盘那一下。）单行输入框按回车就失焦，改用回车收键盘。扫码按钮和输入框在同一个滚动区里，人能滚过去改，所以不是产品问题。

修好以后在 xgz-mini 上两条各跑两遍，四次都过。**写流程时留意：iOS 上 `hideKeyboard` 那一下从屏幕正中出发、只划很短一段，正中要是个按钮就会被当成点击。**

**流程之间经钥匙串串味（2026-12-13 发现，同日修在运行器里）。** 上面两条修好以后第一次跑全套，37 条里 `compose` 和 `goals-edit` 红了，单独重跑也红。问题不在这两条：

- App 把「设置里选的语言」存在钥匙串里，流程开头的 `launchApp: clearState` 清不到钥匙串。
- `demo-walkthrough` 修好以后会真的把语言切成英文、再切成中文，然后留在中文（修之前它走不到切语言那一步，所以一直没露出来）。之后同一台自有设备上的每一条流程、每一次运行都在中文界面下跑。
- 这两条的断言和手势是按英文界面写的。事项行的无障碍标签在中文下用全角逗号（`Maestro demo task，这一轮做完了，09:45`），`compose` 的正则写的是半角；`goals-edit` 里 `hideKeyboard` 那一划在中文版面下收不掉键盘。
- 证据：同一个快照上更早的六次运行，`compose` 看到的标签都是 `Maestro demo task, Done for this round, …`；`demo-walkthrough` 第一次通过之后变成中文。手工把设备的钥匙串重置一次，两条立刻恢复通过。

修法：运行器在每条流程开始前执行 `simctl keychain <自有设备> reset`（0.2 秒），排在失败后的重启之后、Maestro 之前。上一条过没过都做，因为带东西过来的可以是一条通过的流程，也可以是上一次运行；重置失败就把这一条记成失败，不在带着残留的设备上跑。

| 在 xgz-mini 上验的 | 结果 |
|---|---|
| 旧运行器：先跑 `demo-walkthrough`，再跑 `compose` | `demo-walkthrough` 过，`compose` 红（修复前的样子） |
| 新运行器：接着跑 `compose`、`goals-edit` | 都过，每条前面各有一步 `keychain-reset-*` |
| 新运行器跑全套（经脱离连接的任务，45 分钟） | **37 条全过**，37 步钥匙串重置，没有触发失败后的重启；结束后锁放了，自有设备关机，没有残留进程。全套上一次全过是 2026-11-06 在 homes 上（那时 16 条） |

（`goals-*` 四条流程随功能在 2026-12-25 删掉了。）

留意两点。**流程只在英文界面下验证过**：自有设备的系统语言是英文，钥匙串清掉以后 App 跟随系统；流程里写的中文备选（`(这一轮做完了|Done for this round)` 这类）没有被跑到过，`compose` 和 `goals-edit` 在中文界面下现在过不了。每个 App 快照有自己的设备集和设备，换快照天然是干净的；串味只发生在同一个快照的流程之间和多次运行之间。

homes 上最后一次跑全套是 2026-11-06（那时只有 16 条流程，全过），之后 App 和流程都改了很多，没有人再跑过全套；CI 不跑这些流程。

homebot 这次做了的：装上启动器；修好 `status`（它的源码底座是归档不是 git 克隆，原来一问提交号就崩）。`status homebot` 现在出报告，退出码仍是 1，因为那台没装 Appium，`native-smoke`、`capture`、`doctor` 本来就跑不了（见下面「外部桌面控制仍缺系统授权」）。**开窗口的 `embedded*` 当时没有在 homebot 上重跑**（文档里写的「上一次跑通是 2026-11-01」其实是 homes 那台的证据，homebot 这条道此前没跑通过）。

**2026-12-13 在 homebot 上跑通了**（dev `9aae7a411`）：`embedded-desk-build` 离线编译 1 分 36 秒出包，`embedded-desk` 开真实窗口验收通过。为此补了三样东西，换提交、换依赖时照这个来：

- **依赖缓存**：当时用 `~/.bun/install/cache` 联网预热到 dev `9aae7a411`（1732 个包，2.7 GB）。2026-12-27 起，快照和预热只用 `~/ci/cc-ui-lab/bun-cache`。那台 lab 里的 bun 是 1.3.12，CI 是 1.3.14，目前没出过差异。
- **Cargo 缓存**：`cc-pet-feel-20261101/cargo-cache`（606 个 crate，1.0 GB）。那台连不上 crates.io 的索引（`index.crates.io` 超时），所以在这个 Cargo home 里放了 `config.toml`，把 crates.io 换成 USTC 的 sparse 镜像。包的完整性仍由 `Cargo.lock` 里的 checksum 把关，构建照旧 `--offline --locked`。预热做法：拿目标提交的 `apps/desktop/src-tauri`（`Cargo.toml`、`Cargo.lock`、`build.rs`、`src/`）到 lab 里的临时目录，`CARGO_HOME` 指到这个缓存跑一次 `cargo fetch --locked`，再 `cargo fetch --locked --offline` 确认离线能过，删掉临时目录。持家族锁做。
- **快照要从有名字的分支上送**：`macmini-browser-snapshot.mjs` 在 detached HEAD 上会拒绝（`Check out a named branch…`）。整合者的主工作区常常是 detached 的，这时另起一个站在 `origin/dev` 上的有名分支工作区来送。

没补的：那台仍没装 Appium，`native-smoke`、`capture`、`doctor` 还是跑不了。

## mini 做什么、不做什么（2026-11-27 主人同意）

- **断言以 CI 为准。** 合并门跑核心几页，每晚跑整个 `apps/desktop/playwright`（Chromium）。mini 原来的标准 browser 道只跑其中 19 个 spec、同一个内核，通过与否是 CI 的子集，不再当验收门。
- **mini 的浏览器道只出截图。** 跑的是会往 `WECHAT_CC_DESIGN_SHOTS` 写图的那些 spec（`macmini-ui-entry.test.mjs` 按仓库现状核对这份清单：加了出图的 spec 就得加进来）。截图给人和模型看排版、对照前后版本；这是 CI 给不了的。
- **mini 独有、继续是门的：** App（iOS 模拟器 + Maestro）、原生桌面（Tauri 窗口内、Appium）、截图审阅。
- 「UI 验收必须先在 mini 通过」（AGENTS.md）指的就是这三样；单纯 Playwright 断言绿不绿看 CI。

## 所有 job 共用机器锁（2026-11-06）

`cc-alive-2` 的第二批动作验收使用同一受控快照入口：桌面 browser 对 before/after 都运行 `cc-alive-shots.spec.ts`，只覆盖同一份测试 harness，不覆盖产品代码；App 用已登记的 `app-maestro cc-motion`，进入现有 `dev-e2e?op=cc-motion` 离线检查页。截图均为合成信号，不能作为真实模型、配对或音频证据。App 使用核验过的增量源码传输，避免重复完整 archive。

并行任务可设置 `CC_UI_EXPECTED_SOURCE=<40位提交>` 固定本轮期望源码；本地严格校验并经 SSH 传递，远端持锁后、创建输出/运行任何测试前核对。App 与 browser 都拒绝排队期间换掉的快照，避免把另一任务的界面误记为本轮验收。

所有 mini 上的 job 必须走本仓库入口、拿 `~/ci/lock`；禁止 SSH 直接运行临时 `/private/tmp/*.mjs`、单独 vitest/Playwright、构建或另开 verify。新客户端随请求交付执行器，见下一节。`status` / `app-status` 只读探测，只有交付缓存时短暂持锁。

锁用原子 mkdir，`info` 为 `pid=/since=/owner=`，owner 是 `wechat-cc <lane> <sha7>`，pid 是远端执行 job 的进程。过期规则与家族 runner 一致：无 pid 过期；pid=0 预留超过 900 秒过期；其余 pid 不存在过期。排队打印「家族 check 在跑 <owner>,等它」。拿锁后等 1 分钟负载 ≤ 核数 × 1.5 才开始，等待期间保持锁。完成、失败、INT/TERM/HUP 或超时均停止自有子进程并核对拥有权释放；SIGKILL/断电无法执行清理，下次按死 pid 回收。

新版回收者用 `~/ci/lock.reclaim.sqlite` 串行复核过期的 `info`，原子移走目录后再次核对，只清理移走的目录。旧 runner 仍用原来的方式持锁。刚建立且尚无 PID 的目录先留两秒给旧 runner 写入预留信息。旧 runner 自身的过期回收流程仍按其现有协议运行。

本地入口可设置 `CC_UI_LOCK_WAIT_MS`（默认 4 小时）、`CC_UI_LOAD_WAIT_MS`（默认 30 分钟）、`CC_UI_JOB_TIMEOUT_MS`（默认 4 小时）。只接受正整数毫秒，经 SSH 传给远端。任务预算从远端启动器开始接收请求时计算，包含请求头、交付排队和导入，执行器只拿剩余预算。超时停止自有进程组，不停止其他家族任务。任务收尾可持锁删除自己建立且未被 `active.json` 引用的临时任务目录。App 和 browser 快照由接收器按下述规则自动保留和清理。以下旧验收记录属于历史证据，其中 mini verify 做法已被本节替代。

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

> homebot 的 lab 现在就在外置盘上（`~/ci` 整个在 `/Volumes/Build`），`status homebot` 会报 `lab_on_external_volume`。它不装 Appium、不跑模拟器，经 SSH 起的进程读外置盘不受限制，所以能用。下面是 homes 那台当测试机时的记录，那台 2026-12-12 起不再跑测试。

**2026-11-27 实测：Home’s mini 上暂时不能搬。** macOS 不让图形会话里的 launchd 任务读外置盘（`/Volumes/*` 报 `Operation not permitted`），Appium 的 LaunchAgent 和模拟器服务都属于这类；经 SSH 跑的命令不受影响，所以复制、核对都正常，换成链接后 Appium 却起不来（`spawn failed`，退出码 78）。要搬，得先有人在 mini 自己的屏幕上到「系统设置 › 隐私与安全性」给 node 和模拟器服务开外置盘访问，再用临时 LaunchAgent 读一下外置盘确认。没开之前 lab 留在内置盘，靠下面的自动清理控制占用。`status` 的 `health` 在 lab 真实路径落在 `/Volumes/` 下时会报 `lab_on_external_volume`。

lab 可放在内置盘或已挂载的外置盘。Home’s mini 迁移时，由维护者等当前 job 完成，持 `~/ci/lock` 暂停 Appium LaunchAgent，把整个 `/Users/home/cc-ui-lab` 迁到 `/Volumes/Build/cc-ui-lab`。确认旧路径已腾空、外置盘上的 lab 可读写后，在原位置建立符号链接。

```sh
ln -s /Volumes/Build/cc-ui-lab /Users/home/cc-ui-lab
```

`active.json` 中用旧入口写的绝对路径仍可经链接访问。Appium 的 `com.tendhearth.cc-ui-lab.appium` LaunchAgent 继续使用原路径（包括 `/Users/home/cc-ui-lab/runtime-20261030`）。确认卷已挂载且链接可用后再恢复 Appium 和 job。执行器以 lab 和候选路径的 `realpath` 做包含检查，拒绝经链接跳出 lab 的路径。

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

## homes 那台当测试机时的环境（历史，2026-10-30 至 2026-12-12）

> 这一节往下到文末，凡是写着 Home’s mini、`/Users/home/cc-ui-lab` 的，都是那台机器当测试机时的做法和证据，留着备查。命令本身还在用：不带机器名时，现在不开窗口的去 xgz、开窗口的去 homebot。

- 测试源码：`/Users/home/cc-ui-lab/cc-motion-drag-20261030/project`。起点为 `a4b8b254` 的单提交浅克隆，没有原仓库历史、忽略文件或账号目录。
- 工具：Bun 1.3.13、Node 26.0.0、Xcode 27.1；专用 Appium 3.9.0 与 Mac2 4.5.1 安装于 `/Users/home/cc-ui-lab/runtime-20261030`。编译器、Cargo registry 和 Chromium 1228 都是公开工具缓存，没有复制签名私钥或 Cargo 凭据。
- Appium 由 mini 自己的 `com.tendhearth.cc-ui-lab.appium` LaunchAgent 启动，只监听 `127.0.0.1:4723`。XCTest 端口同样指定为 `127.0.0.1:10100`。禁用 Mac2 AppleScript 扩展，不使用 relaxed security 或公开监听。
- 原生候选包使用 `com.tendhearth.cc-motion-qa-20261029`，输入对照包使用 `com.tendhearth.cc-native-control-20261030`。执行器拒绝生产 CC、Finder 和 lab 外的应用路径。
- 测试子进程只继承基本系统环境，daemon/workbench 状态使用 lab 内独立目录；不启动真实 CC daemon，不调用模型或微信，不读取日常插件或私人数据库。

从主机运行下面的入口只发送 SSH 请求。身份、回环端点和允许命令在两端检查；没有本机桌面回退，也不转发 SSH agent 或 X11：

```sh
node apps/desktop/scripts/macmini-ui.mjs status
node apps/desktop/scripts/macmini-ui.mjs doctor
node apps/desktop/scripts/macmini-ui.mjs unit
node apps/desktop/scripts/macmini-ui.mjs browser
node apps/desktop/scripts/macmini-ui.mjs embedded-build
node apps/desktop/scripts/macmini-ui.mjs embedded
node apps/desktop/scripts/macmini-ui.mjs production-build
```

`unit` 检查远端执行边界、拖动控制器与真实页面接线、QA 边界、状态目录/桌面模拟接口的测试环境，以及 Rust 原生单测；`browser` 运行陪伴控制、此刻、状态和动作实验室的 26 条无界面浏览器用例。`affected`、`full`、`full-platform` 已停用，远端直接拒绝；verify 请在主 Mac 运行。入口在 mini 的 `labHome/macmini-lab-bootstrap.mjs`，数据配置在同目录 `active.json`。更换测试快照时由整合者使用对应接收入口。

**`unit` 跑的是 lab 里的底座源码，不是你当前的提交**（2026-12-13 核对：两台上的底座都是 2026-11-06 的 `486f654`）。它和 `browser`、`embedded*`、App 那几条道不一样，不走快照。所以它通过只说明测试机这套环境还能用，不能当成对当前改动的验收：当前提交的 JS 单测看 CI 的 `build`，桌面壳的 Rust 单测看 CI 的 `desktop · rust tests`（2026-12-13 起；在那之前这一百来条 Rust 单测没有任何地方在当前提交上跑）。

一次只允许一组测试。mini 的 `~/ci/lock/info` 记录所属进程；意外退出时按上述家族规则回收过期锁，不能抢占另一个执行者。每轮日志和结果位于 lab 下 `artifacts/<时间>-<命令>/`。

`production-build` 仅在 mini 编译完整应用，不启动生产身份的程序。它关闭发布更新包与签名，只使用公开依赖和指定的公开 `sd-cli` 工具；不需要模型权重、私人插件或签名私钥。完整包回到主机后由整合者签名并核对身份，再走部署保护。

从已推送的候选构建时，先用 `macmini-browser-snapshot.mjs after` 送入源码，再运行 `CC_UI_EXPECTED_SOURCE="$(git rev-parse HEAD)" node apps/desktop/scripts/macmini-ui.mjs production-build`。该命令核对源码提交、Cargo 锁和生成的路由表，检查生产包的版本、标识以及主程序和随包二进制的架构。产物目录中的 `production-package.json` 记录提交、文件摘要和待签名的 ZIP。未提供提交号的旧命令继续使用 lab 原有源码目录。

## 离线边界

`embedded-build`、`embedded`、无界面浏览器、Rust 通过 mini 的 `offline-tests.sb` 运行，允许回环请求并拒绝外连。实际探针确认 `127.0.0.1` 可用，向保留的外部地址建立连接被系统以 EPERM 拒绝。依赖安装阶段只下载公开开发工具，测试阶段 Cargo 使用 `--offline --locked`。

原生 QA 页面使用现有的合成 API/受限 IPC 包装与独立空状态目录；Appium 不是 CC daemon，不需要模型账号。上述进程网络限制的实测范围是无界面测试子进程，不能据此宣称 Appium 冷启动的任意 GUI 程序都处于同一个网络限制中。原生入口只允许两个已知 QA 包。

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

`embedded-desk` 的最后一段验屏幕顶上的小岛（`macmini-embedded-island.mjs`，2026-12-14 在 homebot 上跑通）。它用主窗口那个开关背后的同一条命令 `island_set_enabled` 打开小岛；小岛页面的数据来自合成 IPC 里两条假的后台路由（`GET /v1/subscribe/terminal` 回两条写死的会话，其中一条在等；`POST /v1/cli/focus` 只记下被问了什么）。原生事实经 `qa_webdriver_native` 读 AppKit（只读）：类链里有 `CCIslandPanel` 和 `NSPanel`、样式带「不激活」、不能成为键盘窗口和主窗口、层级高于主菜单、显示着、无边框且底色全透明、贴着屏幕顶边居中、大小等于页面要的大小；展开和点一行收起以后再各读一遍。然后关掉（窗口没了、app 里没有多出来的窗口、主窗口还能开关设置），再打开并带着它退出（QA 包里一条只认固定口令的事件，走的是菜单「退出」那条路），看退出码是 0、系统没有给 QA 包写崩溃报告。回执在 `embedded-report.json` 的 `island` 一段，失败时还带 QA 包输出里和小岛有关的行。

这一段同样不发系统级输入：展开是往页面发一条宿主 → 页面的 `island://pointer` 事件，点一行是 `HTMLElement.click()`。所以系统的鼠标跟踪、「真点一下不激活 app」、刘海屏、切桌面空间和多块屏都没验到，回执的 `notExercised` 逐条列着。锁屏时 app 不在最前面、没有键盘窗口，「键盘窗口没变」验到的是开之前、开之后都没有。QA 包的小岛开关记在它自己的数据目录里（`ui/island-v1.json`），每趟起包之前和收尾时都写回「关」。

## 外部桌面控制仍缺系统授权

2026-10-30：Appium 服务与 WDA 构建成功，但实际 XCTest 会话被 macOS 的 **Enable UI Automation** 系统身份确认阻止；系统同时报告 mini 的图形会话锁定。开机、SSH 在线、屏幕共享服务在线，都不能证明桌面已解锁或输入自动化已获准。主人目前不会远程桌面过去或手动确认，因此真实鼠标测试仍受阻。

`status` 仅读取状态，不创建 UI 会话。`native-smoke` 和 `capture` 在锁屏时退出 2，不发送输入，不切换到主机。桌面可用后，首次 XCTest 连接仍可能出现系统身份确认；不能用 SSH 代替，也不运行免认证自动化命令、不改 TCC、SIP 或系统开发者授权。

```sh
node apps/desktop/scripts/macmini-ui.mjs native-smoke
node apps/desktop/scripts/macmini-ui.mjs capture
```

授权可用后，`native-smoke` 先使用独立 AppKit 对照窗口，检查实际位移、尺寸与原生 down/dragged/up 事件；截图仅取所属 QA 窗口。它只证明输入对照，不证明 CC 已能拖动。它用于补充硬件输入覆盖。当前按主人指定的应用内测试路线，通过真实原生窗口的独立观察验收应用链路；不把模拟 DOM 事件写成硬件输入验收。

应用内拖动回归、独立评审通过后，整合者才合入 dev，在 mini 验证并构建，回到主机进行签名和受保护的整包部署。旧的完整签名 app 保留用于回滚；不在主机补做鼠标验收。

## 2026-10-30 的已取得证据

- QA 原生包完全离线构建成功，未启动真实后台。
- 无界面浏览器原有 26/26 通过；增加拖动回归后原生库单测 85/85、执行边界 8/8、拖动/页面接线/QA 边界 25/25 通过。
- 入口的环境回归 14/14 通过：临时状态属于每轮测试目录，CSP 仅给浏览器回归启用，不污染模拟接口的独立单测。
- 原生库最初 77/78：平台的特权 `ps` 在离线限制中无法启动。断言改用 `waitid(WNOWAIT)` 观察状态，保留“后台已回收子进程”的要求；新增用例区分运行、退出但未回收和已回收，未放宽网络限制。
- SSH `status` 实际返回 mini 的身份、Appium 3.9.0 ready 及桌面 locked；这不是原生交互成功的回执。

整仓 `verify --full` 已实际运行：类型检查、依赖检查和真实形状沙盒 12/12 通过；Bun 8 条、Node 7 条失败，其中状态目录/CSP 的两处入口设置已修复并通过上述 14 条定向复验，其余涉及 `process-tree-freeze.test.ts`、`live-window.test.ts`、`claude-workbench-process.test.ts`、工作台 `service/scripts.test.ts` 的真实系统进程查询。最小对照确认，连仅有 `allow default` 的 Seatbelt profile 也会禁止启动平台特权 `ps`；不是网络拒绝规则导致。没有为这些用例修改生产进程管理、跳过断言或移除离线限制。该严格限制下的全量结果仍记录为失败，不生成全绿凭证。标准仓库回归另设 `full-platform`，不改这些断言、不跳过用例，也不放宽任何 UI 测试的断网限制；其结果单独记录。另检查未遗留这些失败用例的孤儿、停止或僵尸进程，无需清理。

后续结果必须带实际命令、提交与日志；不要把原生包能构建、浏览器拖动样式变化或 IPC 返回成功写成原生拖动通过。

## App / Maestro lane

App 与桌面共用 mini 身份校验、BatchMode SSH、两端命令白名单、执行锁和每轮日志；没有主工作 Mac 回退。App 源码独立登记在 `active.json.appRoot`，不覆盖桌面的 `root`。快照只能来自**已经推到 GitHub 的提交**（在某个 `origin/*` 分支上，`git branch -r --contains` 查得到）；分支名只许字母、数字和 `._/-`。原来这里是一份手写的分支名单，每次验收都要临时往里加名字（2026-11-27 改掉）；名单代表的意思是「只送别人看得到的代码」，现在直接查这一条。仅传 Git archive 或校验过的增量，不复制 node_modules、忽略文件、账号或原生签名材料。

App 的新客户端与快照发送器共用启动器，并与桌面共享 `active.json` 和家族锁。旧版 `app-run.mjs`、`app-snapshot.mjs` 与 `app-executor/` 在过渡期按原路径保留。

```sh
# 在主机调用；只传源码，接收器在 mini 持锁创建新目录并原子更新 appRoot。
node apps/desktop/scripts/macmini-app-snapshot.mjs app-maestro-build3
# 也可选择 origin/dev；不写机器名去 xgz，可选第三参数 homebot，绝不自动切换。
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

`app-maestro [flow|all] [xgz|homebot]` 只接受协议中登记的流程名称，不接受文件路径、选项或任意命令。`all` 枚举快照中所有顶层 YAML，遇到未登记流程拒绝运行；子流程不单独作为套件。每条流程独立保存结果，全套中某条失败不吞掉其余结果。退出非零时看 `app-results.json` 与每步日志；构建失败时流程尚未执行，不能记成断言失败。

首次准备由整合者在测试机的 lab 内下载公开工具（xgz 那台 2026-12-12 装的版本和校验值见上面「xgz-mini 的环境」）：`app-tools/maestro/bin/maestro`、`app-tools/java/Contents/Home`（Java 21 runtime）及 `app-tools/gems/bin/pod`（需要时将 Ruby 与 libyaml 同样装在 app-tools 内）。不要运行会修改全局 shell 配置的安装器，不用 sudo。`app-status` 只读，不启动模拟器。工具、Expo/Bun 和 Pods 的公开依赖下载是准备阶段；先用 `app-prepare` 在 App 快照中安装锁定的 JS 依赖并缓存 CocoaPods 所需公开资源，prebuild 与 Pods 均在此显式准备阶段完成（Hermes 的 podspec 即便已有缓存也会查询远端元数据）。准备回执记录快照与 Podfile.lock 摘要；之后 `app-build` 的 Release 构建与 Maestro 子进程沿用拒绝外连、允许回环的 `offline-tests.sb`。缺缓存时明确失败，不在测试命令中隐式联网。

构建使用模拟器 SDK、仅模拟器 ad-hoc 签名、Release 内嵌 JS，带 `TENDHEARTH_UITESTS=1` 的模拟器验收标记以支持开发深链，不运行真机脚本或真实配对；不需要 Metro、Apple 账号、设备注册或生产凭据。`app-build` 写与快照对应的构建回执；更换快照必须重新构建。模拟器 device set 与 App 的 HOME 均位于 `appRoot` 下，只选择命名为 `CC UI Lab App` 的自有设备；不选择或清空已有个人模拟器。Maestro 的 PATH 中放置 lab 内 `xcrun` 包装器，所有 `simctl` 子命令显式添加同一个 `--set`；只改 HOME 无法改变 CoreSimulator 默认设备集。Xcode 27 的 xcodebuild 目的地枚举不包含自定义设备集，因此 lane 解压 Maestro 官方 JAR 中的模拟器 runner，通过同一 `simctl --set` 安装与启动，再用 Maestro 自带的 `USE_XCODE_TEST_RUNNER=1` 连接该 runner。Maestro 2.12 每条流程先选择空闲端口；执行器读取该轮 debug 日志中与自有 UDID 对应的端口，再以 `SIMCTL_CHILD_PORT` 启动 runner。HTTP 只监听回环；不能预先启动固定 22087 的 runner，否则 CLI 会选择另一端口。这只接管 runner 生命周期，不修改系统授权。每轮显式安装该快照生成的包，指定 UDID 运行 Maestro，并在结束后关闭自有设备。

运行 `computers-*` 流程前，在 lab 的 `active.json` 显式设置 `"appAccountEnabled": true`，再运行 `app-prepare` 和 `app-build`。验收构建资格本身只开放测试账号源及夹具。

与桌面一样，Seatbelt 的证据范围是所启动的构建/驱动子进程；CoreSimulator 系统服务派生的 App 不因驱动在沙盒中就自动获得相同网络限制。只运行无配对演示流程，不能把它当作真实推送、真实中继或模型验收。mini 锁屏或 XCTest 首次系统授权可能阻塞；由主人在 mini 正常解锁/确认，不改 TCC、不绕过身份验证。

Expo SDK 57 的 JSI 依赖在编译时嵌套调用 SwiftPM；macOS 不允许在外层 Seatbelt 中再次套沙盒。`app-prepare` 会先解析其本地 Package.swift、缓存清单元数据，并仅修改已知依赖脚本的 `env -i` 环境转发：固定 PATH、TMPDIR 与 CFFIXED_USER_HOME 到 lab，并显式设置两阶段共用的 `packageCachePath`。脚本其它内容和 SwiftPM 沙盒/插件校验选项不变，未知脚本形状直接拒绝；准备回执包含修改后的脚本摘要。正式编译仍受原有外层断网规则限制，缓存失效时失败并要求重新准备。

### 2026-11-05 App lane 实测边界

已在 Home’s mini 装好 lab 内 Maestro 2.12.1、Java runtime 21.0.13、Ruby 3.3.6 / libyaml 0.2.5 与 CocoaPods 1.16.2。PR #857 的 `d9458ef3` 快照已通过公开依赖准备，协议/回执/拒绝边界测试 25/25 通过。

严格离线编译已通过 ExpoModulesJSI 阶段，但主包在 ExpoUI 的 Swift 宏处失败：`SwiftUIMacros.StateMacro` 找不到实现，`swift-plugin-server` 返回 malformed response。日志在该快照 `artifacts/2026-11-06T01-43-09.281Z-app-build/1-app-build.log`。尚未做解除沙盒的对照，不能仅凭此错误确定根因；没有为此关闭宏沙盒或放开外连。

`terminal-sessions`、`push-open`、`cc-acts` 均实际经 `app-maestro` 入口调用，因没有成功构建回执而返回 **APP_BLOCKED / 退出码 2**，尚未执行 UI 断言，也未启动模拟器。自有设备保持 Shutdown。**App 原生验收尚未通过**；需要先解决该构建错误，再由整合者重新运行这三条及所需全套，不能把命令入口或纯测试通过当成 Maestro 通过。

### 同日续跑：沙盒对照与三条流程

整合者批准一次无外层 Seatbelt 的控制构建；相同 d9458ef3 快照、相同环境与共享锁下 **BUILD SUCCEEDED**，ExpoUI 宏通过。日志为 `artifacts/2026-11-06T01-53-13.542Z-app-build/1-app-build.log`。仅有的 `/Applications/Xcode-27.1.app` 实际内容是 Xcode **27.2 / 27B52**（Info.plist 与 xcodebuild 一致），开发目录与编译器路径一致；没有全局切换 Xcode。

宏错误确认为外层沙盒引起，但只增加 exec/read/temp/IPC 权限不能修复：现有 profile 已经 `allow default`，仅限制网络。最小内层 sandbox-exec 在该离线 profile 中退出 71；显式增加 process-exec、file-read*、ipc*、mach* 仍然 sandbox_apply EPERM。证据在控制目录的 `sandbox-diagnostics.json`。没有放开外网，也没有关闭内层宏沙盒。随后正式离线 `app-build` 在 `2026-11-06T01-54-45.072Z-app-build` 通过，但使用控制构建的缓存，**不证明干净宏编译已修复**。

Maestro 首轮因固定 runner 22087 与 CLI 随机端口不一致而失败；修复后 mini 执行器测试 26/26，新增端口测试在旧实现红、修复后绿（控制目录 `runner-unit-red.log` / `runner-unit-green.log`）。三条独立流程通过，回执均在上述 appRoot 的 artifacts 下：

| 流程 | 结果 | 目录 |
| --- | --- | --- |
| terminal-sessions | PASS | `2026-11-06T01-58-29.829Z-app-maestro` |
| cc-acts | PASS | `2026-11-06T02-03-03.512Z-app-maestro` |
| push-open | PASS | `2026-11-06T02-04-46.127Z-app-maestro` |

push-open 首轮在 `2026-11-06T02-00-27.575Z-app-maestro` 失败：已回此刻，但保留离开前的滚动位置，等待组标题在屏幕外。流程在连续通知返回的两处先向上滚动到同一标题，再执行原有断言；没有删断言或改 App。快照 YAML 保留 d9458ef3 自有的额外通知用例，仅加入这两个滚动步骤。二进制仍是原快照的 Release 内嵌 JS 包。每轮有 app-results.json、逐步日志、层级与截图，并关闭自有设备。

`app-maestro all` 已执行全部 16 条：首轮 **14 PASS / 2 FAIL**，回执 `2026-11-06T02-07-56.684Z-app-maestro/app-results.json`。continue-session 的旧流程漏点补充回执页的「查看进展」；worktree 的旧流程未考虑 fork 自动打开调整页。仅补上操作步骤、保留原断言后，两条定向复验均 **PASS**：`2026-11-06T02-28-57.623Z-app-maestro`（continue-session）与 `2026-11-06T02-30-50.961Z-app-maestro`（worktree）。因此 16 条流程各自均有通过回执，但不把首次 all 的失败回执改写为全绿；未再次跑完整 all。没有 App 源码变更。

本分支源码另以 Git archive 放入 mini 独立验证目录，空 HOME、共享锁、外层离线 profile 下 `bun run verify --base HEAD` 通过：根与 App typecheck、depcheck、受影响测试 13/13、守卫 646 通过（17 条既有跳过）、真实形状沙盒 18/18。日志 `/Users/home/cc-ui-lab/app-executor/verification/artifacts/2026-11-06T02-35-07.001Z-affected/1-verify-affected.log`。首次验证误用指向 App 快照的 node_modules 链接，导致 workspace 路径/缺模块失败；改为从公开缓存离线安装锁定依赖后通过，没有改产品或断言。

### Lab 专用宏插件沙盒例外（整合者批准）

`app-build` 仅在 lab 的 xcodebuild 命令行传入 `OTHER_SWIFT_FLAGS=$(inherited) -disable-sandbox`，关闭 Swift 宏插件的内层沙盒。原因是现有外层 Seatbelt 中再次调用 `sandbox_apply` 会返回 EPERM；允许 exec/read/temp/IPC 不能解决嵌套沙盒限制。外层 `offline-tests.sb` 及其网络拒绝保持原样，构建仍拒绝外连。此参数不写入 iOS 工程、EAS、Xcode 默认值或正式发布配置，也不应用于准备与 Maestro 通道。干净构建必须删除此前控制构建的 derived data 和成功回执后重跑，不能以缓存命中代替宏编译证据。

本次先在共享执行锁内删除 active appRoot 的 `build/` 与 `build-receipt.json`，清理记录为 `clean-receipt.json`。随后标准 `app-build` 在原外层 profile 中干净构建成功：`artifacts/2026-11-06T02-38-29.842Z-app-build/1-app-build.log`（BUILD SUCCEEDED），没有无沙盒控制构建。主包和 ExpoUI 的 Swift 编译重新执行，未沿用控制构建的 DerivedData。既有公开依赖、Pods 与准备阶段 SwiftPM 缓存保留。

同一新包的 `app-maestro all` 一次退出 0，**16 PASS / 0 FAIL**：`artifacts/2026-11-06T02-42-55.968Z-app-maestro/app-results.json`。本轮没有流程或 App 改动，也没有删减断言；仍使用上一轮已记录的三份 YAML 导航修正。以下所有结果属于这一轮完整 all：

| 流程 | 结果 | 步骤日志 |
| --- | --- | --- |
| agent-avatars | PASS | `7-maestro-agent-avatars.log` |
| approve | PASS | `9-maestro-approve.log` |
| cc-acts | PASS | `11-maestro-cc-acts.log` |
| chat | PASS | `13-maestro-chat.log` |
| chat-extras | PASS | `15-maestro-chat-extras.log` |
| compose | PASS | `17-maestro-compose.log` |
| connections | PASS | `19-maestro-connections.log` |
| continue-session | PASS | `21-maestro-continue-session.log` |
| demo-walkthrough | PASS | `23-maestro-demo-walkthrough.log` |
| design-shots | PASS | `25-maestro-design-shots.log` |
| pair-invalid | PASS | `27-maestro-pair-invalid.log` |
| pair-link | PASS | `29-maestro-pair-link.log` |
| push-open | PASS | `31-maestro-push-open.log` |
| quota-handoff | PASS | `33-maestro-quota-handoff.log` |
| terminal-sessions | PASS | `35-maestro-terminal-sessions.log` |
| worktree | PASS | `37-maestro-worktree.log` |

执行结束关闭自有设备 `8963040A-943E-4A1B-9593-CF9B28B15F6E`，释放执行锁。构建和流程都只在 mini，未触碰主工作 Mac 的模拟器、浏览器、后台、状态或已安装 App。

本轮 mini 验证：`bun run verify --base HEAD` 退出 0（`app-executor/verification/macro-verify.log`）；执行器/协议 26/26 通过（`macro-green.log`）。新增 flag 断言在撤掉本次修复时失败（`macro-red.log`），恢复后全绿。外层 profile SHA256 仍为 `3a89b1451ca096f59b53abd7d5e0e8b6d9c183cd469af7d6cb882188c71bdcdc`。没有推送、发布或主机部署。

### 2026-11-08 桌面浏览器独立快照

`browser` 与其他通道共用启动器，使用独立的 `active.json.browserRoot`，保留原生桌面和 App 的快照选择。可在持锁维护时以 `browserRuntimeRoot` 固定已核验的公开浏览器及 profile 根，以 `browserSourceRoot` 固定下述 486f6547 源码缓存。两者的真实路径均须在 lab 内，接收器仍核验 commit 与 blob。旧版 browser 包装器与 `browser-executor/` 在过渡期按原路径保留。

本批 `macmini-browser-snapshot.mjs before|after` 仅在 `design-unify-b1` / `design-unify-b1-fixes` 工作区使用：before取HEAD与origin/dev共同基线，after取已验证提交HEAD；传Git archive差异包与完整目标tree清单。接收器拿家族锁后创建空的 `browser-<sha>-<time>/project`；本批仅复用active App快照486f6547中的公共tracked源码，逐文件核对Git blob哈希后复制普通文件，变化文件来自差异archive。完整清单重建的Git tree、commit对象、最终每个blob与可执行mode都必须匹配目标，缺失/不匹配即失败；拒绝路径逃逸、链接与额外archive路径。记录源码commit/tree、manifest、差异archive/lockfile/profile摘要。只读公共源码缓存不运行任何App通道，不复制node_modules、原生生成物、账号或其他忽略文件。之后离线安装该快照自己的依赖，核对workspace包仍解析到该快照；公开Bun/Chromium缓存可复用，不链接其他快照的node_modules。

before/after 覆盖请求包中同一份合成截图 harness。允许覆盖的测试文件由 `macmini-browser-snapshot.mjs` 登记，摘要单独记在 snapshot.json。before只产四页对照，不拿旧外观去跑新合同断言；after再跑T5、详情、工作台布局、行审阅及原陪伴浏览器回归。配置使用仓库的playwright.config.ts，经校验的Home缓存浏览器固定为原root下browser-1228，不下载/升级浏览器；每轮结果和 `design-shots/desktop-<page>-before|after.png` 在该快照artifacts下。主页行取当前唯一对话主页中的待决事项引用行。

2026-11-11：`phone-connect-relay` 也使用受控 browser 快照入口，browser 验证包含 `phone-connect.spec.ts`。

2026-11-17：`one-click-cli-setup` 允许使用受控 browser 快照入口；普通 after 验证包含 `cli-setup.spec.ts`，覆盖账号选项、安装 IPC/POST、自动检测、QA 拒绝与 390px 宽度。用例只使用假 daemon 路由与假原生桥接，不打开终端或执行安装。登记与用例存在不代表 mini 验收通过；实际运行由整合者经标准 browser 入口完成。

2026-11-09：主人指定的 `codex-hook-trust-ux`、`topics-waiting-honest` 也允许这两个源码入口。这两条分支的 App 快照通过固定 `--receive-verified` 入口复用上述差异 archive 与完整 Git manifest 校验，避免不稳定 SSH 中传输约 208 MiB 的完整 archive。App target 由接收入口固定传入，不能由 manifest 选择；仅接受 after，只更新 appRoot，不覆盖浏览器 harness。仍固定 486f… 公共源码缓存，核验 commit/tree、每个 blob/mode、差异包摘要、路径和容量边界，离线安装自己的 JS 依赖并核对 workspace 解析；不复制 node_modules、Pods、构建物、账号或凭据。这些模块随当前工作树的请求一起交付。其它既有 App 分支继续保留原完整 Git archive 入口。

入口拿锁后核对快照未在排队期间切换，预检4198空闲（占用即失败，不杀未知进程），测试HOME、TMP、daemon/workbench状态与输出均在本轮目录。用 `node apps/desktop/scripts/macmini-ui.mjs browser` 执行；全程headless与拒绝外连，不启动Xcode/模拟器或真实daemon。快照保留按「lab 放外置盘」一节的规则执行。


### 2026-11-13 统一界面验收

主人指定 `mini-ui-acceptance` 分支可使用 browser / verified App 快照入口。该分支的 browser `before` 固定取记录本 PR #915 的父提交（`9547a8c30^`），`after` 仍取已提交 HEAD；两端使用同一份 `task-detail-minimal.spec.ts` 测试夹具覆盖，摘要记录在 snapshot.json，产品源码仍按 Git manifest 核验。

设置 `CC_UI_BROWSER_SUITE=mini-ui-acceptance` 后，标准 `browser` 入口仅运行详情与体检两份用例；before 只运行普通单执行者详情对照。此开关只接受该固定值，不接受路径或自定义命令。App 的 `butler-checkup` 流程也已登记。Homebot 若缺少 `app-tools`，须记录标准入口的实际阻塞，不能借用个人工具、默认设备或主机补跑。

2026-11-17：主人指定的 `claude/butler-web` 已登记 browser 快照白名单。网页名单条 / 直通的宽窄屏用例在 `apps/mobile/playwright/conversation.e2e.test.ts`，旧结构回归同步更新 `minimal.e2e.test.ts`。本分支仅编写用例、未连接 mini 或运行浏览器；整合者须在 mini 的独立离线网页测试环境运行这两份用例，取得通过回执后再集成验收。白名单登记本身不表示网页用例已被标准 desktop browser suite 执行。
