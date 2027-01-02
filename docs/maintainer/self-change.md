# 让 CC 自己改自己

`wechat-cc self change "<需求>"` 让 CC 在**这条运行自己的 git 工作树**里起一个 Claude 执行者实现改动,依次过五道闸门(本地测试 → 独立评审 → 真 CI → 主人在微信拍板 → 合进 `dev`),然后在 daemon 之外做 `self deploy` + 真机自检,不过就把二进制回滚,全程进展发到主人微信。

设计见 [`docs/superpowers/specs/2026-09-18-self-change-pipeline-design.md`](../superpowers/specs/2026-09-18-self-change-pipeline-design.md)。

## 命令

```bash
wechat-cc self change "在 ci-and-flakes.md 的 flake 表里加一行 …"   # 跑一条
wechat-cc self change "…" --no-deploy                               # 只合 dev,不部署不自检
wechat-cc self change "…" --budget-usd 8 --json                     # 压预算 + 机器可读输出
wechat-cc self change --list                                        # 最近 10 条
wechat-cc self change --resume 3f2a91bc                             # 接着跑(拍板超时之后会重发卡)
wechat-cc self change --unhalt                                      # 解除停机
wechat-cc self change --approve 3f2a91bc                            # 在终端替它拍「放行」(微信卡没送到时)
wechat-cc self change --deny 3f2a91bc                               # 在终端拍「拒绝」
wechat-cc self change --abandon 3f2a91bc                            # 这条不接了:记成作废,删掉它的工作树
```

| 开关 | 作用 |
| --- | --- |
| `<需求>`(位置参数) | 需求原文。新起一条时必填;`--resume` 时不要传(需求在存盘里) |
| `--resume <id>` | 从存盘的 `step` 接着跑。id 来自 `--list`。没有这条 ⇒ 退 1 |
| `--list` | 列最近 10 条:`id · 步骤 · 结果 · 起始时间 · 类别 · 工作树路径`。类别是 `在跑` / `被杀(没收场)` / `可 --resume` / `已收场` / `已作废`;树已经回收的写「工作树已回收」;末尾汇总还占着盘、又没人在跑的树有几棵。`--json` 给数组(多 `kind` / `tree` 两格,`kind` 取 `running` / `killed` / `resumable` / `settled` / `abandoned`,`tree` 没有就是 `null`) |
| `--unhalt` | 清 `halted_at` / `halt_reason`,`fail_streak` 归零(见「停机」) |
| `--abandon <id>` | 「这条我不接了」:记成 `abandoned`、当场删它的工作树,之后 `--resume` 一律拒绝。正在跑的那条拒绝(退 1)。和别的开关互斥。见「工作树回收与 `--abandon`」 |
| `--approve <id>` / `--deny <id>` | 替停在 `approval` 的那条拍板(和微信「y / n」、桌面权限卡是同一个 consume)。和 `<需求>` / `--resume` / `--list` / `--unhalt` 互斥。拍成了退 0,hash 过期或已被拍过退 1。见「微信不通时怎么拍板」 |
| `--from cli\|wechat` | 进件口,缺省 `cli`。daemon 从微信接单时传 `wechat`,只进存盘、不改行为 |
| `--budget-usd N` | 这一条的**实现**预算上限,美元。覆盖 `self_change.implement_budget_usd` |
| `--no-deploy` | 合完 `dev` 就收工:不构 sidecar、不换 inode、不自检 |
| `--json` | 打整份 state(不是人读摘要) |

**调模型前先看网络守护**(2026-10-23):实现、修复轮、评审每一次起执行者之前,先读 daemon 的 `/v1/health.guard`。守护开着且不安全(bx 没开 / 暂停中)或者读不到 ⇒ 这一轮不起进程,步骤以 `network_unprotected` 失败,话里带守护的原话;等网络受保护了 `--resume`。主人自己关了守护 ⇒ 照常。以前自改从不看它 —— 守护在 daemon 里,自改的 `claude -p` 是 CLI 直接起的,绕了过去。

## 找活:`wechat-cc self discover`(2026-10-23)

CC 自己迭代时找活用的(设计稿 2026-10-23-cc-runs-development §4.8 的四个来源,做了前三个,外加自改自己的教训)。只读,不联网、不调模型;判断值不值得修、怎么修是规划者的事。`--source log|roadmap|ratchets|lessons|all`(缺省 all)、`--json`(`{ log, roadmap, ratchets, lessons }`)。

