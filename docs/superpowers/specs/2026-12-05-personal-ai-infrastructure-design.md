# Tendhearth CC — 个人 AI 基础设施（Personal AI Infrastructure）架构规格书

> 日期：2026-12-05（更新于 2026-12-06）· 基线：`origin/dev` (`8d38f60c4`) · 状态：Wave 1–5 已完成，并通过一轮对抗式安全 / 分布式评审加固（全量单测 / 49 项 Repo Guard / 核心 E2E / Relay / 桌面单测 / depcheck / Typecheck 通过）
>
> 本文衔接 [Tendhearth 账号设计稿](2026-11-28-tendhearth-account-design.md)（`account.tendhearth.com` 解决「名片与通讯录」）与 [持续目标设计稿](2026-11-30-standing-goals-design.md)（`standing-goals` 解决后台持续推进），补齐最后两块基础设施拼图：**① 个人记忆与主权资产加密容灾 + 24h 主备 Hub 防脑裂**；**② 乙 v3 跨设备断线自治算力网（零 VPN 门槛）**。

---

## 1. 核心定位与设计边界

1. **Tendhearth CC 是唯一核心产品，个人记忆与任务状态是最高主权资产**：模型、订阅账号、CLI、单台机器与网络服务均可随时替换；个人记忆、技能、项目历史和任务状态永远由用户自己掌控。
2. **零外部网络强绑定（BX / Tailscale 一律可选，不强求）**：
   - 普通用户无需安装 Tailscale、无需自建代理、无需公网 IP：所有跨设备互联默认复用 CC 现有的 `@wechat-cc/protocol` v2 端到端加密通道经盲转中继（`relay.tendhearth.com`）通信，中继只见密文。
   - 技术用户若本机已具备 LAN / Tailscale 东西向内网，或已通过 BX / 其它方案固定出口，系统自动探测直连快车道，CC 内核不强依赖任何第三方网络产品。
3. **「人的日用终端」与「AI 的常驻算力舱」物理分离**：
   - 不在随时合盖休眠、切 Wi-Fi、混杂日常浏览器的笔记本内核里硬扛 24h 高风控 Agent；
   - 账号与固定出口绑定为不可拆分的 **`CredentialSeat`（座位）**，任务可跨机器沿 Git 检查点迁移，账号凭证绝不跨出口裸奔。
4. **单机默认行为 100% 兼容**：单台电脑的普通用户继续默认 `Hub + InProcessHand` 合一运行，零额外配置、零概念负担。

---

## 2. 总体拓扑（Hub-and-Spoke + 三维正交网络）

```text
           [ 手机微信 · Tendhearth CC 原生 App · 桌面端 · 网页 ]
                                    │
          ┌─────────────────────────┴─────────────────────────┐
          ▼ (默认：零安装 E2E 盲转中继)                          ▼ (可选：LAN / Tailscale 直连)
    [ relay.tendhearth.com ]                          [ 局域网 / Tailscale 100.x ]
    (CF Durable Object Room · 世代号仲裁)
          └─────────────────────────┬─────────────────────────┘
                                    ▼
       ╔═════════════════════════════════════════════════════════╗
       ║       CC Hub（单主 + 温备，共享集群身份 + Epoch 租约）     ║
       ║  · 个人资产加密热备 (Sovereign Continuity Bundle)        ║
       ║  · 分级接管 (App 90s 快切 / 微信 20min 或确认慢切)       ║
       ║  · 意图路由 / Matters / Standing Goals / authorize()     ║
       ╚════════════════════════════╤════════════════════════════╝
                                    │ (乙 v3：E2E 中继流 / 直连 WS · 本地 Outbox)
           ┌────────────────────────┼────────────────────────┐
           ▼                        ▼                        ▼
   [ Hand: 海外 Linux VPS ]  [ Hand: 家里 Mac mini ]  [ Hand: 本地 GPU / 第二台电脑 ]
   · tags: linux,claude,codex · tags: macos,xcode,ios  · tags: gpu,local-llm
   · 原生纯净海外 IP           · 挂载 devicekit MCP      · 隐私模型本地推理
```

