# CI 与 flake

## 作业

`.github/workflows/ci.yml` 在 push 到 `master` / `dev`,以及所有 PR 上跑。自改流水线推 `self/<id>` 时开一个进 `dev` 的 PR,它「CI 绿才进 dev」的闸门架在那个 PR 的 CI 上(2026-10-23 起;以前是 `self/**` 的推送单跑,两处都列会让同一提交跑两遍)。

- **build · ${{ matrix.os }}** —— 合并门只有 `ubuntu-latest`,全量三平台(`fail-fast: false`,一条红不该让另外两条看不见)。每平台:`bun run typecheck` → `bun run depcheck` → 编译 `cli.ts` / `docs.ts` / `setup.ts` → 编译版 sidecar smoke → 单测(全量里再加真实形状沙盒;合并门里沙盒是单独的作业 **sandbox**,并行跑)。单测那一步,合并门跑 `bun run test:gate`(守卫 + 高风险,名单在 `scripts/gate-tests.ts`),全量跑 `bun run test`。
- **node · core suite** —— 只在全量里跑。`npm run test:node`,同一套源码在 node 下再跑一遍:`bun:sqlite` 的 URI 打开方式、`bun:test` 的 import,在 Mac 上看着好好的,换个运行时就炸。本地复现就是 `npm run test:node`。
- **ci · gate** —— 汇总:上面每个作业的结果不是 `success` 就得是 `skipped`,别的一律红(2026-12-14 起只认这两个词)。dev 的规则集只要求这一条(不直接要求 `build · <os>`:矩阵作业被跳过时只报一条名字没展开的检查,只改文档的 PR 会永远等着)。原来的写法是「有 `failure` 或 `cancelled` 就红」,2026-12-14 合并队列里 `build · macos-latest` 等了 15 分钟没有机器接单,矩阵报上来的结果是 `abandoned`(GitHub 文档里没有这个词),它不认识就放行了:#1223 进 `dev` 时队列里那条 macOS 构建其实没跑(之后 `dev` 推送那一轮补跑是绿的)。现在这种情形 gate 会红,PR 被队列踢出来,`ci land` 会查这一轮有没有作业没人接单。
- **changes · paths** —— 一个只算一件事的小作业(`dorny/paths-filter`):这一推里 `apps/desktop/**` 动没动过。
- **e2e**(vitest e2e 配置,起真 daemon)每一轮都跑。
- **desktop · core pages**(Playwright)合并门里的桌面网页测试,只有 `apps/desktop/package.json` 的 `test:e2e:core` 点名的几份:打开、导航、连手机、安全策略、和手机同一套的新画面。
- **desktop-e2e (n/8)**(Playwright)整套四百多条,只在全量里跑,分 8 份并行(单 worker 要 18 分钟)。CI 上偶发红会重试一次,报告里标 flaky。大改桌面想先看整套:`gh workflow run ci.yml --ref <分支>`。
- **desktop · rust tests**(2026-12-13 加)—— 桌面壳 `apps/desktop/src-tauri` 的 Rust 单测(`cargo test --locked --lib`,一百来条:导航守卫、整包迁移、daemon 模式、工作台代理的路由表),`macos-latest`。PR 和推送里只在壳的 Rust 源码或 `ci.yml` 动过时跑,全量每次都跑,合并队列里不跑(不等 macOS 机器;PR 那一轮不绿进不了队列,`app · native push vectors` 同理)。在这之前没有任何自动的地方跑它们:发版的 `desktop.yml` 只编不测,测试机的 `unit` 道跑的是 lab 里那份旧底座源码,不是当前提交。用生产配置,只用 `TAURI_CONFIG` 把 `externalBin` 清掉(sidecar 二进制这里没编);`cargo test` 是 dev 构建,不嵌前端资源。本地复现:`cd apps/desktop/src-tauri && TAURI_CONFIG='{"bundle":{"externalBin":[]}}' cargo test --locked --lib`(要编 Rust,按「测试放哪台机器」别在主 Mac 上跑,放测试机)。

## 两档:后台异步雷达和全量（2027-01-02 停用 `dev` 合并队列）

