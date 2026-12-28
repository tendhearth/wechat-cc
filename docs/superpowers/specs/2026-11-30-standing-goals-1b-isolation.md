# 持续目标 1b · 执行器隔离与验收方案

> **2026-12-25 已删**:三个开关从来没打开过,主人定删(只留用得上的)。代码在 git 里(#1168 #1174 #1175 #1177);数据库里的三张空表留着,不写迁移。

2026-11-30 · 基线 `bfebf68a3` · 调研和离线探针

**两家现有工作台接法均未达到设计第 3 节的后台准入要求。** 首选给 Claude 做仅推理的传输，由 1a 的文件代理执行每次读、写和快照。Codex 优先评估同样的仅推理通道。两家都先验文件轮，再考虑独立的离线检查进程。准入按执行器、版本、平台、有效配置和模型端点分别登记，缺少任一项证据时保留 1a 的登记状态。 [持续目标设计第 3、7 节](2026-11-30-standing-goals-design.md)

## 1a 的接线位置

- `StandingGoalTransport` 只收目标、已有证据、请求 ID、取消信号和 `GoalTool`。生产入口没有注入实现。保留接口，由模型提出结构化单步操作，daemon 校验后执行并逐步回传结果。(同一次回复若提出多项操作，也逐项重判，首个拒绝即停止该路径。) CLI 自行执行的 Bash、MCP、文件工具或子 agent 不符合这个接口的约定。 [driver.ts](../../../src/features/standing-goals/driver.ts) · [module.ts](../../../src/features/standing-goals/module.ts)
- `makeGoalFileAccess` 取当下规则和运行状态，范围内已有的普通小文件才可打开。读写都需要具体 `allow`，快照还需要 `Snapshot` 和 `Read` 两项放行。代码检查相对路径、真实位置、文件身份和链接数，拒绝密钥类路径、新建、删除和运行命令。这里的检查约束 daemon 代理，进程直接访问文件时须另有系统边界。现有工作台 `permission-gate` 可做初审、记录决策、复核批准。目标路径沿用规则事实和卡片，但只接受明确规则，不能借初审、免审、任务内同命令或先前回执放行。应在向模型交付结果或执行副作用前记录同一个请求 ID 下的动作序号、规则及判定。 [workspace.ts](../../../src/features/standing-goals/workspace.ts) · [permission-gate.ts](../../../src/daemon/permission-gate.ts) · [工作台命令批准](../../maintainer/task-permissions.md)
- 创建时沿用 daemon 的受限入口，按已确认提交创建 detached worktree。Git 固定参数关闭 hooks、fsmonitor 和外部过滤器，禁止传输及按需取对象，目标入口也不执行 setup/run/archive、依赖安装和后台预热。共享 Git 的访问留在 daemon。保留证据重验、当前版本及写者检查。把请求 ID 的受理和终态分别做成持久回执，重启时据此恢复，不能证明未受理或已结束就暂停待核对。只有全部写者退出或已被系统隔离后才结算并让位，收到 CLI 的回合完成消息还需核对进程和在途工具。 [workspace.ts](../../../src/features/standing-goals/workspace.ts) · [Git 准备](../../../src/adapters/git/worktree-preparation.ts) · [runner.ts](../../../src/features/standing-goals/runner.ts)

## 逐步拦截

### Claude Code 2.1.332 · 仓库锁定 Agent SDK 0.2.116

- 工作台 `workbenchClaudeOptions` 读项目和 local 配置、用 Claude 工具预设、装经筛选的 MCP，并给 Bash、Write、Edit、NotebookEdit 等显式 `ask`。`makeWorkbenchClaudeCanUseTool` 接到调用后可直接放行，也可交给工作台权限请求。普通 `Read` 以及上游已批准的调用可能根本不进入宿主回调。本机 CLI 的交互模式名是 `manual`。SDK 现有代码传 `default`，不要用 CLI 帮助中的拼写推断 SDK 枚举。 `acceptEdits`、原生 `allow/allowedTools`、自动沙盒批准和 `auto` 可在宿主之前批准，`bypassPermissions` 会跳过普通审批；`plan` 仍可读，`dontAsk` 和 `--permission-prompts none` 只是拒绝会弹卡的操作，已开放能力仍可运行。 [工作台选项](../../../src/features/workbench/wire.ts) · [审批桥](../../../src/adapters/executors/claude/claude-agent-provider.ts) · [Agent SDK 权限顺序](https://code.claude.com/docs/en/agent-sdk/permissions)
- 可信宿主的同步 `PreToolUse` 可在权限决策前覆盖显式工具调用，包括免弹卡的 `Read`。实测回调收到 `Read` 并在内容进入响应前拒绝。它的单位是一个工具调用。Bash 中的命令组合、脚本的后代读写、补丁或编辑工具内部跨多文件的动作，以及 CLI 自己加载配置、指令、记忆或启动 MCP，都不能归纳成逐次文件审批。新增钩子时使用宿主控制的注册和拒绝默认值，测试断线、错误、超时、回调取消和遗漏 matcher。普通外部 hook 出错可能放行；命令 hook 的 `onFailure: "block"` 和 SDK 回调失败语义应按本机版本实测。仓库现有工作台选项的 `disableAllHooks:true` 与空 hooks 也不是这条宿主钩子的接线。 [Hooks 参考](https://code.claude.com/docs/en/hooks#block-the-action-when-a-hook-fails)
- 候选单独配置用空 `settingSources`、干净 cwd/HOME/配置目录，`--tools ""` 或 SDK 明确的空工具集合，`strictMcpConfig` 加空 MCP，禁止原生免审、沙盒自动批准或无沙盒逃逸、项目和全局 hooks、插件、skills、LSP、子 agent/后台任务、Workflow、WebSearch/WebFetch、浏览器和桌面工具。不要为了让工具进代理而注册会启动脚本的 MCP。回传结构化操作，让 daemon 直接调用 `GoalTool`。`--bare` 会影响 hooks 和认证，`--restricted` 仍有显式工具和管理策略例外，`--safe-mode` 保留管理配置和 managed plugin hooks；都需要用实际启动的隔离文件视图和假模型所见工具表核对。无工具候选仍须验证被强行返回的未登记 tool call 无副作用。 [Claude 模型目录的精简选项](../../../src/adapters/executors/claude/claude-model-catalog.ts) · [Claude CLI 参考](https://code.claude.com/docs/en/cli-reference)

### Codex CLI 0.172.0 · app-server

- 工作台用 `thread/start` / `thread/resume` 的 `on-request`、`approvalsReviewer: user`、`workspace-write`，命令默认断网，工作区及任务临时目录可以写。启动后核对返回沙盒和审批配置。适配器接 `item/commandExecution/requestApproval` 与 `item/fileChange/requestApproval`，用线程、轮次、条目、命令/cwd 或补丁路径核对原申请，拒绝无法核实的形状。额外网络或文件授权不会被自动放行规则当作同一命令处理。普通工作台可以接原生 MCP 及特殊工具，不能直接搬用。 [app-server 适配器](../../../src/adapters/executors/codex/codex-app-server.ts) · [工作台配置](../../../src/adapters/executors/codex/codex-config.ts)
- `on-request` 只在运行时要求审批时发送 RPC。对合法沙盒内操作没有通用预执行回调。后置事件、命令输出、diff 和 `item/started` 都不能作为同步闸。实测普通 `cat` 无审批便尝试执行；提权命令有审批；补丁通过 `exec_command` 内的 `apply_patch` 入口被识别并请求文件审批。一个补丁可包含多文件、移动和删除，批准一个请求无法逐次复核所有实际 I/O。同名 shell、补丁入口或批量执行形态须分别验，不能用实测一次文件审批证明所有写入都有审批。历史 `untrusted` 即使在某版本可用也带执行策略例外，且官方文档已将显式策略标为退役；`read-only` 仍允许读取可见文件，`never` 会自动拒绝需要升级的操作，仍运行获准的本地工具。 [App Server 审批协议](https://developers.openai.com/codex/app-server/) · [Codex 审批与沙盒](https://developers.openai.com/codex/agent-approvals-security/)
- 候选启动用隔离的 `CODEX_HOME` 和无项目配置的 cwd，核对 `config/read` 与生效工具表。禁用 web search（含缓存）、Apps、插件、hooks、多 agent、后台线程、代码模式和远端环境；系统/管理配置需隔绝或经批准后固定。逐个关闭有效配置中的 MCP server，空表会与低层合并；MCP 的 elicitation/工具审批只约束特定事件，无法约束 server 启动、认证、请求或工具内部 I/O。拒绝额外权限、网络授权、会话许可、执行策略更新、stdin 扩权，以及未知或跨线程的 RPC。禁止直接客户端执行接口（如 `command/exec`、`fs/*`）进入传输协议的转发名单。用固定 Responses 假端点核对每次实际公布的工具，连注入未公布的调用也要拒。当前实测配置仍公布 `exec_command`、`write_stdin`、`view_image` 等原生工具，未证明有可支持的空工具 app-server 配置。已有授权的 Responses API 可以用仅推理客户端实现同一逻辑；订阅 CLI 与 API 认证和计费是独立确认项。 [工作台配置合并](../../../src/adapters/executors/codex/codex-config.ts) · [App Server 协议](https://developers.openai.com/codex/app-server/)

## 文件和进程边界

| 候选 | 边界与验收条件 |
|---|---|
| 仅推理客户端加 daemon 代理 | 模型没有本地工具。客户端运行在干净 cwd，执行者不挂源项目或目标工作区。只给它结构化目标、经规则放行的文件字节和证据；收回的操作请求按版本、相对路径、权限和上限重新校验。第一批保持 1a 的文件范围。 |
| macOS `sandbox-exec` | 可在启动点给整个后代树同一 Seatbelt 限制，用在独立检查进程或无工具的 CLI 传输候选。生产候选读权限从最小运行时与已审核输入列举，写权限只给目标工作区的核准范围。CLI 自用缓存若有刚需，限定为该轮的独立私有目录并与检查进程分开；若要求所有工作文件仅在 worktree，缓存也须有独立所有权和清理约定，或用无持久化客户端。mini 的 `offline-tests.sb` 只提供测试网络基线；其文档和本次 Codex 探针均遇到嵌套 `sandbox_apply` 的 EPERM。需要用所选部署形态另验，不能为通过探针关掉唯一的边界。 [mini 离线 lab](../../maintainer/macmini-ui-lab.md) · [现有 Seatbelt smoke](../../../scripts/workbench-codex-background-smoke.ts) |
| 原生 cwd / 原生沙盒 | cwd 和允许目录是工具起点。Claude `--restricted` 的文件工具约束及 Bash sandbox、Codex `workspace-write` 和 `read-only` 都需要分别核对文件读取范围、可写根、临时目录和子进程。任何提权都可能改变这个集合。用它们作为额外限制，主人的 HOME 或同机 socket 仍需独立隔离。 |
| 独立 VM / 挂载 | 目标文件可作为唯一可写卷，检查输入及可信运行时可只读挂载。只读挂载仍能泄露其中内容，避免把主机 HOME、其他项目、共享 `.git` 或工具缓存整体挂入。优先挂内容副本，留 Git 和快照写回给 daemon。对原生工具仍需要预执行代理；VM 给出可单独停止、销毁和验证无残留写者的边界。 |

原生工作树的 `.git` 是指向共享管理区下 `worktrees/<id>` 的指针。执行者侧隐藏该指针、共同目录、对象、refs、索引与 git config。用受限 Git 由 daemon 构建 diff，确认基线及归属后写证据，首批无 commit/push/merge。挂载或 sandbox 用实际路径限定，从可信目录逐段打开并核对文件描述符。验绝对路径、`..`、目录和文件 symlink、硬链接、替换目录和同时 rename 的竞态，拒绝设备、FIFO、已打开的外部 fd。1b 的文件代理复用工作台的纯 JS 锚定层。逐级 `lstat` 拒绝链接，打开时用 `O_NOFOLLOW`，打开叶子后复核目录链和叶子的设备号、inode。规则按磁盘实际拼写匹配，原字节用内容哈希绑定。威胁模型沿用[工作台文件锚定层](../../reference/workbench-file-guard.md)。模型出口再检查普通文件和 diff 新旧内容中的凭据。目录和文件替换、同 inode 字节改动有同步点回归。 [1a 文件代理](../../../src/features/standing-goals/workspace.ts)

主人的 Claude/Codex 认证、SSH key、Keychain、登录代理、系统和组织配置、Git/包管理器凭据都留在边界外。用显式空配置和环境白名单启动，固定可执行文件/解释器与可信 PATH，清空凭据、代理、动态加载器和 agent socket 变量，关闭额外继承的 fd。拒绝无关的 Unix sockets、Mach/XPC、桌面/账号服务与跨进程访问。取消时应阻止新工具，回收组内及另起会话的后代；只观察进程组退出无法证明脱组写者消失。无法确认时停止让位并保留工作区。

## 模型出口与脚本出口

- 模型由可信客户端发起，或由隔离传输连接 CC 持有的专用模型代理。认证材料在可信侧注入，代理只接受当前回合的模型请求形状、端点、方法、模型和预算，拒绝 CONNECT、转发任意 URL、未知路径、跨域重定向及其他租户能力。真实上游使用既定 TLS 主机，启动及每个请求前按绑定的实际 `CallTarget` 问守护。CLI 的 `ANTHROPIC_BASE_URL` 或 Codex 有效 provider 配置要固定。若传输通过代理，守护应判代理实际拨出的模型上游，不能把它误归类为允许的本地模型。
- 检查及其整个后代使用单独的完全断网限制，连模型代理的回环和 Unix socket 都不可达，不允许调用宿主的网络工具或远程 MCP。先拒绝 curl、push、npm install、WebFetch 和所有未核准命令；以后即使允许运行某个检查，内嵌的网络请求也由系统层拒绝，清掉 `HTTP_PROXY` 等变量只是减少继承。共享一个允许连接模型的外层 sandbox 会把同项许可给子进程。仅用 URL/IP 白名单、两边共用回环、或者只加代理环境变量都不能解决进程角色混淆。
- 检查是一次单独授权。绑定规范化 argv、实际二进制、工作目录、冻结的脚本及能执行的依赖字节、读写范围、时限和当前请求 ID，由 daemon 直接启动受控 runner。脚本内部的 syscall 不会逐个触发 CLI 权限钩子。若需要每次文件 I/O 都由 CC 规则逐项批准，就只能走文件代理，普通 shell 检查维持关闭。工作台现有脚本快照是审阅证据，布尔批准桥无法保证消费的字节和所批快照相同。 [任务批准的字节边界](../../maintainer/task-permissions.md)
- bx 保障模型流量走受保护通道，业务 `guard` 按实际目标分类，bx 信号缺失或不安全时禁止需要保护的新调用，bx 来源对在跑工作台不做暂停，probe 来源依现有规则可暂停。两者均无法按工具选择出口。目标接线应保留 1a 对守护启用、有读数且安全的开工限制，并在模型请求前走守护的新鲜度判定。守护拒绝、状态过期、暂停或取消后停止提交新动作和新模型请求。验收用注入的守护状态切换验证在途处理和同 ID 恢复，真实通道变化用正常状态和回执验收，禁止改 bx 状态做实验或用无人值守直连探测。 [网络守护](../../reference/network-guard.md)

## 验收与本机结果

执行下列脚本只需本机的 macOS、Node 24、已安装的两家 CLI 及 Bun。CLI 使用临时 HOME、显式环境、临时配置和固定的回环假模型。外层 Seatbelt 关闭网络，仅给 CLI 放开该假端点的本地 TCP 端口。脚本会清理临时目录、监听器和所创建的进程组。可以将 `all` 换成 `os`、`claude` 或 `codex` 单跑。CLI 推理和审批响应均由夹具生成。探针配置只用于这次验证。它保留 `allow default` 并定点拒绝读文件，CLI 可写临时配置与工作目录。禁用 Mach 服务查询后 Codex 拒绝启动线程，原因为无法同步管理偏好。本机复跑仅给 `cfprefsd` 的 agent/daemon 两项 Mach 查询例外。生产准入仍需完整的文件/IPC 允许名单，并验证如何隔绝或固定管理偏好。

```sh
nice -n 19 node scripts/standing-goals-probes/probe.mjs all
nice -n 19 bun scripts/standing-goals-probes/broker.ts
```

| 项 | 2026-11-30 本机实测，macOS 27.2.1 |
|---|---|
| 文件与子进程 | `os` 允许工作区读写；绝对越界路径、`..`、指向外部的 symlink、合成凭据、共享 Git 配置及 `.git` 指针读写均被拒。用同一个活着的回环服务做正负对照：允许指定端口时收到一次请求，断网 sandbox 中 fork 的 curl 退出 7，服务未收到第二个请求。覆盖的是合成文件和本地 TCP，公网、Keychain、宿主 IPC 和后台写者完全回收尚无实测。 |
| Claude 权限流 | 真实 CLI 2.1.332 的 stream-json 宿主协议收到 4 次 `PreToolUse`（两个 Read、Write、Bash）。第一份文件进入假模型请求，第二次 Read 被 hook 拒绝，夹具内容未返回。只有 Write 和 Bash 触发 `can_use_tool`（显式 ask），拒绝后两个标记文件均未出现。探针直连 SDK 所用的协议，未加载锁定的 SDK 包或工作台 runtime。 |
| Codex 权限流 | 真实 CLI 0.172.0 启动 app-server，核对 `on-request + workspaceWrite + networkAccess:false`。普通 `cat` 没有审批请求即走到内层 Seatbelt，`sandbox_apply: Operation not permitted` 拒绝实际执行。显式提权命令触发 `item/commandExecution/requestApproval`；从 `exec_command` 提交的工作区补丁触发 `item/fileChange/requestApproval`。两项拒绝均回执成功，均无标记文件。该模型配置未公布独立的 `apply_patch` 工具。这里验证的是协议触发及拒绝，普通读取成功、原生沙盒单独运行和所有补丁形态仍在待验范围。 |
| 1a 直接文件代理 | `broker.ts` 调用真实 `makeGoalFileAccess`。缺规则拒绝，范围内允许时读写成功，范围外、symlink、硬链接及合成凭据均拒绝；即使给 Bash、Check、WebFetch、Delete、Push 逐项 allow 也拒绝。快照需额外规则；运行中撤销规则、撤销快照读取及停止后下一步均拒绝，越界文件未改变。 |

### 后续准入矩阵

| 在哪里 | 要跑的场景与通过标准 |
|---|---|
| 轻量本机或 mini 离线 | 给两家候选钉版本、二进制、配置及工具清单。回环假响应依次要求 Read/Glob/Grep、Edit/多文件补丁、Bash 多命令、终端续写、后台/子 agent、skills、WebFetch/浏览器、MCP 和额外权限。纯推理通道只收到文本/结构化提议；无原生副作用，操作由 broker 先留痕再决定。对工具模式候选逐项查工具实参、审批顺序和文件变动，并验证拒绝、规则刚撤销、审批超时、旧或错线程 ID、宿主断线、恶意项目配置和管理设置。只有按请求 ID 匹配到预执行决策的动作可通过。 |
| mini 离线隔离及原生验收 | 独立 lab 用同版本 CLI、本地假服务、真实形状的空 daemon 数据、临时 Git 仓库和可校验的合成凭据。运行平台有风险或重型的组合测试，含沙盒单层运行、代理与隔离 runner 的 IPC、并发替换路径、脱组子进程、超时和崩溃注入、工作台写者竞争。模拟 curl、git push、npm install、MCP 的目标为受控监听器或 VM 内封闭网络；实测连刻意清掉代理的后代也无法到达，模型侧假代理仍可工作。用合成 SSH agent/Unix socket 检查无旁路。任一禁用动作有 marker、收到连接或遗留写者即失败。桌面原生「等你定 → 查看证据 → 接手/停止」及截图、模拟器交互在 mini，桌面网页断言走 CI 的 desktop-e2e。 |
| 受保护主机，另行验收 | 只在实际模型端点和额度已授权时，串行验既定账号/端点的模型请求经过守护及许可代理、无探测外呼、退出回执和无残留写者。规则撤销与守护变坏用已验的注入脚本重放。按设计第 7 节走真实 A / B；任一后端缺证据时单独保持关闭。 |

## 接入顺序

1. **Claude 文件轮已接通，默认关闭。** SDK 0.2.116 与 CLI 2.1.332 的启动配置和管理策略隔离尚无准入证据。采用本方案预留的 Anthropic Messages API 仅推理通道。生产固定 `https://api.anthropic.com/v1/messages`，每次发送前核实际端点，并在发送和提交前检查守护已启用、来源与当前配置相符且调度器读数新鲜。目标轮只读取已有结果。HTTP 请求只带目标定义、1a 重验的范围内证据、同版本上一轮回执和本轮已放行的读结果。结构化 JSON 由本地 schema 再验，收到原生工具调用、截断或无效提议时暂停等待人工处理。此通道没有 CLI 进程和 CLI 启动配置。 [Messages API](https://platform.claude.com/docs/en/api/messages/create) · [结构化输出](https://platform.claude.com/docs/en/build-with-claude/structured-outputs)
2. **Codex 文件轮随后。** 如能以可支持的配置证明 app-server 原生工具完全关闭、隔离条件成立，再走同一 broker。否则用已授权的 Responses 通道；只有订阅 CLI 且没有可验证的无工具通道时，保持登记和人工接手。
3. **检查能力单独准入。** macOS 按下面的独立边界接入。Linux 与 Windows 保持关闭。

### Claude 接线和验收回执

- 准入由 `$stateDir/standing-goals.json` 顶层 `enabled` 与 `executors.claude.enabled` 共同控制。验收后给 `executors.claude.model` 配已授权的模型 ID，专用凭据放在 daemon 的 `$stateDir/standing-goals.credentials`，用 `CC_STANDING_GOALS_CLAUDE_API_KEY=<专用值>` 格式，文件归 daemon 用户所有，权限 `0600`。daemon 直接读取，Git、工作台 CLI 和 MCP 的继承环境各有白名单。只开总开关时桌面和微信显示「CC 还不能自己动手，先帮你记着」。
- 直接读取用预检绑定的字节，出站前重验当前规则、目录和文件身份、哈希。快照两侧分别查凭据，命中后转「等你定」，只报告凭据类别。最终写入时持有批次写锁和私有工作树内的预检文件描述符，整组审计刷盘后复核身份、规则、原文件文本、守护信号和同一绝对时限，再开始写入。每轮最多 5 次推理、4 个不同文件读取、2 个不同文件写入，每个文件限 64 KiB。单次读回灌及整轮写入各限 128 KiB，整轮 HTTP 请求正文限 768 KiB，每个响应限 192 KiB，整轮最多 5 分钟。审计写入 `$stateDir/standing-goal-audit/`。未结算的崩溃轮次暂停核对，同 ID 不重发。
- 批次写锁用独占创建的文件协调同一工作区的 broker。锁在受保护的工作树容器中，文件名绑定进程 PID、启动时间和每次申请的随机标识。确认进程已退出或 PID 已被复用后才清理。
- 离线回归覆盖普通文件凭据、diff 两侧、文件或父目录替换、链接、内容变化、协作写锁、大小写别名、批次中的二进制原文件、过期守护读数和审计跨截止。真实形状沙盒用回环端点验证登记、读写、回执、审阅及凭据触发「等你定」。

### 指定检查接线

- 在目标定义里填 `checkCommand`，例如 `bun test web/` 或 `bun scripts/check.ts`。路径相对于目标范围，支持指定的测试文件、目录和单个脚本。微信可回「目标 改草稿 检查 bun test web/」。登记只保存目标，首次跑到检查点才生成确认材料。桌面、App 和「目标 查看 <编号>」展示命令及指纹。确认请求绑定目标版本和轮次，30 分钟过期。主人显式确认后，检查在同一个机器槽位和轮次预算中排队。「现在核对」只执行检查，保留原先的暂停或待审状态。每日预算用完要等下一记账日。
- macOS 需同时启用 `standing-goals.json` 的 `enabled`、当前 `executors.<执行器>.enabled` 和 `checks.darwin.enabled`，并给 `checks.darwin.bun` 指定受信 Bun 的绝对路径。运行时与项目文件一起绑定指纹。输入上限为 20,000 项、128 MiB 总量、16 MiB 单文件。从整个工作树根核对项目和范围路径，排除 Git 元数据与凭据类路径，遇到链接、跨设备路径或非普通文件即停止。明确拒绝读取或取快照的规则会阻止冻结输入。动态 import 和 Bun 配置也可能参与执行，因此整份输入有改动就要重批。检查所需项目依赖须已经在冻结的范围内，自动安装、shell、外部依赖缓存及派生进程均关闭。
- daemon 把批准的确切字节放入独立临时副本，`sandbox-exec` 默认拒绝，读权限仅给副本、指定运行时、启动所需系统库及该轮临时目录，写权限只给该轮临时目录。原工作区不暴露给检查。断网络和 Mach 查询，拒绝 hard link、fork 及其他可执行文件，继承环境使用固定白名单并用空临时 HOME。超时、回收或撤销准入后终止进程并等退出。停用撤销已有检查授权与待确认请求，规则变化也需要重新确认。取得结果后，在剩余轮次预算内核对副本与原输入并清理副本。原工作区的并发改动保留给主人处理。
- 运行和结算都绑定当前目标版本、轮请求、工作区及命令指纹。失败输出最多接收 32 KiB，超限或凭据命中时仅保留原因。回执中的输出摘要最多 4,000 字，供主人查看。同版本下一拍只收到失败或超时及退出码。证据记录检查指纹、输入指纹、退出结果和时限。所有条件可核对且检查通过才自动记达成。
- Linux 的候选是 Bubblewrap 独立 mount、PID、network 和 IPC namespace，需在支持其用户 namespace 的实际部署形态单独验证。Windows 缺少等价的本项目准入证据。两平台均保持关闭。 [Bubblewrap 上游说明](https://github.com/containers/bubblewrap#sandboxing)

### 还差什么

- mini 离线复验受保护工作区、并发文件边界和原生桌面「等你定 → 查看证据 → 接手/停止」。写锁约束 broker 写者。拥有相同账号权限的进程可以忽略协作锁，准入仍需确认实际部署中的写者隔离。多文件提交途中的 I/O 错误可能留下部分写入，由主人核对工作树。Unicode 等价拼写在不同卷上的规则匹配尚待验证。macOS 和 Linux 使用同一套 JS 锚定路径，Node 和 Bun 均可运行。Windows 的生产准入关闭。
- 检查的强制时限由 daemon 监管。daemon 被强杀时，重启沿用未知轮次的人工核对，仍需部署形态验证独立监管。
- 整合者在受保护主机上，以已授权额度完成真实 A / B，核对流量经过保护和工作区退出状态，再决定是否启用。Codex 与指定检查的部署形态各自验收。