---

## 3. 子系统一：个人主权资产加密包（Sovereign Continuity Bundle）

弥补 2026-11-28 账号设计稿留下的「电脑丢了/挂了无法恢复」缺口，基于现有 `src/lib/backup.ts`（`VACUUM INTO` 热快照）构建可安全离开本机的端到端加密包。

### 3.1 资产分类规则（`src/domain/continuity-policy.ts`）
- **纳入导出**：
  - `wechat-cc.db`（主库：对话、记忆表、事项、事实、定时任务）与 `knowledge/graph.db`（经 `VACUUM INTO` 在线一致性快照）；
  - `memory/` 与 `memory-archive/`；
  - `CONFIG_JSON_ALLOWLIST` 业务配置（`agent-config.json` 进包前经 `redactAgentConfigForBackup` 剥掉 `continuity_sync.target.secretAccessKey`——普通 `backup create` 的明文 tar.gz 与加密包都不带 R2/S3 secret；普通恢复到同一目标（endpoint + bucket + accessKeyId 一致）时自动沿用本机原 secret，延续恢复本就保留本机 `continuity_sync`）；
  - `skills/`（主权技能库，Wave 3 起）；
  - **可选集群连续性切片（`includeClusterIdentity: true`）**：`relay-identity.json`、`settings-devices.json`（仅在 AEAD 加密包内显式启用，用于备 Hub 无缝承接已配对手机，免重扫码）。
- **永久禁止导出（`NEVER_EXPORT_FILES`）**：
  - `daemon.env`（宿主机绑定的模型 API Key / Seat 凭据——防止误迁到异地出口触发封号）；
  - `internal-api-info.json`（本机回环令牌）、`daemon.lock`、可重建的 `knowledge/semantic.db` 与 `plugin-data/`。

### 3.2 加密封装与防回滚（`src/adapters/continuity/sealed-bundle.ts`）
- **密钥派生**：由用户 32 字节主同步密钥 + 随机 32 字节 Salt 经 `HKDF-SHA256(..., "tendhearth/continuity/v1/seal")` 派生 32 字节 AES-256-GCM 密钥。
- **AAD 绑定**：规范化 JSON 头 `{ v: 1, clusterId, epoch, createdAt, includesClusterIdentity }` 作为 GCM Additional Authenticated Data——篡改 `epoch` 或 `clusterId` 直接鉴权失败。
- **单调世代水位线（`continuity-epoch.json`）**：恢复前强校验 `incomingEpoch >= currentEpoch`（除非显式 `force: true`），阻止旧快照覆盖新状态；恢复前先做 `daemonRunning` 拒绝检查并保留 `restore-undo-*` 可逆备份。

---

## 4. 子系统二：24h 主备 `CC Hub` 世代防脑裂与分级接管

利用现有 `apps/relay/src/room.ts`（Cloudflare Durable Object `Room`）作为全球单线程强一致的轻量仲裁点，零外部数据库依赖。

### 4.1 中继世代登录协议（`packages/protocol/src/relay.ts` + `apps/relay/src/room.ts`）
- **完全向后兼容**：现有单机 daemon 不传 `epoch` 时，签名原文仍为 `wechat-cc/relay/v2/login:<challenge>:<daemonId>`，在未启用主备（`hub_epoch === 0`）的房间内行为逐字节不变。
- **启用主备后**：
  - 签名绑定世代与角色：`wechat-cc/relay/v2/login-epoch:<challenge>:<daemonId>:<epoch>:<hubRole>`（`hubRole: 'primary' | 'standby'`）；
  - **`primary` 登录**：若 `epoch < storedEpoch`，房间直接拒绝并返回 `{ error: 'epoch_stale' }`（关闭码 `4009`），**不踢掉当前主节点**；若 `epoch >= storedEpoch`，持久化新 `hub_epoch` 并成为唯一活跃主节点，向所有在线 `standby` 推送 `{ primary_status: { online: true, epoch } }`。
  - **`standby` 登录**：不抢占活跃主节点、不接管手机流；当活跃主节点断线且无其它主节点在线时，房间向 `standby` 推送 `{ primary_offline: { epoch, at } }`。