- **真机信号**(`log`):读最近 48 小时日志,把**反复出现的失败**按「标签 + 去掉 id / 数字以后那句话」分组,次数多的排前面,带首次 / 最近和一条例子(抹掉了聊天 id、wxid、字母数字混排的联系人编号、消息正文)。每类还数**部署后还有几次**(从日志里最后一次 self deploy 的重启算):48 小时的总数会把已经修好的排在前面,部署后是 0 的多半修好了。`--hours`、`--min-count`。签名和例子都先过同一道抹除。**已知漏的**:不带数字的名字(联系人的中文昵称出现在「发送失败」一类的行里)两道都抹不掉 —— 输出要交给模型(每晚那一版)之前,得在 daemon 那头按联系人表再抹一遍,或者只交签名的标签和次数。
- **欠账 + 同类产品**(`roadmap`):对标和欠的真机账都已经写在 `docs/roadmap.md` 里,不另起登记表。摘「欠的真机账」「对标…」「已定未做」几节里**没标完成**的条目:划掉的和带 ✅ 的不收;带 🟡 的收,标「在做」;表格行带 PR 号又没 🟡 的当作做完了。这是启发式,roadmap 没跟上代码时会多报,所以输出说「没标完成」,不说「没做」。做完一件就在 roadmap 上打 ✅ + PR 号,这一源就准。打包版旁边没有仓库,这一源照实说读不到。
- **欠账之二:守卫基线**(`ratchets`):守卫里只许降的数。不是每个 BASELINE 都是欠账(speech-send 的是「允许在这里开口」的登记),所以不猜 —— 守卫自己在那条常量上一行写 `// @debt <降到 0 意味着什么>`,只认带标记的。认 `const X = 38` 和按文件的表(数字求和)。新加一个要降到 0 的棘轮,记得标 `@debt`;`self-discover-ratchets.test.ts` 钉着现有三个标记还认得出。
- **自改自己吃的亏**(`lessons`):每条自改收场时,把每一轮修复为什么(测试红的 FAIL 行、评审打回的第一条、CI 红)和没做成的结局追加进 `<stateDir>/self-lessons.jsonl`(`src/cli/self-change/lessons.ts`;`--resume` 再收场不重记;正常收场、主人回 n、等超时、作废不记结局)。按「种类 + 第一行的签名」分组,出现两次以上的摆出来,跨了几条运行的排前面 —— 那是「该写进做法清单」的候选。不让模型自己改规矩(清单「新加一条走 PR」),只攒证据;对标 Hermes Agent 做完记教训。只有流水线自己的输出,没有人的数据,`self plan --with-discover` 也交给规划者。
- 还没接的:主人的话(要读聊天,等 daemon 里每晚跑的那一版)。

## 规划:`wechat-cc self plan "<目标>"`(2026-10-23)

设计稿 2026-10-23-cc-runs-development §4.2 的「规划者」、§6 第 6 步的 CLI 那一半:把一个开发目标拆成 PR 列表。在中枢克隆里开一棵站在 `origin/dev` 上的 detached 树,规划者用只读会话读代码和 docs(AGENTS.md、维护者 README、做法清单、roadmap、相关设计稿),最后回一个 JSON 计划;代码校验 id 唯一、依赖都在、没有环,按依赖排好序。主人看得见的改动标 `visible`,那几步先停在设计稿等点头;改动大的 `designFirst`,第一个 PR 是设计稿;拿不准的写进 `questions`。存 `<stateDir>/self-plans/<id>.json`,`--show <id>` 再看。

- `--planner claude|codex`(缺省 claude;codex 走只读沙箱 + 锁死 MCP 那一套)。调模型前先过网络守护。
- `--with-discover`:把 `self discover` 的 roadmap 和守卫基线候选一起交给规划者。**日志那一源不交**:里面可能有联系人昵称,redact 抹不掉。
- 做其中一步:`wechat-cc self change --plan <id> --step p1`。需求从计划里来(标题 + 为什么 + 范围 + 怎么证明 + 出处),依赖没做完不让做(并说现在能做哪步);`visible` 的那步要 `--owner-ok`(主人对设计稿点过头;**这是自己声明的**,只给人在终端里用 —— CC 自动执行之前要换成记下来的主人批准,见设计稿 §6 第 7 步);做过的不让重做。这条走完 `done` 就记回计划文件,`--show` 打勾、列出现在能做的。自动一步步跑下去、并行、`dev_goal` 那件事、三端看进度是第 7、8 步,在核心链之后。
- 只读会话动了树 ⇒ 照实打一行(树反正会删)。计划不成形 ⇒ 不存,带上规划者最后说的话。
- 第一次真跑(10-23,「重启后恢复微信主动窗口状态」):$0.62,两个 PR。它先核对了代码,指出外发健康本来就只存内存、没有可读回的东西,改成把窗口标记落盘、开机时跟最新入站比对。
- `--ask`:把 `visible` 的那几步排进「要主人拍板的」(见下一节);`--show <id> --ask` 给存下的计划补排。

## 问主人:`wechat-cc self ask`(2026-10-24)

设计稿 §4.8「改变主人看得见的行为 ⇒ 攒起来问」、§6 第 5 步问主人的那一半。候选存 `<stateDir>/owner-asks.json`(`src/domain/owner-asks.ts` 是判法,`owner-asks-store.ts` 落盘;CLI 排、daemon 改状态,写走 `updateJsonFile`)。