`dev` 的合并队列规则集已停用,日常改完直接 `git push origin dev`,CI 从「事前收费站」改为「后台异步雷达」;严门只守在**往 `homes-mac-mini` 主脑更新**（`self ship-to` 自动查后台 CI 已绿）和**进 `master` 发版 PR** 两个出口:

| | 什么时候 | 跑什么 |
|---|---|---|
| **后台雷达** | `dev` 推送、进 `dev` 的可选 PR | 只用 Linux（~3.5 分钟）:类型检查、守卫 + 高风险单测、沙盒、e2e、按路径挑桌面核心几页 / 账号 / 中继 / App;改了原生代码才跑 macOS 原生单测 |
| **全量** | 每晚一次(`nightly.yml`)、进 `master` 的发版 PR、`master` 推送、手动 `gh workflow run ci.yml --ref <分支> -f scope=full`(缺省) | 三平台全部单测、Node 那一遍、macOS 原生的、桌面 Playwright 整套(8 份并行),加上后台雷达的全部 |
| **手动单点** | `gh workflow run ci.yml --ref <分支> -f scope=desktop` 或 `-f scope=gate` | `desktop`:只跑 8 分片桌面 Playwright(约 3 分钟);`gate`:只跑 Linux 雷达(约 4 分钟,不占 macOS 机器)。标题带 `[desktop]` / `[gate]` 前缀,不会顶掉当晚全量 |