### 4.2 Hub 侧分级接管协调器（`src/app/hub-failover.ts`）
- **防脑裂自封（Fencing）**：任何 `primary` 收到 `epoch_stale` 立即切入 `fenced` 状态并调用 `stopPrimaryDuties()`（立刻停止微信轮询、定时任务与状态写入）。
- **分级接管策略（`decideGradedFailover`）**：
  - **CC App / 网页 / 任务调度**：主节点持续失联 **≥ 90 秒**，备机自动拉取最新加密快照恢复并以 `epoch + 1` 接管（零第三方封号风险，手机无感重连）。
  - **微信 `ilink` 通道**：主节点持续失联 **≥ 20 分钟** 或**收到主人在 App 内的显式确认**才在备机拉起，避免家庭宽带半夜 PPPoE 重拨 2 分钟引发微信账号跨国瞬移风控。

---

## 5. 子系统三：乙 v3（Durable `Hub ↔ Hand` 算力网）

将现有 `src/app/yi-hub.ts` / `yi-hand.ts` 从「断网即失败的裸 WS RPC」升级为断线自治、能力路由、零 VPN 门槛的跨机执行网。

1. **断线宽限期与 Outbox 重放（`yi-hub.ts` / `yi-hand.ts` / `adapters/yi-outbox/`）**：
   - `createYiHub({ reconnectGraceMs })`（默认 `0` 保持老测试兼容；生产配置 `120_000ms`）：Hand 断线后进入宽限期而非立即判 `hand_offline`。
   - Hand 按 `taskId` 幂等去重，将已完结未确认结果持久化到 `<stateDir>/yi-hand-outbox.json`（走 `writeJsonAtomic`）；重连握手携带 `inFlightTaskIds` 与 `completedOutbox`，Hub 收到后直接结算或延长租约并回发 `task/ack`。
2. **流式进度回传（Wave 5B 落地）**：Hand 在执行中经 `task/progress` 持续上报 `step / diff / artifact / approval_needed`；委派执行经 `makeDelegateProgressTap` 把 `AgentEvent` 流压成短摘要（工具只报名字、绝不带参数/路径；≤ 160 字；500ms 节流，换工具时立即报），Hub 只接受**拥有该任务**的 Hand 上报的进度，存入 50 条环形缓冲（`recentProgress`，单条摘要 ≤ 1000 字）。
3. **能力标签与 `CredentialSeat` 出口绑定路由（`src/domain/yi-routing.ts`）**：
   - 按 `requiredCapabilities`（如 `['macos', 'xcode', 'devicekit-ios']`）筛选可用 Hand；
   - 每个 `seatId` 严锁在所属 Hand 及其固定出口；遇到 `auth_error / rate_limited / quota_exceeded` 时对该 Seat 触发冷却，自动切换到同一任务分支上的备用健康 Seat，绝不把原账号挪去异地出口重试。
4. **传输无关 + 零 VPN 穿透（`src/daemon/yi-stream-transport.ts`）**：
   - 抽象双工帧流 `YiFrameStream`：优先探测直连（LAN / Tailscale WS），不可达时自动经 `@wechat-cc/protocol` v2 加密中继流连接，对普通用户零网络配置要求。
   - **直连 rendezvous 鉴权（评审加固）**：`yi_hub_listen` 的 `verify` 经 `verifyYiHandToken` 同时接受 A2A bearer 与 `yi_hands` 里的中继邀请凭据（每次现读 `agent-config.json`、常量时间比较）——`hand relay-invite --direct …` 的手先走直连不再被拒后卡死在直连重试。
5. **撤销即时生效（评审加固）**：吊销 / 换令牌后，Hub 在**每一次发帧之前**（中继流 `tunnel-client` 与直连 `yi-ws-server` 两条路）与每一次收帧时都重新核对凭据；不在册即关流、不再把新任务提示词封进旧流（手的保活 ping 由中继边缘直接回、到不了 Hub，只靠收帧核对会让闲着的已撤销手继续收到任务）。