- 排:`wechat-cc self ask "<一行问题>" --recommend "<一行推荐>" [--key k] [--evidence …] [--priority N]`;`self plan --ask` 按步排(key `plan:<计划>:<步>`,版本 = 整份 PR 列表)。看:`self ask --list [--all]`。
- 问:**只在早报里**(主人 10-24)。早报那一轮挑最多 3 条,问过的先、再按 priority / 先来后到;编号从早报里已有的「等你」之后接着排;模型在「要你拍板的」末尾写一行 `<<CC_ASKS>>`,daemon 在那里接上(没写 ⇒ 接在「就这些。」前面)。早报 NO_REPLY / 没发出去 ⇒ 不算问过。当天没有候选 ⇒ 早报不加这一段。
- 答:主人回「2」/「2 要」⇒ 要,「2 不要」⇒ 不要;只认最近一份早报问过、还没答的编号,12 小时内;管家刚问过「哪一件?回数字」(30 分钟)时数字归管家;别的时候「2」照旧是聊天。记录文件正忙记不上 ⇒ 重试一次,还不行就说「没记上,再回一次」。答案记进那一条:谁、什么时候、哪一版(hash)—— 就是 §6 第 7 步要的那条批准记录。同一个 key 内容改了 ⇒ 新的一版,批过的要重批。
- 问满三天没回 ⇒ 记成「主人没要」(主人 10-24 确认),同一个 key 以后不再提;主人说过不要的同样。
- 没开早报 ⇒ 不单发(`ASK_ONLY_IN_BRIEF`,**默认,待主人点头**):候选只攒着,`self ask` 会照实说一句。
- 还没做的:批了的那条自动进开发流程(第 7 步,核心链之后);微信里问「有什么要我拍板的」时把这份列出来(要接 `today_digest`,动 internal API);每晚自动找活排进来(要先有规划者判哪条是看得见的)。

## 五道闸门

```
intake ─► repo ─► implement ─► guard ─► tests ─► review ─► push+ci ─► approval ─► merge ─► deploy ─► selftest ─► report
                     ▲            │ fix ◄──┘ fix ◄──┘    fix ◄──┘
                     └────────────┴────────────────────────┘
```