为什么:2026-12-14 ~ 24 队列跑了 75 轮,41 绿;24 轮红在 macOS 机器没人接单(#1268 为此排了 14 次、拖了 7 个半小时);剩下 10 轮是测试自己不稳,重排或只改测试就绿,**没有一轮红在产品问题上**。同一段时间 PR 上 8 次真问题,6 次是端到端抓的、1 次是守卫、1 次是 Rust 单测。普通单测的回归由 `bun run verify`(推送前必跑)按改动牵连挡在本机。

2026-12-26 又减了一次(主人说检查和测试太多,拖慢迭代):12-23 以来队列 40 轮红了 12 轮,最近几轮多半是一条桌面网页测试没点上,红一次就要整轮重来 ⇒ 桌面整套挪到每晚,合并门只留核心几页;读 PR 描述的那道检查删了。代价是旧桌面页面的小毛病最晚迟一天才知道;要紧的整条路由主线端到端看着。

代价:只在 Windows / macOS 上出现的问题最晚迟一天才知道(以前真有过:#1122、#1124),部署到主脑靠 `self ship` 的自检和回滚兜住。

**每晚那一轮**:`scripts/nightly-full.ts` 触发、等、重跑(没人接单最多 3 次,测试红 1 次),还红就开 issue「每晚全量 CI 红了」(已经开着就加评论),绿了自动关。那个 issue 开着时先修它再发版。定时任务只认 `master` 上的 `nightly.yml`,改了它要等发版才生效;`ci.yml` 和脚本用的是 `dev` 上的。

**往合并门里加单测之前先想**:它坏了端到端看不看得出来?看得出来就别加,留给每晚。

进 `dev` 的 PR 不要求先跟 dev 同步;`ci land` 把它排进 GitHub 合并队列,队列把「dev + 排在前面的 + 这一个」拼成一个提交跑合并门,绿了才快进进 `dev`,红了踢出来。唯一的必过检查是汇总作业 `ci · gate`。`dev` 推送先比对 `git rev-parse HEAD^{tree}` 与已成功的队列 CI 的 tree 回执,完全相同才复用;回执缺失 / 过期、API 不可用、tree 不同都重跑合并门。只改 Markdown 的跳过。

部署前不再本机 `verify --full`,除非部署的 tree 没被 CI 跑过;这时先补验证,重型测试放专用 Mac mini。部署后主动跑 `selftest phone`、`selftest chat`、`selftest workbench` 和本次新增路由的闭环。4h soak 后台跑,只有改开机/关机/重启顺序才等待它,并用 `--min-restarts 1`。

`changes` 在 PR checkout 的 merge-ref 上、以及合并队列那一轮的队列提交上上传 `ci-tree-<tree>` artifact,内容包含 tree、merge SHA、repository、run ID、attempt。dev push 按完整 tree SHA 查询回执,核对来源 workflow 是 `.github/workflows/ci.yml`、event 为 PR 或 merge_group、run ID 一致、回执 attempt 不晚于当前 attempt(只 rerun failed 时保留旧回执,同 run 的 GITHUB_SHA 不变)、整轮 completed/success,且队列那一轮的 `build · ubuntu-latest` 和 `e2e` 都成功(PR 的回执要三条 build 全成功,只有队列关掉时才有)。只查最近 100 份同名回执;超出范围保守全跑。复用后路径过滤器不执行,其余作业由空输出跳过,只留下 `changes` 和 `ci · gate` 快速报绿。进 dev 的 PR 只有 Linux 一条 build,它那一轮不算覆盖;dev 推送靠的是队列那一轮。已知弱点(这次之前就有):三平台 PR 回执只证明 tree 一样、三条 build 绿,按路径跳过的作业(比如 relay)不在里面。`ci triage --sha` 返回 0,打印对应 PR run。

同 PR 的新运行仍取消旧运行;`ci land` 按 workflow/作业名和运行时间或 run ID 取最新检查,无 startedAt 的 cancelled 也可用 run ID 比较。`ci triage` 取同 SHA 最新运行,同一轮里有更新成功同名 job 才忽略旧 cancelled;新失败不能被旧成功掩盖。

`wechat-cc ci land <最上层 PR>` 单独一个 PR 一上来就用 `gh pr merge --auto` 交给 GitHub,检查过了它自己排进合并队列,跑命令的电脑睡了也照样合(2026-12-28:#1318 因为合上电脑白等 55 分钟);红了或 head 变了就收回。叠起来的一串先等最上层的 CI 绿。然后等到合进去;离开队列又没合 ⇒ 查队列那一轮,除了下面说的「没人接单」都停下来(退出码 1)。不要求 PR 先跟 dev 同步,等待期间 dev 被合了别的也不停 —— 组合起来对不对,队列那一轮会测。叠加分支照旧支持:下层合进去以后上层 rebase 到 dev、推上去,再用新 head 排进队列(`--auto` 会等它的新 CI)。`--direct` 不走队列:要求跟 dev 同步,等待期间 dev 变了就停 —— 队列关掉时(现在)用。看哪几条按目标分:进 `dev` 要 `build · ubuntu-latest` 和 `ci · gate` 都绿(只改文档时构建整条跳过,`ci · gate` 绿就够);别的目标照旧要三平台 build 全绿(`platformsProven`,2027-01-02)。空 rollup 不算绿,默认至少 2 条非 skipped 检查;别用 `--min-checks 1`,它会连构建那道核对一起跳过。串内下层 squash 后上层仍按旧 head rebase,最终是否复用由 tree 回执决定,不同就完整跑。合并仍带 `--match-head-commit`,由指定整合者在自己的 detached worktree 串行执行。

bun 版本在 workflow 里**钉死**(`bun-version: 1.3.14`),不用 `latest` —— 上游发新版能让 CI 在没有任何提交的情况下自己变红。升 bun 该是一件有人盯着的事。

## 作业没人接单

GitHub 的机器不够时,作业排了约 15 分钟还没人接单就会被取消。看 `gh run view <id> --json jobs`,这条作业的 `conclusion` 是 `cancelled`,`steps` 是空数组。等整轮结束,除去汇总的 `ci · gate`,至少有一条这样的作业,其余全是 `success` 或 `skipped`,`ci land` 才会重试。跑过一步才取消、混着失败或超时、拿不到作业,都照真红处理。

PR 自己那一轮只重跑失败作业(`gh run rerun <id> --failed`),合并队列那一轮就把这一层重新排队。一次 `ci land` 缺省总共最多重试 3 次,叠起来的各层也共用这 3 次。`--requeue-unclaimed N` 改上限,给 0 关闭。用完还没人接单会说清楚次数,退出码 1。

## `dev` 的保护规则(2027-01-02)

规则集 `dev: no force-push, no delete`(仓库 Settings › Rules):只禁强推和删除 `dev`,不拦正常的快进直推。**没有任何人能绕过,管理员也不行** —— 各个 agent 推送用的都是管理员的凭据,留了豁免等于没拦。真要回退历史:优先 `git revert`;非改历史不可,由主人在网页上临时停用,改完马上开回来。

## 合并队列的开关(2026-11-27,2027-01-02 起停用)

下面是队列开着时的样子,留着给以后要重开的人看。`ci.yml` 已经不认 `MERGE_QUEUE` 了:进 dev 的 PR 一律只跑 Linux。

两样东西一起开、一起关:

- **规则集** `dev: merge queue + ci · gate`(仓库 Settings › Rules):合并队列(squash、ALLGREEN、一组最多 5 个、等 1 分钟凑组、检查最多等 90 分钟)+ 必过检查只有 `ci · gate`(来源 GitHub Actions)。仓库管理员可以绕过,发版的簿记合并要直推 dev。
- **仓库变量** `MERGE_QUEUE=on`(Settings › Variables):有它,进 dev 的 PR 才只跑几条轻的;没有它,PR 跑全量。

队列关掉以后用 `ci land --direct`。自改不用改:它合之前查 base 的有效规则,有队列走队列,没有就走老办法。`ci land`(队列模式)开始前会查 dev 的有效规则里有没有合并队列,没有就停下来让你用 `--direct`,不会走成普通的自动合并。

管理员直推 dev(簿记合并)绕过了队列:簿记合并的树和上一个 dev 一样,所以 dev 推送照样能用上一轮的 tree 回执;树不一样的直推就是一轮完整 CI,部署前照样要看它绿。

## Windows 排除清单的规矩

`vitest.config.ts` 里有一段 `process.platform === 'win32' ? [...] : []` 的排除列表。规矩只有一条:

> **任何一个套件,只要它依赖的 provider / 运行时在第一行就拒绝 win32,就必须加进那张清单。**

不加的后果不是「红一条」,而是这套件在 Windows 上一路等 spawn 超时,把整个作业拖到超时才死,报错还看不出原因。清单里现在有 codex app-server、两个 ACP 执行者套件、Claude 保留会话、mkfifo 夹具、git-review、几个 POSIX 路径的原生历史读取器。加的时候在旁边写清楚**为什么**这套件在 Windows 上测的只是「平台不支持」这个事实。

## 已知 flake 类别(不是你的锅)

**唯一事实源是 [`src/cli/ci-flakes.json`](../../src/cli/ci-flakes.json)**,`wechat-cc ci triage` 直接读它。下面这张表只是给人看的摘要,跟 JSON 对不上时**以 JSON 为准**。

| id | 症状 | 说明 |
| --- | --- | --- |
| `win-hook-timeout` | `Hook timed out in <N>ms`(限 `build · windows-latest`) | windows runner 磁盘 I/O 慢,没动过的工作台服务测试 `beforeEach` 超时 |
| `win-test-timeout` | `Test timed out in <N>ms`(限 `build · windows-latest`) | 同上,单条测试超时 |
| `probe-binary-version` | `probeBinaryVersion` | 探测外部 CLI 版本有 3s 上限,runner 负载高时探不完 |
| `econnreset-chunked` | `ECONNRESET`(限 `src/features/workbench/routes*.test.ts`) | 分块上传那条 socket 测试偶发 |
| `node-no-summary` | 作业红了但日志里既没有 FAIL 块也没有 `Test Files` 汇总行(限 `node · core suite`) | 进程收尾丢了汇总 |

**查到原因、修掉以后就从表里摘掉**,不留着当免责。摘掉的:

- `win-fetch-stage-left`(2026-11-20 登记,12-13 摘掉):Windows 上超大 fetch 被丢弃后隔离目录 `cc-fetch-*` 还留在 `.git/objects`,红过四次。原因是两层叠在一起:被中止的 fetch 只杀进程树、不等它死,没死透的 `index-pack`(多半卡在给 pack 落盘的 fsync 里)开着的临时文件在 Windows 上删不掉;而 11-30(#1171)加的 `fs.rm` `maxRetries` 在 Bun 上不起作用(1.3.14 解析了这个选项却从不使用,只删一次)。现在重试写在产品里(`removeFetchStage`,最多等 5 秒)。**这条用例再红就是真的**:报错里带「现场」(残留目录的内容、当场能不能删、活着的 git 进程、每一次删除的结果),怎么读写在用例旁边的注释里。教训:运行时的选项先实测再依赖 —— 同一行代码在 Node 上会重试 6 秒,在 Bun 上 1 毫秒就抛。

没登记过、第一次红就查到原因的,也记在这里:

- **沙盒「开机只把先前开着的会话放进显式列表」**(2026-12-13 合并队列的 Windows 轮红了一次,`expected undefined to match object`):启动扫描的 750ms 预算原来从发起那一刻按墙上时间算。扫描一发起,排在后面的模块还在同步地启动,事件循环被占住;等循环空出来,到点的定时器先于「文件读完了」被处理,扫描在一个文件都没读到的时候被判超时,那个会话就认不出来,之后也不会再扫。不只是测试:主脑 12-09 的日志里有一行 `[CLI_PRESESSION] scan incomplete: timeout=true`,那台只有两百来个记录文件。现在预算只扣事件循环轮得到扫描的时间(`presession.ts`)。本机复现:扫描发起后同步占住 900ms,修之前红成同一个样子,修之后绿。Windows 那一轮当时的 daemon 日志没有留下,所以「那次就是这个原因」是按症状和复现对上的,没有当场的日志作证。**这条再红就是真的**:失败输出里现在带 daemon 自己的 `CLI_PRESESSION` 日志,先看它说的是超时、读不出来,还是一行都没有。

- **手机网页「device exposes the approved permission and question responses」**(2026-12-15 一个 PR 的 `e2e` 红了一次,`expected false to be true`,那个 PR 没碰手机网页):用例的 `open(true)` 只等对话那条请求(`#chat-messages` 里出现回复),而批准/拒绝按钮要等事项详情(`/v1/matter`)那条请求回来才画;用例紧接着不等就看按钮在不在,详情晚到一步就红。同文件别的用例都是先轮询等到详情里的东西再逐项看,只有这条漏了。现在它先等回应区画出来。这是用例的毛病,产品没改。本机不跑浏览器测试,所以没有在本机造出同样的红;依据是用例和页面代码的写法,以及改完后 CI 的结果。

- **`cc-asset-kit` 在 macOS 上超时**(2026-12-15)。#1235 只改了版本号和发版说明。第一轮合并队列的 `build · macos-latest` 上,`apps/desktop/src/pet/assets/cc-asset-kit.test.ts` 里「ships every required state/view/frame with verified paths, bytes and shared vector geometry」这条用例跑到 30 秒超时。那轮整个文件跑了 92 秒,其他轮次是 32–48 秒。这条用例用纯 JS 解码约 50 张 512×512 的 PNG。旁边的注释记着,10-21 已经因为同样的原因把时限从 20 秒放到 30 秒。重新排队后绿了。**没改用例,也没登记成 flake**(`win-test-timeout` 只管 Windows)。在 macOS 上再红一次就该处理,可以缓存解码结果,或者登记。

## 处置

```bash
wechat-cc ci triage --wait --rerun          # 缺省看 HEAD
wechat-cc ci triage --sha <sha> --json      # 给机器看的一份
```

它替你做完了「拉日志 → 去 ANSI → 按文件分桶 → 对照登记表」这套:

- **失败测试的文件本轮动过**(`x.test.ts` 动了、或它对应的 `x.ts` 动了)⇒ 一律 `real`,**不重跑**。「本轮」= 从这条分支上一次绿的 commit 到这个 SHA(找不到上一次绿就退化成 `<sha>~1`)。
- 没动过、且症状对上登记表 ⇒ `flake`。给了 `--rerun` 就 `gh run rerun <id> --failed`,`--wait` 时等它跑完再判一次。
- **第二次仍红一律改判 `real`** —— 哪怕症状还对得上。连着两次红的 flake 就当真的看。
- **唯一的例外:Windows runner 卡死(`runner-stall`,2026-09-29 起)。** 三条同时成立才算:作业是 `build · windows-latest`;同一次运行里别的 `build · *` 都绿;至少三条 `Hook timed out` 挤在两秒之内。这时整条作业判一个 flake,**先于**「动过相关文件 / 重跑后仍红 ⇒ real」,并且多给一次重跑(`--max-reruns` + 1);还卡就报 flake(退出 3),不冒充 real 也不冒充 green。来历:09-28 #142、#145 两次 —— 后者是纯文档 PR,Windows 两连红,日志里同一秒六条 `Hook timed out in 40000ms`,第三跑绿。只看「同一秒批量超时」不够:一个改动让公共 setup 卡住,几个并行文件也会同一刻超时 —— 但那样 Linux / macOS 也会红,所以才要求兄弟构建都绿。
- 判不出来的是 `unknown`:打印证据片段,**不会自动重跑**。要么是新 bug,要么该往登记表里加一条(人/LLM 开 PR 的事,triage 自己不写)。
- **日志取不回来**(gh 抖一下、超时)也一律记 `unknown`,不会当成「作业红了但没有汇总行」那条 flake。空日志跟 `__NO_SUMMARY__` 长得一模一样,认错了就会把一条真红自动重跑掉。

退出码:

| 码 | 含义 |
| --- | --- |
| 0 | 绿 |
| 1 | 真红(`unknown` 也算 —— 没判明白就别放行) |
| 2 | 这个 SHA 上没有运行 / 还没跑完又没给 `--wait` / `gh` 出错(没登录、网络断)/ 开关写错了(没能去判,不是判出来真红) |
| 3 | 是已知 flake(可重跑但没重跑,或没给 `--rerun`) |

开关:`--sha`(缺省 HEAD)`--branch`(找「上一次绿」的分支,缺省当前分支)`--wait`(等运行出现,最多 2 分钟;再等它跑完,上限 `--timeout-min`,缺省 30)`--rerun` `--max-reruns N`(缺省 1;设 >1 只对 `__NO_SUMMARY__` 那类作业级 flake 有意义 —— 具体测试的失败第二轮一律判真红,再重跑也翻不过来)`--timeout-min N` `--json`。进度和诊断走 stderr,`--json` 的 stdout 是干净的一份 `TriageReport`。

要自己动手时,记住:`gh run list --commit <sha>` **要全 40 位 SHA**,短 sha 查不到任何东西 —— 而且是**安静地**返回空数组,看上去和「这次推送没有 CI」一模一样。(`ci triage` 自己先 `git rev-parse` 过,所以 `--sha 25113589` 是可以的。)

## 本地满载下反复红的那一批(2026-10-21 收口)

两路并行开发时本机负载常年 20–40,下面这些单跑全过、整套跑反复红(四轮里 1–8 次)。逐条摸过原因后按性质处理,**没有一律放宽超时**:

| 文件 | 卡在哪 | 处理 |
| --- | --- | --- |
| `settings-panel-workbench`(两条大文件)、`apps/mobile/continuation-materials`、`apps/mobile/attachments` | `toEqual` 比几百 KB 的 Buffer —— vitest 逐字节递归,700KB 空闲就 5.6s | 改 `Buffer#equals`(sha256 那条照留) |
| `lib/migration-order` | 每个锁定版本都从零重建库:O(n²) 次迁移 | 一个库按序迁移、每步取一次 schema(6.5s → 2.3s,锁定指纹全对) |
| `apps/desktop/.../cc-asset-kit` | 纯 JS 解约 50 张 512² PNG;一条测试校验三遍;另一条拿 `toEqual` 比 512² 的 alpha | 校验一遍;四份改过的整套那条给 60s;alpha 改 `Buffer.compare` |
| `lib/timeout-fetch`(流一直在动就不掐) | 真时钟:每 10ms 一块对 idle 30ms,满载下一个 10ms 定时器迟到就被掐 | 假时钟推进(仍是 60ms > 30ms,证明每块都重置;把 idle 调到 5ms 它就红) |
| `guard/owner-table` | 墙钟断言「国内调用 < 60ms」 | 改成跟 0ms 定时器赛跑(首次探测等 10 分钟的运行时里,不等探测的路径永远先出来) |
| `core/acp/rpc` | harness 给每条都设 50ms 的 RPC 期限 | 缺省 10s,只有测超时那条传 50ms |
| `reminders/reminders.e2e` | `waitForReplyTo` 缺省 5s 要盖一次真 daemon 启动 | 30s |
| `bootstrap/openai-plugin-stall` | 3s 启动预算同时管卡住的插件和必需的 wechat MCP | 10s(生产是 20s) |
| `workbench/wechat-create`、`workbench/service-entry` | `settle` 用缺省 10s poll 等真 git 整轮 | 同 `service-one-session`:testTimeout 60s、settle 30s、until 45s |
| e2e(`__e2e__/*`,每个文件第一条) | 冷启动 import 整个 daemon 超过 e2e 的 10s;boot-failure-lock 还因此串台(上一条超时后迟到的 finally 改回环境变量) | e2e testTimeout 30s;boot-failure-lock 预热放 beforeAll、环境变量在 afterEach 还原 |
| `scripts/cli-help.guard`(`plugin --help` 等;只读命令 `cli status` 等) | 一条测试里同步冷启 1 + 子命令个 `bun cli.ts`;只读命令自己还要挨个跑各家 CLI 的 `--version` | 每族 60s(每次 spawn 仍 15s 上限);只读命令单次 45s、每条 60s |
| `workbench/codex-app-server`(两条) | **生产 bug**:关闭循环先查期限再发 SIGKILL,一次卡顿就抛 `codex_process_not_exited` 而一次 SIGKILL 都没发 | 单独 PR 修生产代码 |
| `workbench/service-one-session`(f99.txt) | **生产**:`git-review.ts` 的审阅期限写死 15s,忙时报告悄悄缺文件 | 交工作台那一路:做成可注入 |
| `workbench/service-rewind`(eol、switch window、boot;功能与测试 2026-12-25 已删) | **生产**:偶发 `rewind_unavailable` / `git_in_progress`,detail 是 `rebase-apply` / `index.lock` —— 测试里谁都没建它们、那个窗口里也没有别的 git 在写真 index。`worktreeState` 每个标记各跑一次 `rev-parse --git-path`、输出原样 `resolve(root, 输出)`:输出丢了(空)就 resolve 成 root 本身,永远「存在」 | 一次 rev-parse 拿齐、逐行校验,不成形重读一次、再不成形报 `git_error`,不再当成进行中;断言改成摊开 reason / detail。顺带:基线的 `git diff <commit>` 不认 `--no-optional-locks`、会拿真 index 的 `index.lock` 写回 stat,改在 index 拷贝上跑 |

**以后这里面哪条再在满载下红,先当新问题看**(上面的病因已经拿掉了);不在表里的,按同样的三类去摸:墙钟断言 ⇒ 注入时钟 / 赛跑;等完成的期限 ⇒ 只给那一处放宽或给旋钮;真吃 CPU ⇒ 先找自找的开销(大对象 `toEqual`、重复计算),再考虑单独串行。

## 怎么加一条 flake

往 `src/cli/ci-flakes.json` 的 `entries` 里加一条:

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `id` | ✓ | 全表唯一,报告里就印这个(`→ flake:win-hook-timeout`) |
| `symptom` | ✓ | **正则**,对失败块的文本匹配。特殊值 `__NO_SUMMARY__` = 「作业红了但日志里既没有 FAIL 块也没有 `Test Files` 汇总行」,这种条目必须同时给 `jobs` |
| `jobs` | | 限定作业名(`build · windows-latest` / `node · core suite`),不给 = 所有作业 |
| `files` | | 限定失败测试的文件,glob(只支持 `*` 和 `**`),不给 = 所有文件 |
| `note` | ✓ | 为什么这是 flake。写给三个月后的自己看 |
| `since` | ✓ | 头一次见到的日期 |

然后跑契约测试(id 唯一、正则能编译、`note`/`since` 都在):

```bash
bun x vitest run src/cli/ci-flakes.test.ts
```

**范围写窄一点**。`symptom` 越泛、`jobs`/`files` 越空,越容易把一个真 bug 盖成 flake —— 而盖住之后没有任何人会发现。

## 合并纪律

- 开发在独立分支和 worktree 中完成,由指定整合者串行合入 `dev` 并验证、部署、推送;详见[协作规则](README.md#多-agent-协作)。`dev → master` **只走 PR,且只用 squash merge**。
- `delete_branch_on_merge` 的取值会被改动,每次合并前重新确认一次。
- CI 红着不合;flake 也要重跑到绿再合,不要口头宣布「这是 flake」—— 让 `wechat-cc ci triage --wait --rerun` 说,退出码 0 才算绿。