---

## 6. 渐进式用户路径与演进路线

| 阶段 | 面向用户 | 运行形态 | 依赖外部网络 |
|---|---|---|---|
| Tier 0 | 纯手机普通用户 | 单租户托管沙盒（内置 CC） | 无 |
| Tier 1 | 单电脑普通用户（当前默认） | `Hub + InProcessHand` 单机合一 + 盲转中继 | 无 |
| Tier 2 | 多设备进阶用户 | 家里第二台电脑扫码作为 `Hand` 经中继加入 | 无 |
| Tier 3 | 技术用户 / 极客集群 | 主备 Hub + 国内外 VPS/Mini/GPU + 可选 Tailscale/BX | 可选加速 |

- **Wave 1（已完成）**：Sovereign Continuity Bundle + Relay `Room` Epoch Fencing + `hub-failover` 协调器 + 乙 v3 断线自治/能力座位路由/双工中继传输层 + 全套单测与守卫回归。
- **Wave 2（已完成）**：
  - 远端同步适配器（本地/NAS 目录 + 纯 SigV4 Cloudflare R2/S3）与 `continuity` 定时同步模块（`src/features/continuity/`）；
  - CLI 加密命令：`wechat-cc backup keygen | seal | inspect | unseal`；
  - `tunnel-client` 接通 Epoch 登录自封与零 VPN `client: 'yi-hand'` V2 E2E 多路复用，`yi-relay-client` 实现直连优先 + 中继自动回落；
  - `hub-ha` 主备平台模块接入 `daemon-modules.ts` / `wire-phone.ts` / `wire-yi.ts`，并通过 `pai-cluster.e2e.test.ts` 全链路闭环验证。
- **Wave 3（已完成）**：
  - **零 VPN Hand 一键配对与路由委托**：`wcc-hand://v1#...` URI 编解码（`src/lib/yi-hand-uri.ts`）、`wechat-cc hand relay-invite | relay-join | revoke` CLI；对话路由 `delegateToHand` 直接支持按中文别名（`让海外机...`）与按能力标签（`cap:overseas-coding` → `dispatchByCapability` + `CredentialSeat` 故障切换）派活，无需启用 A2A HTTP 端口；
  - **Hub HA 纪元持久化与 `cluster` CLI**：`<stateDir>/hub-ha-state.json`（`src/lib/hub-ha-state.ts` + `src/daemon/hub-ha/index.ts`）确保备机接管后重启仍为主机、被封旧主机重启后保持 `fenced`（损坏文件 fail-closed）；新增 `wechat-cc cluster status | setup-primary | setup-standby | reset-fenced`；
  - **个人主权技能库（Sovereign Skills Vault）**：`<stateDir>/skills/<slug>/` 规范库（`src/domain/skills-manifest.ts` + `src/adapters/skills-vault/fs-skills-vault.ts`），导入时自动清洗厂商锁定元数据（`accountUuid`/`@synced`）并拒绝密钥与符号链接，已纳入 `backup.ts` `DIR_COPIES` 随 Continuity Bundle 自动跨 Hub 同步；`wechat-cc skills list | import | sync | remove` 安全投射到 `~/.agents/skills`、`~/.claude/skills`（带 `.wcc-managed-skill.json` 标记，永不覆盖用户手工技能）。