1. **guard(禁改清单)** —— 改动碰了下面那张表里的文件,整条**立刻失败**,不给修复轮。这是护栏,不是意见。
2. **tests** —— 在工作树里依次 `bun run typecheck` → `bun run depcheck` → `bun run test` → `npm run test:node -- --reporter=dot`,第一条红就停(后面几条在同一个坏状态上跑没有信息量)。
3. **review** —— **跟实现不同家**的只读评审,谁审由 CC 现挑(2026-10-23):`codex login status` 通 ⇒ `codex exec -s read-only --json`;Codex 不能用 ⇒ 退回**新会话**的只读 `claude -p`:`--restricted --strict-mcp-config --tools Read,Grep,Glob,Bash --permission-mode dontAsk`,Bash 只放行 `git diff / log / show`(它们自带的写口 `--output` / `--ext-diff` / `--textconv` 另外拒掉),不带 `--dangerously-skip-permissions`(`CLAUDE_READONLY_LOCKDOWN`,2026-10-23 在 claude 2.1.309 上实测:`touch` 被拒、`git log` 能跑、工具只剩这四个、一个 MCP 都没有;以前只关四把写工具,Bash 和主人的 MCP 全开 —— 整合者评审 #646)。规划者(`self plan`)用同一把锁。谁审、为什么记在 state 的 `review.by` / `review.why`,拍板卡上写「评审(Codex)」。要一份 `{ verdict, findings }` 的 JSON(带不带 \`\`\`json 围栏都认)。 Codex 评审**不带主人的 MCP / 插件**:只读沙箱只管文件写、管不住 MCP 工具(主人 ~/.codex 里有能驱动电脑和浏览器的插件 MCP),所以加 `--ignore-user-config` 并关掉 plugins / browser_use / computer_use / apps / hooks(`-c mcp_servers={}` 在 0.164.0 上没用,实测过)。联网搜索(`-c web_search="disabled"`)和画图(`--disable image_generation`)也关了 —— 评审提示词里有 diff,`web__run` 是唯一会把仓库内容带出这台机器的内置工具。已知还剩 codex 自带的:只读沙箱里的 `exec_command`、`apply_patch`(沙箱写不了)、`spawn_agent`(继承同一个只读沙箱)。挂住不动由同一个 2 小时墙钟兜(`DEFAULT_RUN_TIMEOUT_MS`,到点 SIGTERM、5 秒后杀进程组)。评审和实现一样先过网络守护。`critical` / `important` ⇒ 修复轮;`approve` 且只剩 `minor` ⇒ 过,minor 带进拍板卡。判了 `changes` 却一条 `critical` / `important` 都列不出来的,**照样算一轮修复轮**(说要改又说不出哪里要改,不该当成放行)。评审会话要是动了工作树,流水线会还原,并**直接按 `changes` 算**。
4. **ci** —— 推 `self/<id>`、开(或认回)进 `dev` 的 PR,进程内调 `ci triage --wait --rerun`。绿才过;已知 flake 由 triage 重跑,第二次仍红一律真红。triage 退 2(压根没有运行 / 等超时 / `gh` 没登录)⇒ `ci_unavailable`,**不进修复轮** —— 交给执行者修一个它看不见的 CI 是白烧预算,这条要人去看。
5. **approval** —— 拍板卡发到主人微信(需求、分支、**执行者最后那段交代**、diffstat、测试摘要、评审 verdict、CI 链接、费用),回「y <码>」才合。`n` ⇒ 退 3;超时(缺省 24 小时)⇒ 退 4,`--resume` 会重发卡。daemon 回的 `delivered` 说的是**卡片有没有进微信**:`false` 时条目照样在登记处等着(存盘里记成 `approval.delivered: false`),流水线照常轮询,只是会在终端和微信各说一句「换个面拍」—— 见下一节。

过了五道才合:**走 PR,跟人同一条路**(2026-10-23,设计稿 `2026-10-23-cc-runs-development-design.md` §6 第 3 步)。ci 步推 `self/<id>` 时开一个进 `dev` 的 PR(标题「自改 #<id>:<需求>」,需求里的 `[migration-edit]` 去掉,迁移闸门不能借道),CI 只认 PR 那一份 —— `self/**` 的推送不再单跑。自改的 PR 跟别的进 dev 的 PR 走同一道合并门(它没人盯、合完就部署,真机上的问题靠部署后的自检和回滚兜住);开不了 PR 就没有 CI ⇒ `ci_unavailable`。拍板放行以后 merge 步把树 detach、交给 `wechat-cc ci land <PR>`:有合并队列就排队,没有(2027-01-02 起)就看 Linux build 和 `ci · gate` 绿了直接 squash,这时 dev 在等拍板或等 CI 的时候动过,就把最新的 dev 合进分支、重跑 CI、绿了再合,最多 5 轮,冲突就停,不用主人重新拍板(`src/cli/ci-land-sync.ts`;代价:一起部署的会有别人刚推进 dev 的改动。PR 上只许有批准的那条加自动同步,多一条就停;合的那一瞬间 dev 又动了,deploy 先等推 dev 那一轮 CI 绿)(钉死 head、空 rollup 不算绿、网络抖退避、回应丢了先问状态、合进去的不是钉住的那一版就停;走队列时 dev 前进不是停的理由 —— 组合由队列那一轮测,见 `src/cli/ci-land.ts` 开头)。合不进去(冲突、head / dev 被人动过)⇒ `merge_conflict`;CI 红、超时、gh 出错 ⇒ `merge_failed`;分支和 PR 都留着。合完把树放到这个 PR 的合入提交上(队列同批可能还快进了别人的,所以不是 `origin/dev` 顶端;拿不到合入提交才退回顶端。`merge.sha` = 树的 HEAD,deploy 断言的就是它)、`bun install --frozen-lockfile`,然后构 sidecar、`self deploy`、`selftest workbench` + `selftest chat`。主人回 n、`--abandon` 作废 ⇒ PR 关掉、分支留着。老存盘停在 approval、没有 PR 的那条,`--resume` 到 merge 时补开一个,ci land 等它的 CI。自检红 ⇒ 二进制回滚到 `.prev`,**但代码已经在 `dev` 上了** —— 报告里会明说这件事,需要人去改好或 revert。

**一次运行,一个工作树。** `<workdir>/repo` 只是**中枢克隆**:只用来 `fetch` 和管工作树,不在里面构建、不在里面 checkout 业务分支。每条运行 `git -C <hub> worktree add -B self/<id> <workdir>/runs/<id> origin/<branch>`(`-B` 而不是 `-b`:同名分支照样丢掉重开,省掉一条每轮都注定失败一次的 `branch -D`),之后 implement / guard / tests / review / ci / merge / deploy 全在这棵树里跑。以前所有运行共用一个克隆(每次 `checkout -B` + `reset --hard`),B 的 `repo` 步会在 A 的树底下把文件换掉 —— 2026-09-21 审查 #4 就是这个类。

**构建之前只剩一条断言。** 上一轮给「共用克隆」打的补丁(部署前 `fetch` + `merge-base --is-ancestor` + `checkout`/`reset --hard`/`clean -fd` 把克隆钉回批准的那条提交,再验一遍)**整条删掉**了:一棵树只有一条运行在用,没有别人能动它。现在 `deploy` 只问两句话:`HEAD == merge.sha`、`status --porcelain` 干净。工作树整个不在了(人手工删过、被顺手清理过)⇒ 先 `git -C <hub> worktree prune`(目录没了但中枢里还登记着,不 prune 的话 `worktree add` 直接拒绝)再 `worktree add --detach <workdir>/runs/<id> <merge.sha>` 重开一个、`bun install --frozen-lockfile` 补上依赖,然后照样断言。对不上、重开不出来(比如批准的那条被 force-push 抹了)、或者存盘里压根没记 `merge.sha` ⇒ `deploy_tree_mismatch`,退 1,不构建不部署;这不算「机器坏了」,所以不推 `fail_streak`、不停机 —— 正因为它不会自动重来,通知里会写明「把 `self_change.workdir` 下的 `runs/<id>` 整个删掉(下一次会按批准的那条提交重开一个)之后 `wechat-cc self change --resume <id>`」。真换上去的那条记在 `deploy.sha` 里(构建出来没装上去的不算)。

**清理是机会性的,门是「还有没有人可能接着跑」。** 每条运行的 `repo` 步开头顺手做一次:`git -C <hub> worktree prune`,再把**结局是 `done` 或 `declined`、且 `updatedAt` 超过 24 小时**的那几条运行(`StateStore.list()` 列得出来)的 `runs/<id>` 用 `worktree remove --force` 删掉。

门**不是「收场了没」**:`approval_timeout` / `ci_unavailable` / `merge_conflict` / `tests_exhausted` / `deploy_failed` 都有结局,但它们全是 `--resume` 能接着跑的。而 `--resume` 是从 `state.step` 起步的,只有 `deploy` 会重开工作树 —— 扫掉一条停在 `approval` 的树,`--resume` 的第一条 git 就在一个不存在的目录里 spawn,拿到的只是一句 ENOENT;`refs/heads/self/<id>` 还在中枢里,但没有一条命令能把那轮花过钱的实现接回来(走 `repo` 步会重开分支,等于把它扔掉)。所以只有 `done`(装上去了)和 `declined`(主人回了 n)这两种**不可恢复的终局**能扫。

代价是别的失败码的树会留在盘上,这是**有意的取舍**:宁可占着盘,也不能把一轮付过钱的实现扫掉。回收它们要人说了算 —— 见下一节的 `--abandon`。清理失败只记一笔,绝不把新的一条判红。

## 工作树回收与 `--abandon`

顺手清理只扫 `done` / `declined`(以及下面的 `abandoned`),于是能 `--resume` 的失败和被 kill 的运行(`result` 永远是 `null`)的树不会自己消失。先看哪些还占着盘:

```bash
wechat-cc self change --list
# 3f2a91bc · tests · 进行中 · 2026-09-30T… · 被杀(没收场) · ~/Library/Caches/wechat-cc/self-change/runs/3f2a91bc
# 7c01d2aa · approval · approval_timeout · 2026-09-29T… · 可 --resume · ~/Library/Caches/…/runs/7c01d2aa
#
# 占着盘的工作树 2 棵(不在跑);不接了就 wechat-cc self change --abandon <id>
```

不接了就 `--abandon <id>`(`src/cli/self-change/abandon.ts`):

* **记成 `abandoned`。** 这是第三种不可恢复的终局(和 `done` / `declined` 并列)。原来的步和结局写进 `error`(「主人作废:原来停在 tests,结局 …」),`step` 不动。之后 `--resume` 在 CLI 就被挡下(`self_change_abandoned`,退 1),`runSelfChange` 里还有第二道:作废的那条原样退回,不跑、不存盘、不发通知。`--resume` 在拿到锁之后会再从盘上读一遍,等锁期间刚被作废的也挡得住。
* **删树和顺手清理完全一样**:中枢里 `worktree prune`,再 `worktree remove --force <workdir>/runs/<id>`。**分支 `self/<id>` 不删**(顺手清理也不删)—— 提交还留在中枢克隆里,话里会给出真要扔时的 `branch -D` 命令。远端如果推过 `self/<id>`(过了 CI 那一步),同样留着。
* **正在跑的那条绝不能作废**(等于从它脚底下把树抽走)。「在跑」认的是「一次只跑一条」那把锁:锁文件现在除了 pid 还记着**在跑哪条**(`runId`)。`--abandon` 先去拿这把锁 —— 拿到了就在锁里作废(和 `--resume` 互斥);拿不到就看锁里的 `runId`:是这条 ⇒ 拒绝(`self_change_running`,话里带 pid);是别的一条 ⇒ 照样作废(这条要恢复也得先拿到那把锁,拿不到);老格式的锁没记 `runId`、分不清 ⇒ 宁可拒绝。被杀掉的那条锁里的 pid 已经死了,锁当没人持有,所以作废得了。
* **幂等。** 已经作废过的再来一次:存盘不动,树还在就再删一次,退 0。`done` / `declined` 的也能 `--abandon`:结局**不改**,只把树提前回收(不用等 24 小时)。
* **删树失败**(中枢克隆不在了、`worktree remove` 报错)⇒ 存盘照样记成作废,退 1(`self_change_reclaim_failed`),话里给出原文和「再跑一次 `--abandon <id>`」;不重跑的话,下一条自改的顺手清理在 24 小时后也会补删(`abandoned` 也在可扫的终局里)。

停在 `approval` 的那条如果进程还活着(在轮询),它持着锁,作废不了;要么先结束那个进程再作废,要么直接在微信 / 桌面 / `--deny` 拍「拒绝」(那就是 `declined`)。

**回滚之后盘上写的是「现在跑的是什么」。** 自检红、二进制换回 `.prev` ⇒ `deploy.ok=false`、`deploy.version=null`、`deploy.rolledBack=true`,并且**步退回 `deploy`**。老代码把步留在 `selftest`、`deploy.ok` 还留着 `true`,`--resume` 于是对着那个已经被换回去的旧二进制再跑一遍自检 —— 旧的当然绿,报告就写「部署:绿」、`fail_streak` 清零,而机器上根本没有这条改动(审查 #8)。恢复一条收在 `deploy_failed` / `selftest_failed_rolled_back` 的,一律重新构建、重新部署、再自检。

自检的 `--resume` 那一步(`POST /v1/workbench/continue`)会**吞掉那个转瞬即逝的 409 `workbench_busy`**:每秒重试一次、最多 10 次,还不通才算真红。2026-09-18 真机(`f65f4c09`)第一次撞见这个红:`resume_replied` 是整场自检**唯一**一条红,就这么把一次本来好好的部署回滚掉了——当时的成因是旧租约模型下「答复已释放租约、差异快照还在截」的那一瞬(`acquireTurnLease`)。2026-09-21「一个文件夹一个会话」把那整套租约模型删掉了,那个 409 窗口不复存在。这段重试是历史残留,留着当便宜的保险;删掉它要另跑一轮 selftest 验证,这一波没做。

## 微信不通时怎么拍板

微信外发是会整个不通的(2026-09-18 真机:`ilink/sendmessage errcode=-2: prepare failed`,一条实现 / 测试 / 评审 / CI 全绿的自改就这么白等到 `approval_timeout`)。所以拍板卡**送不出去也不会把待批条目撤掉** —— 同一条 hash 还有两个面能拍,从哪边拍都算数(都是同一个 `PendingPermissions.consume`):

* **桌面权限卡** —— 桌宠那张卡照常弹,点就行(`POST /v1/permissions/resolve`)。
* **终端** —— `wechat-cc self change --approve <id>`(或 `--deny <id>`)。id 用 `wechat-cc self change --list` 看,停在这一步的那条会显示 `等拍板 <hash 前 8 位>`。

发不出去时流水线会在终端 `log` 并且试着往微信发一句:

```
微信卡没送到(外发不通);桌面权限卡或终端 wechat-cc self change --approve <id> 都能拍板
```

这句话本身多半也送不到(同一条外发链路)—— 但跑流水线的那个终端看得见,而终端正是另一个拍板口。

`--approve` / `--deny` 只在这条停在 `approval` 且还没收场时管用;别的步骤会直接告诉你它停在哪儿并退 1。

## 修复轮上限

`tests` / `review` / `ci` 三处**各自独立**计数,各最多 **2 轮**。失败原文(去 ANSI、尾巴 200 行)`--resume` 交回同一个实现会话,修完**一律跳回 guard** 重走四道闸门 —— 执行者修的时候可能顺手碰了禁改清单,不重过 guard 等于护栏有个后门。

超了就是 `tests_exhausted` / `review_exhausted` / `ci_exhausted`,分支保留供人看。

## 修复轮的范围纪律

2026-09-18 真机(`f65f4c09`)那条自改的需求是一句「只改这一个文件」的文档改动。整套测试在满载的机器上超时红了一次(跟这次改动毫无关系),修复轮里执行者顺手改了 **10 个文件** —— 把 vitest 的超时从 5s 放宽到 20s,再加夹具和三个测试;评审看见了却只记成一条 `minor`,于是这份 **$10** 的「修复」合进了 `dev`。两条规矩从此写死在流水线里:

* **抖动先重跑,不交给执行者修。** tests 闸门里某条命令红了,先算两件事:输出里 `FAIL <某个>.test.ts` 的那些文件,和这一轮改过的文件(`git diff --name-only origin/<branch>...HEAD`,`x.test.ts` 也算 `x.ts` 的红)。一个都不沾边就**原样重跑一次**:绿了记一笔 `tests.flakes`(存盘里、拍板卡和收尾报告上都有一行「测试抖动重跑:…」)接着往下走,还红才进修复轮。红的文件本来就跟改动有关的,一次都不重跑,立刻进修复轮。`git diff` 问不出来时当「有关」,宁可白走一轮也不把真红当抖动。
* **一条 FAIL 都解析不出来时分两种。** `bun run test` / `npm run test:node` 那两条当抖动(整套被超时或 OOM 杀掉就是这个样子,输出里没有任何指向这次改动的证据),重跑一次;`typecheck` / `depcheck` 直接进修复轮 —— 它们的红是确定性的,没有 FAIL 行只是因为它们不长那个样子,重跑只是白等。
* **越界的文件是还原,不是修。** 评审的提示词里明说:改动里有需求用不到的文件(尤其是与需求无关的测试超时、`vitest` 配置、别处的夹具)要报 `important`,`summary` 以 `scope:` 开头;**为这次改动新增 / 调整的测试与夹具属于需求范围,不算越界**。流水线看到带 `scope:` 的 `important`,交回执行者的就不是普通的修复说明,而是一条「把这几个文件 `git checkout origin/<branch> -- …` 还原掉再提交」的指令 —— 让它去「修」那些文件等于让它接着改。
* **还原清单是校验过的,而且不吞别的意见。** 评审报的那个文件名要和执行者**真改过的文件**对得上(`git diff --name-only` 求交集)才会进还原清单:「scope:与需求无关」这种取不出文件名的、或者评审自己想出来的路径,一律丢掉;丢完空了就退回普通的修复提示词(没有文件列表的 `git checkout -- ` 会把整棵树还原掉)。同一轮里别的 `critical` / `important` 在提示词里单起一节照常要修 —— 只还原不修的话,下一轮评审会把它们原样打回来。
* 实现那份交代和 tests 的修复说明里也各有一段范围纪律:改动范围 = 需求需要的文件;顺手修别的要单独说明;**绝不**为了让测试变绿而放宽阈值。

## 退出码

| 码 | 含义 | 典型 result |
| --- | --- | --- |
| 0 | 完成 | `done` |
| 1 | 这次改动没做成 | `implement_failed` `no_changes` `forbidden_paths` `tests_exhausted` `review_exhausted` `ci_exhausted` `ci_unavailable` `merge_conflict` `merge_failed` `machine_busy` `network_unprotected` `deploy_failed` `deploy_tree_mismatch` `selftest_failed_rolled_back` `crashed` |
| 2 | **不是这次改动的错**,重试同样的需求没意义 | 非 macOS、`self_change_halted`、`self_change_quota`、`daemon_not_running`、`owner_chat_unknown`、`self_change_busy`、`repo_url_unknown` |
| 3 | 主人回了 `n` | `declined`(分支保留) |
| 4 | 没等到拍板 | `approval_timeout`(`--resume <id>` 重发卡) |

## 停机与 `--unhalt`

部署或自检**连续失败两次** ⇒ 往 `agent-config.json` 的 `self_change.halted_at` / `halt_reason` 写一笔,并在微信里说一声。之后每条自改在 intake 就被拒(`self_change_halted`,退 2)。

**恢复也过这道门。** `--resume <id>` 是从存盘的 `step` 起步的,停机期间恢复一条停在 `deploy` 的自改,老代码会照样构建、照样部署(2026-09-21 审查 #9)。现在只要 `halted_at` 还在,不管存盘停在哪一步,`--resume` 一律当场收在 `self_change_halted`(退 2):不跑步骤、不碰 git、不构建、不部署,不推 `fail_streak`,**也不动存盘**(被挡下的这一次等于没跑过 —— 盘上的 `step` / `result` / `approval` 原样留着,`--unhalt` 之后再恢复才接得上「回滚过的要重新部署」那条)。停机的意思是「先别自动动这台机器」,不是「先别开新的」——**`--unhalt` 是唯一的出口**。

再自动跑下去只会把机器越推越坏 —— 所以解除必须是人做的:

```bash
wechat-cc self change --unhalt     # 清 halted_at / halt_reason,fail_streak 归零
```

`fail_streak` 在一次完整成功(自检全绿)之后自己归零。

## 禁改清单

代码常量,**不是配置**(`src/cli/self-change/policy.ts`)。能改它的只有人,不能是「跑在 `--dangerously-skip-permissions` 下的执行者顺手把护栏拆了」。

| 文件 | 为什么 |
| --- | --- |
| `.github/workflows/**`(整个目录) | 发版通道就在里面(`publish-update.yml` `mirror-desktop-tag.yml` `desktop.yml`),能把二进制发到所有用户机器上;按确切路径列会漏掉新加的那个 |
| `package.json` | `scripts` 里的 `typecheck` / `depcheck` / `test` 就是 tests 那道闸门的定义 —— 一条 `"test": "true"` 能让它变成橡皮图章 |
| `vitest.config.ts` `vitest.node.config.ts` `vitest.setup.ts` `tsconfig.json` `.dependency-cruiser.cjs` `apps/{mobile,relay,app}/tsconfig.json` | tests 闸门实际读的配置(2026-10-10 补):vitest 配置一句 `include: []` + `passWithNoTests`,本地闸门和 CI(同一份配置)一起变绿 |
| `apps/desktop/scripts/build-sidecar.ts` | 部署那一步跑的构建脚本 |
| `scripts/publish-update*.ts` `scripts/update-hosting.json` | 发版脚本与更新源 |
| `apps/desktop/src-tauri/tauri.conf.json` | 签名与更新源配置 |
| `src/cli/self-change/policy.ts` | 护栏本身(清单和缺省值) |
| `src/cli/self-deploy.ts` | 出事之后把机器救回来的那条路(回滚配方) |

**唯一的例外**(`FORBIDDEN_EXCEPTIONS`,确切路径的白名单):

| 文件 | 为什么放行 |
| --- | --- |
| `.github/workflows/ci.yml` | 它只决定**这次改动自己**要过哪些检查,不是发版通道;改坏了下一次 CI 立刻红给人看。整个目录关死等于自改永远碰不了自己的测试矩阵 |

需求确实需要动别的文件时,只能人来改。

## 费用

| 配置 | 缺省 | 说明 |
| --- | --- | --- |
| `implement_budget_usd` | 20 | 实现侧的**总额**:实现那一轮加上后面所有修复轮合起来最多花这么多。每一轮 `--resume` 拿到的 `--max-budget-usd` 是「总额减去已经花掉的」(花超了仍留 1 刀,好让那一轮把话说完)。评审另算,见 `review_budget_usd` |
| `review_budget_usd` | 5 | 评审会话(新会话、只读) |
| `max_turns` | 300 | 兜底,真正管钱的是预算 |
| `max_per_day` | 5 | 每天最多几条(按存盘目录里当天的记录数),超了 `self_change_quota` 退 2 |

`--budget-usd N` 只覆盖**实现**那一份。实际花掉多少写在 state 的 `implement.costUsd` / `review.costUsd`,也印在拍板卡和收尾报告里。

## `--no-deploy`

合完 `dev` 就收工:不 `build-sidecar`、不换 inode、不自检、不碰 `fail_streak`。用在「只想让 CC 把代码提上去,部署我自己挑时间」的场景 —— 报告里会写一行「部署:按 `--no-deploy` 未部署」。

## 配置

`agent-config.json`(`$STATE_DIR/agent-config.json`)的 `self_change`,全部可选:

```jsonc
{
  "self_change": {
    "repo_url": "git@github.com:…/wechat-cc.git",  // 缺省:源码模式问 git remote get-url origin
    "branch": "dev",
    "workdir": "~/Library/Caches/wechat-cc/self-change",
    "implement_budget_usd": 20,
    "review_budget_usd": 5,
    "max_turns": 300,
    "max_per_day": 5,
    "approval_timeout_h": 24,             // 掐在 [1, 48] 小时:daemon 的拍板卡只认这个范围,写 72 会被按 48 算并提示一句
    "selftest_executor": "claude",   // 部署后自检用哪个执行者 / provider
    "selftest_provider": "claude"
  }
}
```

`halted_at` / `halt_reason` / `fail_streak` 也在这块里,由流水线自己写,人只用 `--unhalt` 碰。

自动部署和自改共用中枢克隆与互斥锁，各自记录故障和停机状态。用法与退出码见 [合完自动部署](deploy.md#合完自动部署)。

## 文件都在哪儿

| 东西 | 位置 |
| --- | --- |
| 每条自改的存盘 | `$STATE_DIR/self-change/<id>.json`(缺省 `~/.claude/channels/wechat/self-change/`,0600 —— 里面有需求原文和会话 id) |
| 「一次只跑一条」的锁 | `$STATE_DIR/self-change/lock`(写着持有者 pid 和在跑哪条 `runId`;持有者死了会被下一条抢过来) |
| 部署事务锁 | `~/.wechat-cc-self-deploy.lock`，部署、自检和回滚共用。争锁时可待部署结束后恢复自改。 |
| 中枢克隆(只 fetch / 管工作树) | `<workdir>/repo`,缺省 `~/Library/Caches/wechat-cc/self-change/repo` |
| 每条运行自己的工作树 | `<workdir>/runs/<id>`(`done` / `declined` / `abandoned` 满 24 小时后由下一条运行顺手删;`--abandon <id>` 当场删) |
| 给执行者的那份交代 | `<workdir>/briefs/<id>.md` |

这些**刻意不在 `STATE_DIR` 下面**:执行者在 `--dangerously-skip-permissions` 下跑,不能离 `access.json` 和钥匙只有一个 `..`;也不在 tmpdir(中枢克隆要跨次复用,不能被系统清掉)。

## 微信里怎么用

主人在微信里直接说(admin 命令,别人说了不算):

```
自改 在 ci-and-flakes.md 的 flake 表里加一行 …
自改 状态
```

daemon 收到之后 spawn 一个 detached 的 `wechat-cc self change --from wechat --json -- "<需求>"`(`--` 不能省:需求以 `-` 开头会被当成开关,「自改 --unhalt」曾能静默解除停机),回一句「自改开始了」,之后每一步的进展、拍板卡、收尾报告都发到同一个会话。拍板就是回「y <码>」/「n <码>」,和权限卡是同一套。

`自改 状态` 列最近 5 条的 `#id · 步骤 · 结果`。要更细的(费用、CI 链接、失败原文)去终端 `wechat-cc self change --list` 或直接读存盘。

## 已知限制

- **可恢复的和被杀的运行不会自动回收。** 顺手清理只扫 `done` / `declined` / `abandoned`;别的终局和被杀掉的运行要人用 `--abandon <id>` 明说不接了(见「工作树回收与 `--abandon`」)。没人去作废的话,它们的 `runs/<id>` 照样一直留着 —— 宁可占着盘,也不自动把一轮付过钱的实现扫掉。
- **微信里没有作废口。** 「自改」只有下单和「状态」两个动作。加一个「自改 作废 <id>」要 daemon 再起一个子进程跑 `--abandon` 并把结果回给主人 —— 不算难,但作废会删掉一轮付过钱的实现,而微信那头看不到 `--list` 的类别和树路径,这次先只在终端做。要做的话:`self-change-spawn.ts` 起 `self change --abandon <id> --json`、按 `code` 回话即可。
- **dev 动过也不重跑 CI。** 等拍板期间 `dev` 上多了别人的提交、又不冲突,GitHub 直接 squash 在最新的 `dev` 上 —— 合入的树 CI 没跑过,重跑要主人再等一轮。代价是 `merge.rebased`(合入的树 ≠ CI 跑的树),报告里会单独说一句;正式闸门是推 `dev` 那一次。
- **一次只跑一条。** 第二条进来直接 `self_change_busy` 退 2。
- **只支持 macOS。** 最后两步踩的是 launchd(`self deploy`)和真机自检,其他平台在第一行就退 2。
- **打包版必须配 `self_change.repo_url`。** 打包版身边没有 checkout 可问 `git remote get-url origin`,配不上就 `repo_url_unknown` 退 2。
- **执行者只有 `claude`。** Codex / Cursor / agy 的口子留着(`ImplementRunner`),v1 没接。
- **桌面工作台面板看不到这个会话**(`claude -p` 是流水线自己起的进程)。补偿是 `~/.claude/settings.json` 里装的 `wechat-cc hook` 照常把会话完成推到微信,`看 <码>` 也能用。
- **微信外发不通时拍板卡送不到**(`ilink/sendmessage errcode=-2`)。登记项不会被撤掉,用桌面权限卡或终端 `wechat-cc self change --approve <id>` 都能拍板 —— 2026-09-19 真机验证过。详见「微信不通时怎么拍板」。

## 部署被交办任务挡住

非交互自改明确使用等待策略：部署前及底层改文件前的任务门每次最多等 20 分钟，不提示终端输入。任务忙超时、任务状态查询失败均报告 `deploy_tasks_blocked`（退出 2、未部署），停在 deploy 供 `self change --resume <id>` 继续；查询失败说明状态未知，不推断任务忙。两种都不增加 `fail_streak`，也不触发两次部署故障停机。实际构建、部署或自检故障仍走原有故障预算，`.prev` 回滚保留救援旁路。