- **Wave 3.5（生产加固已完成）**：
  - **预启动暂存恢复与 WAL 隔离**：备机在 T+90s 接管时经 `stageLatestForPromotion` 严格校验并暂存快照，触发 `requestRestart('hub-ha-promote')` 优雅重启，在 `openFoundation` 打开 `wechat-cc.db` 之前执行 `applyPendingContinuityRestore`（清理旧 `-wal/-shm`、保留本机专属 `hub_ha`/`continuity_sync`/`yi_brain`/`yi_hub_listen` 配置、同步 `accounts/<botId>/{account.json,token,sync_buf}` 并标记 `.multidevice`）；
  - **微信面主备闸门与无账号纯 Hand 启动**：`hub-ha-state.json` 跨重启保留 `appPromoted` 与 `primaryOfflineAt`（20 分钟微信宽限期重启不丢失），`polling` 按 `shouldHoldWechatAtStartup()` 在备机/fenced/宽限期暂缓开拉，`stopPrimaryDuties` 立即停轮询，`promoteWechatSurface` 经 `polling.reconcile()` 启动拉取；纯 `yi_brain` 算力机与空白备机允许无微信账号启动；
  - **真实执行器席位切换与 512 KiB 中继安全**：`continuity` 绑定 `hubHa.state().epoch`；`hand relay-invite` 自动开启 `remote_tunnel: true`；`classifyYiErrorReason` 识别真实 `"rate_limited: ..."` / `"unknown_peer: ..."` 等错误并支持多 Provider 席位路由；`YiHand` 响应按 UTF-8 字节截断并通过 `helloFrame` + `outbox/flush` 分批排空，永不触发中继 `frame_too_large`。
- **Wave 4A（macOS 静默算力手 + `/set` 图形化多机容灾面板，已完成）**：
  - **macOS 共享机无感静默手**：新增 `src/lib/macos-quiet.ts` 与 `wechat-cc hand quiet-macos [--apply]` / `hand relay-join --quiet`，一键关闭 macOS `CrashReporter` 的 `[Ignore / Report...]` 弹窗（`DialogType=none`）、启动时经 `/usr/sbin/taskpolicy -b` 切入 Darwin Background QoS 不卡前台用户、并在委派子进程中注入 `QUIET_SUBPROCESS_ENV`（`CI=1`、`GIT_TERMINAL_PROMPT=0`、`SSH_ASKPASS=/usr/bin/false` 等）；
  - **`/set` 设置面板与连接卡可视化**：`GET /set/api/state` 与 `POST /set/api/apply` 接入「多机协同与容灾」卡片（主备状态、加密快照时间与一键备份、已配对算力手列表与零 VPN 一键生成 `wcc-hand://` 口令，以及主脑离线时手机远程一键「立即接管微信收发」）；`GET /v1/connections` 的 `computers` 同步展示已配对中继手在线状态。
- **Wave 5（R2/S3 一键集群、实时进度、多机桌面 UI，已完成）**：
  - **5A · `cluster` CLI 补齐 R2/S3 与运维三件套**（`src/cli/commands/cluster.ts`）：
    - `setup-primary` / `setup-standby` 新增 `--s3-endpoint`（只许 `https://`，`http://` 仅限 localhost MinIO；拒绝 userinfo / query / fragment）、`--s3-bucket`、`--s3-region`（缺省 `auto`，适配 Cloudflare R2）、`--s3-prefix`、`--s3-creds-file <json>`；**secret 不收命令行参数**（`ps` 可见 argv），只从凭据文件或 `CONTINUITY_S3_ACCESS_KEY_ID` / `CONTINUITY_S3_SECRET_ACCESS_KEY`（回落 `AWS_*`）读取；所有输出（含 `--json`、错误原文）经 `redactContinuityTarget` / `scrubSecret` 把 secret 显示为 `***`；
    - `cluster sync-now [--epoch n]`：立即封包推送，**只有主机（或未配 hub_ha 的单机）能推**，备机 / fenced 一律拒绝，防止旧状态覆盖集群最新快照；
    - `cluster pull-latest [--force]`：daemon 运行中拒绝；拉取最新包后先校验 clusterId / epoch 与指针一致、拒绝纪元回退（`--force` 才允许），保留本机 `hub_ha` / `continuity_sync` 等机器专属配置；
    - `cluster doctor [--probe] [--json]`：只读体检 `agent-config` schema、`hub-ha-state.json`、延续纪元、`continuity.key`（存在、32 字节、POSIX `0600`）、中继 + `remote_tunnel`、技能库、macOS 静音；`--probe` 再只读拉取同步目标的最新指针，报告最新 epoch 与是否落后本机。
  - **5B · 实时 `task/progress`**：Hand 侧 `wire-yi` 的 `onExec` 声明第二个参数以接收 `YiExecContext`，把委派过程经 `emitProgress` 直播回 Hub（直连 WS 与 E2E 中继同样适用）；Hub `recentProgress(handId?, limit?)` 新到在前。
  - **5C · 桌面多电脑与 `/set` 技能库**：桌面 `now-connections.js` 的 `computerRows` 在多于一台时把「家里的电脑」排第一、配对的 `hand:<id>` 标「算力电脑」并各带在线点（离线快照时只说「上次所知」）；`/v1/connections` 的 `extraComputers` 只投影 `id / label / online / since / version` 五个字段。`/set`「多机协同与容灾」新增**主权技能库**（只列 slug / 名字 / 文件数，不带正文）与「同步到本机 CLI」（`sync_skills_vault`，铺到 `~/.agents/skills` 与 `~/.claude/skills`，realpath 防软链绕回库本身，不覆盖无 `.wcc-managed-skill.json` 标记的目录，只回错误码不回本机路径），以及「远程手最近几步」（最近 10 条进度）。`mint_hand_invite` / `revoke_relay_hand` / `sync_skills_vault` 三个操作经隧道（`_via=tunnel`）一律 `lan_only`。
  - **对抗式评审加固（2026-12-06）**：① R2/S3 secret 不再进入任何备份 / 延续包；② 直连 rendezvous 认 `yi_hands` 凭据，`relay-invite --direct` 的手不再卡死；③ 已吊销 / 换令牌的手在 Hub 发帧前即被切断（中继流与直连两条路），不会再收到新任务提示词。均附回归测试。
- **Wave 6（真机演练）**：在常驻主 Hub + 异地备 Hub（R2）/ 算力手 + 静默 macOS 编译机上按一键 CLI 落地验收（`cluster doctor --probe` 作为验收入口）。

---

## 7. 一键 CLI 操作流（推荐，无需手写 JSON）

### 7.1 主/备 Hub 初始化与状态检查
```bash
# 主 Hub（例如家里常驻 Mac mini）
wechat-cc cluster setup-primary --cluster my-cc-cluster --sync-dir /mnt/nas/cc-continuity

# 备 Hub（例如海外 VPS，将主 Hub 的 continuity.key 安全拷贝过去）
wechat-cc cluster setup-standby --cluster my-cc-cluster --key-file /path/to/continuity.key --sync-dir /path/to/sync

# 用 Cloudflare R2 / S3 作同步目标（secret 只从凭据文件或环境变量读，绝不走命令行参数）
export CONTINUITY_S3_ACCESS_KEY_ID=...  CONTINUITY_S3_SECRET_ACCESS_KEY=...
wechat-cc cluster setup-primary --cluster my-cc-cluster \
  --s3-endpoint https://<account>.r2.cloudflarestorage.com --s3-bucket cc-continuity --s3-prefix tendhearth
wechat-cc cluster setup-standby --cluster my-cc-cluster --key-file /path/to/continuity.key \
  --s3-endpoint https://<account>.r2.cloudflarestorage.com --s3-bucket cc-continuity --s3-creds-file ~/r2-creds.json

# 查看集群状态（自动隐藏 S3 密钥） / 解除被封旧主机状态
wechat-cc cluster status
wechat-cc cluster reset-fenced --role standby

# 运维三件套（Wave 5A）
wechat-cc cluster sync-now                 # 主机立即封包推送（备机 / fenced 拒绝）
wechat-cc cluster pull-latest              # 新电脑 / 手动接管：先停 daemon，拒绝纪元回退（--force 才允许）
wechat-cc cluster doctor --probe --json    # 只读体检 + 摸一下同步目标的最新 epoch
```

### 7.2 零 VPN 算力节点（Hand）配对与撤销
```bash
# 在主 Hub 生成一次性邀请链接（无需 BX / Tailscale / 公网端口）
wechat-cc hand relay-invite --id vps-overseas --name 海外机

# 在远端 VPS 上粘贴邀请链接加入，声明能力与账号座位
wechat-cc hand relay-join "wcc-hand://v1#..." \
  --capabilities linux,overseas-coding \
  --seat vps-claude:claude:vps-us-1 \
  --seat vps-codex:codex:vps-us-1

# 查看 / 吊销
wechat-cc hand list
wechat-cc hand revoke vps-overseas
```

### 7.3 主权技能库（跨厂商、跨 Hub 自动随 Continuity Bundle 同步）
```bash
wechat-cc skills import ~/.claude/skills/my-skill   # 自动剥离 accountUuid/@synced，拒绝 .env/*.key
wechat-cc skills sync --claude --codex               # 安全投射到各 Harness（绝不覆盖未托管技能）
wechat-cc skills list
```

### 7.4 加密 Continuity Bundle 手动工具
```bash
wechat-cc backup keygen
wechat-cc backup seal --cluster my-cc-cluster --epoch 1 --out ./epoch-1.wcc-bundle
wechat-cc backup inspect ./epoch-1.wcc-bundle
wechat-cc backup unseal ./epoch-1.wcc-bundle
```

### 7.5 macOS 共享机静默算力手与图形化设置面板
```bash
# 检查 / 一键开启 macOS 静默模式（关闭 CrashReporter [Ignore] 弹窗 + 标记 yi_brain.quiet）
wechat-cc hand quiet-macos
wechat-cc hand quiet-macos --apply

# 加入共享 Mac 作为静默编译手（自动启用 taskpolicy -b 后台 QoS + 防弹窗子进程环境变量）
wechat-cc hand relay-join "wcc-hand://v1#..." --capabilities macos,xcode --quiet
```
- 打开 `/set` 设置面板即可看到 **「多机协同与容灾」** 卡片：
  - 局域网内可一键生成零 VPN `wcc-hand://` 配对口令、查看/移除算力手；
  - 查看主备角色、Epoch、加密延续快照状态与「立即备份一次」；
  - 查看主权技能库并一键「同步到本机 CLI」（仅局域网）、查看远程手最近 10 步实时进度；
  - 主脑失联备机接管 App 面后，手机经中继即可一键点击 **「立即接管微信收发」**（无需苦等 20 分钟）。

---

## 8. 底层配置参考（`agent-config.json`）

### 8.1 主 Hub（例如常驻 Mac mini）
```json
{
  "relay_v2_url": "wss://relay.tendhearth.com",
  "hub_ha": { "role": "primary", "initialEpoch": 1, "appTakeoverMs": 90000, "wechatTakeoverMs": 1200000 },
  "continuity_sync": {
    "clusterId": "my-cc-cluster",
    "intervalMinutes": 5,
    "includeClusterIdentity": true,
    "target": { "kind": "dir", "dirPath": "/mnt/nas/cc-continuity" }
  },
  "yi_hub_relay": true,
  "yi_reconnect_grace_ms": 120000,
  "yi_hands": [{ "handId": "vps-overseas", "name": "海外机", "authToken": "<32+字符随机密钥>" }]
}
```

### 8.2 备 Hub（例如海外 VPS）
```json
{
  "relay_v2_url": "wss://relay.tendhearth.com",
  "hub_ha": { "role": "standby", "initialEpoch": 1 },
  "continuity_sync": {
    "clusterId": "my-cc-cluster",
    "includeClusterIdentity": true,
    "target": { "kind": "s3", "endpoint": "https://<account>.r2.cloudflarestorage.com", "bucket": "cc-continuity", "accessKeyId": "...", "secretAccessKey": "..." }
  }
}
```

### 8.3 远端算力节点 Hand（零 VPN / 零公网端口，支持直连优先 + 中继回落）
```json
{
  "yi_brain": {
    "handId": "vps-overseas",
    "authToken": "<与 Hub 一致的密钥>",
    "url": "ws://100.x.y.z:18900",
    "relay": { "relayUrl": "wss://relay.tendhearth.com", "hubDaemonId": "r<主Hub的id>" },
    "quiet": true,
    "capabilities": ["linux", "overseas-coding"],
    "seats": [
      { "seatId": "vps-claude", "provider": "claude", "egressTag": "vps-us-1" },
      { "seatId": "vps-codex", "provider": "codex", "egressTag": "vps-us-1" }
    ]
  }
}
```
