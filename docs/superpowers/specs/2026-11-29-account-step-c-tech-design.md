# Tendhearth CC 账号 C 步技术设计

2026-11-29 · 实现提案 · 基线 `c5825db4e`（账号 B 步）

新手机登录后选一台电脑，主人从桌面、已配对手机或微信批准，daemon 才发放该电脑的设备凭证。App 可以同时保留多台电脑的配对。扫码继续作为独立入口，无账号时也能使用。账号退出、删号和设备撤销各走自己的入口，已有配对的访问权由该电脑管理。

实现以当前源码为准：Cloudflare 中继按 `r…` 分配 Durable Object，daemon 在 `/v2/daemon` 的 WebSocket 子协议带上 id，房间核验 Ed25519 挑战签名后才认作在线 daemon。`/v2/phone?id=…` 目前只按 id 分流，手机在内层协议用设备令牌认证。B 步在 daemon 本地保存账号会话及 `joined`，账号服务按已验证会话查询电脑目录。远程隧道仍需电脑端显式开启。旧 VPS 手机隧道已退休。

参考 [账号产品稿](2026-11-28-tendhearth-account-design.md)、[手机协议 v2](2026-09-29-phone-protocol-v2-design.md)、[Cloudflare 中继](2026-09-30-relay-cloudflare-push-design.md)、[设备令牌登记](2026-09-27-device-token-registry-design.md)及[账号客户端约定](../../maintainer/account.md)。

## 1. 加入请求如何到电脑

| 方案 | 限流与鉴权 | 代价 |
| --- | --- | --- |
| 新中继入口接收明文账号 JWT，中继验签后按电脑 id 投递 | 中继可以识别经核验的账号，仍需全局共享计数才能跨房间精确限流。daemon 仍须核对本机归属 | 中继能看到可重用的 bearer 和账号，扩大凭据暴露面 |
| **采用（整合者 11-29 定）：中继转发密文，daemon 独立验 JWT 和计数** | 中继只按 IP 和房间限制。daemon 能精确限制本机 | 同一账号可以在不同电脑各发三次 |
| 账号服务计数并签发投递许可，中继转发密文，daemon 验两枚 JWT（Codex 原推荐，未采用） | 账号服务从活跃会话取账号，在 D1 跨电脑做精确限额。中继按 IP 和房间限流 | 多一次账号服务往返，需要加入许可路由和一张小表 |

### 1.1 账号服务的全账号限额（不做）

> **整合者 11-29 决定:C 步不做投递许可。**产品稿要的「同一账号 10 分钟最多 3 次」是为了不让被请求的那台电脑被审批卡刷屏,按电脑计(§2 的本地重放表已经做了「同账号最近 10 分钟至多三条」)加中继的 IP / 房间限流就够;跨电脑精确计数换来一条新路由、一张 D1 表、第二枚 JWT 和每次多一个往返,不值。下面这一小节保留作记录,实现时跳过;后文凡提到「许可 / permit」的字段、校验和测试一律去掉:`begin` 只带 `{type,requestId,phoneName,accessToken}`,daemon 只验访问令牌。以后真出现多电脑被刷,再加回来。

新增 `POST /v1/computers/phone-join-permits`，仅接受 `Authorization: Bearer <access_token>` 和 JSON `{computerId,requestId,requestHash}`。沿用 `requireSession` 的 D1 活会话检查，事务内再次验证该会话有效且该电脑当前归属该账号。返回 `{permit,expires_in:90}`。使用账号签名密钥签 EdDSA JWT，头部 `typ="tendhearth-phone-join+jwt"`，声明 `{iss,aud:"tendhearth-cc-phone-join",sub,sid,iat,exp,computerId,requestId,requestHash}`。普通访问令牌的 audience 保持 `tendhearth-cc`。

新增 D1 表 `phone_join_attempts(account_id, session_id, request_id, computer_id, request_hash, check_code, issued_at, expires_at)`，主键 `(account_id,request_id)`，索引 `(account_id,issued_at)`，账号外键随删号级联。只记限流与许可绑定字段，定时清理超过 20 分钟的行。数据库单事务用条件插入确保 `issued_at > now - 600` 的行至多三条，按最旧在窗内的记录计算 `429 rate_limited` 的 `Retry-After`。已签发的许可计一次，即使用户取消、电脑随后离线或投递失败。同会话同 id 同哈希在许可有效期内可重复拿回相同声明的许可，沿用原时间。相同 id 内容变更、已过期或核对码与同账号最近 20 分钟记录冲突时返回 `409 request_conflict`，冲突不扣额度。IP 层可复用账号 Worker 的分路限流，分别计入许可路由。无效会话返回 401，电脑不在该账号目录返回 404。

### 1.2 中继与 daemon 的接线

- 新增 `GET /v2/join?id=<computerId>` WebSocket，Worker 校验 `RELAY_ID_RE`，用同一个 `Room`，新增 `join` 角色、独立连接与帧预算。初值为每房间 4 条同时等待、单帧 8 KiB、每流每秒 4 帧且突发 8、每房间每分钟 30 次开流，同一来源 IP 在同一房间每分钟最多开 6 次，另用现有入口 IP 限流。离线、未声明能力或并发已满时不扣房间预算，alarm 清理过期记录。首帧 5 秒内到，握手后 15 秒内提交首条业务帧，保活不能延长首帧期限。空闲 45 秒或单流超过 11 分钟时关流。限制在实现测量后调整。新增房间计数可随休眠恢复，连接附件只保存路由、计数及期限。HTTP 层错误用 HTTP 状态，升级后中继只发 `{error:"daemon_offline"|"join_unsupported"|"rate_limited"|"frame_too_large"|"too_many_streams"}` 后关闭。此类错误在 App 里只表示传输状态。
- daemon 在 `login_ok` 后发控制帧 `{join_cap:{v:1}}`。能力随已认证 socket 被替换或关闭而失效。房间只向当前已认证且声明能力的 daemon 转发。预先生成随机 128 位 `flow`，中继到 daemon 帧为 `{join_in:{flow,frame}}`，反向为 `{join_out:{flow,frame}}`，断开为 `{join_close:{flow}}`。仅匹配同一房间、同一 daemon socket 代际和 join 角色，现有手机流与推送控制帧仍进入原处理器。没有匹配的在线连接即失败，无离线队列。
- `packages/protocol` 定义单独的 join schema、密码学和测试向量，控制帧接入 `relay.ts`。中继仅校验外层形状与大小，能看到电脑 id、IP（限流用）、开流时序和帧大小。业务密文、许可、JWT、核对码和设备令牌均不入中继的日志、分析、附件或持久存储。指标只保留错误码及计数。房间休眠可恢复路由，daemon 重连后 App 重新开流恢复等待。

### 1.3 首次握手与消息格式

所有二进制值用无填充 base64url，解码后验证长度与规范编码。固定数组的编码为紧凑 JSON 的 UTF-8，哈希为 SHA-256。整数时间戳为 Unix 秒。

1. App 为一次请求生成随机 128 位 `requestId`、X25519 手机密钥对 `phonePub` 和首次开流的随机 128 位 `nonce`。重新开流保留同一请求密钥，换新 `nonce`。首帧 `{v:1,type:"hello",computerId,nonce,phonePub}`。
2. 在线 daemon 生成每流临时 X25519 密钥 `daemonEph`，回 `{v:1,type:"hello_ok",computerId,nonce,daemonPub,daemonEph,ts,sig}`。用中继身份 Ed25519 私钥签 `["tendhearth/phone-join/v1/hello",computerId,nonce,phonePub,daemonPub,daemonEph,ts]`。App 验签，并核对 `relayIdFromPub(daemonPub)` 等于所选电脑 id、nonce 相同、时钟相差至多 60 秒。验过签名才发送账号 JWT。
3. 双方执行 X25519，拒绝非法公钥和全零共享秘密。以签名原文的 SHA-256 为 HKDF-SHA256 的 salt，分别以 `tendhearth/phone-join/v1/c2s`、`tendhearth/phone-join/v1/s2c` 为 info 派生两把 AES-256-GCM 密钥。`{v:1,type:"sealed",seq,ct}` 中 `seq` 从 1 严格递增，nonce 为 4 字节方向标记（c2s 为 1，s2c 为 2）和 8 字节大端计数器，均以大端编码。JSON 线上的 `seq` 限为正安全整数，接收要求恰好是下一号；认证附加数据为 `["tendhearth/phone-join/v1/sealed",helloHash,direction,seq]`，其中 `helloHash` 是原文哈希的 base64url，`direction` 是上述方向字符串。认证失败或序号错误关流。重连握手产生新密钥。
4. App 将手机名规范为 NFC，去掉控制字符与双向格式控制符，去首尾空白并限制为 1–60 个 Unicode 码位。请求哈希为 `b64url(SHA256(UTF8(JSON(["tendhearth/phone-join/v1/request",accountId,computerId,requestId,phonePub,phoneName]))))`。用哈希领取 §1.1 的许可，再送 `{type:"begin",requestId,phoneName,accessToken,permit}` 作为第一条密文。daemon 用自己核验出的 `sub` 和握手里的公钥重算哈希。此后消息全部走该加密通道。设备令牌通过只有手机持有对应 X25519 私钥才能解开的响应送达。

| 加密内层消息 | 方向 | 字段或处理 |
| --- | --- | --- |
| `begin` | App → daemon | 上述创建字段。有效期内重试同一个已受理请求只读回原状态 |
| `resume`, `cancel` | App → daemon | `{type,requestId,requestHash}`；还须证明持有原请求公钥的私钥。取消只在尚未激活时生效 |
| `status` | daemon → App | `{type,requestId,state,expiresAt?,checkCode?,error?}`；`pending` 带 daemon 的截止时间和核对码。错误码如 `join_unavailable`、`unauthorized`、`invalid_permit`、`jwks_unavailable`、`request_conflict` |
| `offer` | daemon → App | `{type,requestId,requestHash,deviceId,deviceToken,expiresAt}`；只发到通过原请求持钥校验的流 |
| `received` | App → daemon | `{type,requestId,requestHash,deviceId}`；本机持久存好待激活凭证后才发 |
| `status: paired` | daemon → App | daemon 已激活登记。App 走普通隧道认证确认成功 |

一条有效流同一时间只处理一个请求，恢复时切换到最新完成持钥证明的流。首次 `begin` 发出前先持久存恢复数据。没收到 `pending` 就掉线时，重连先 `resume`。只有 daemon 回未知请求且本次许可还有效时，才重发同一 `begin`。已登记但状态丢失的 `request_gone` 提示重开。等待期间每 20 秒发加密 `{type:"ping"}` 并期待 `{type:"pong"}`，计时仍以原请求为准。局部断网不刷新截止时间。WebSocket 保活和重连退避只维持正在显示的等待页，后台休眠时可断线，回前台用 `resume`。

## 2. daemon 验账号与请求

从 B 步引入进程内 `joinedBinding()`，返回 `{accountId,accountOrigin,generation}` 或空，凭证留在账号模块。开关关闭、本地登出、重新认证状态、未完成 B 步加入、来源配置错误或账号会话文件不可读均返回空。账号 id、账号源或加入状态变化时推进 `generation` 并通知加入模块清理旧请求。正常同账号刷新沿用该代际。收请求、作决定和激活设备分别重看该绑定，异步 JWKS 等待完成后也重看。并发决策与登出使用同一串行提交边界。未加入时统一 `join_unavailable`。

- 从 B 步可信配置源取 `/.well-known/jwks.json`，禁重定向，限制 3 秒超时和 64 KiB 响应。按源缓存至多两把合法 Ed25519 公钥，拒绝重复 `kid`。只认 EdDSA、固定 `typ`、本地 JWKS 的 `kid`，禁止从 JWT 头部指定公钥地址。生产和 staging 即便使用源码中同一个 `iss`，也分别固定账号源及各自 JWKS，环境密钥必须独立。
- 当前 Worker 一律 `no-store`，C1 为公开 JWKS 单独给 `Cache-Control: public, max-age=300`。daemon 按响应剩余时效缓存，最多 5 分钟；`no-store` 时只用于当次验签。未知 `kid` 触发一次合并刷新，未知键刷新每源至少隔 30 秒。缓存仍新鲜的已知键可以继续验证，缓存过期且拉取失败则拒绝请求。没有新鲜键且拉取失败，或 `no-store` 响应缺少所需键时，按源从结果返回时退避至少 30 秒。常规轮换先发布新旧公钥，等满一个 5 分钟缓存周期，再切签名键，旧钥至少保留 15 分钟加 60 秒时钟余量；紧急撤键按缓存上限估算生效延迟。
- 严格验签两枚 JWT。访问令牌核 `typ=JWT`、`iss=https://account.tendhearth.com`、`aud=tendhearth-cc`、合法的 `sub/sid`、整数 `iat/exp`、`exp > now`、`iat <= now + 60`、`0 < exp - iat <= 900`，如有 `nbf` 则须已生效。App 发请求前保证访问令牌剩余至少 11 分钟，daemon 接受时至少剩 10 分钟。许可按 §1 校验对应类型和 audience，时效不超过 90 秒，`sub/sid` 要和访问令牌相同，`computerId` 要等于本机身份，`requestId/requestHash` 必须逐项对应。两枚 JWT 的 `sub` 必须等于本机 `joinedBinding().accountId`，按账号 id 比较，邮箱不参与。
- 接受新请求前，daemon 原子写入本地短期重放表 `phone_join_seen(account_id,request_id,request_hash,check_code,used_at,expires_at)`，主键 `(account_id,request_id)`，同一事务保证本机未过期的核对码唯一，并按同账号最近 10 分钟至多三条限制受理。保留 20 分钟，启动和定期清理。已有同摘要记录且内存仍有状态可续接；只有重放记录时回 `request_gone`。因此重启后重放许可也不会重新弹卡。等待、终态缓存和流密钥仅在 daemon 内存中，账号 JWT 验完即丢弃。重启使未完成请求失效。

## 3. 三处允许只结算一次

daemon 受理请求时用安全随机数从 `ABCDEFGHJKLMNPQRSTUVWXYZ23456789` 均匀抽取 5 个字符，前缀加 `P`，示例 `PAB2CD`。同一事务查本机重放表，遇到未过期的同码则重新抽取，唯一索引继续兜底。客户端能改变请求内容并离线计算哈希，用哈希的 25 位派生码会让客户端预先筛选与另一台电脑相同的码。App 只显示经已认证加密通道收到的 `pending.checkCode`，桌面和已配对手机显示 daemon 的同一码。扫码流程继续使用 `pairCheckCode(daemonId)`。核对码用于主人核对和微信定位，审批入口仍需来源鉴权，各电脑只查自己的待批准记录。

审批模块发布视图 `{requestId,computerId,phoneName,code,createdAt,expiresAt}`。名称按纯文本渲染。新手机等待页提示核对这次操作，并显示「微信发送：允许 PAB2CD」。任一入口先处理后，其他入口的卡片随快照更新移除。打开久置卡片仍收到明确的已处理或已过期状态。

| 入口 | 接线与授权 |
| --- | --- |
| 桌面弹窗 | 复用桌面权限卡的本地提醒和操作布局，提供独立的「连接新手机」卡。新增 daemon `GET /v1/account/phone-joins` → `{items:[…]}`、`POST /v1/account/phone-joins/resolve` → `{requestId,decision:"allow"\|"deny"}`。走 admin 桌面白名单和 operator 路径，参照 `/v1/permissions/pending`、Tauri `pet_permission_resolve` 的授权接线。卡片独立刷新，使用现有权限弹窗的轮询周期 |
| 已配对手机 | 在已认证 v2 隧道加入设备专用 `phone-joins` 快照主题，数据为 `{items:[…]}`，初次订阅及重连发全量，变化发新快照。新增设备专用 `POST /v1/phone/joins/resolve`，请求同桌面。校验当前认证会话来自本机有效设备，链接令牌禁止访问主题及决策路由。卡片沿用 App 权限卡的操作布局。离线提醒走现有加密推送，带 `kind:"phone_join"` 和时间，点击进该电脑的完整卡片列表，推送正文不带核对码 |
| 主人微信 | 在命令表增加 `admin.phone-join-allow`，全行匹配 `^允许[ \t]+(P[A-HJ-NP-Z2-9]{5})$`（输入先 trim，字母忽略大小写）。现有工具权限回复接受 1–2 位数字或 5 位 hash，访客「允许」接受 6 位纯数字，三个语法互斥。以已登记的主人私聊身份和明确配置的 `access.admins` 为准，群聊、访客、仅在 allowFrom 中的旧授权均不能批准。查本机活跃核对码后走同一个决策器，回「已允许连接 <手机名>」或「码不对、请求已处理或已过期」。回复走原消息路由，等待期间不主动向微信发卡 |

桌面与手机路由登记进 `packages/protocol/src/routes.ts` 并生成代理白名单，状态变化经对应快照出口。桌面和手机决策成功统一回 `200 {state:"approved"|"denied"}`，同一决策在预留令牌失败时回 `409 {error:"device_limit"}` 或 `500 {error:"device_storage_failed"}`；已处理回 `409 {error:"already_resolved",state}`，超时回 `410 {error:"expired"}`，未知 id 回 404。未授权按各入口的现行鉴权拒绝。工具权限卡和设备加入卡各自的决策 id 独立。

| daemon 状态 | 进入与迁移 |
| --- | --- |
| `pending` | 首次验签、绑定核验和重放登记成功。以 daemon 接受时刻为起点，`expiresAt = acceptedAt + 600`。所有入口都检查实时时钟，定时器仅负责主动清理和通知 |
| `approved` | 串行决策器只接受一次 `pending → approved`。检查账号代际、批准来源和截止时间后即占位，才准预发令牌；多个允许或允许与拒绝并发时只提交第一个决定 |
| `paired` | 在同一截止时间内收到持钥 App 的 `received`，重查账号绑定后激活。重复回执只返回现状。已激活的设备以后由常规撤销处理 |
| `denied / cancelled / expired / failed` | 桌面或手机可拒绝，正在加入的手机可取消，超时或账号绑定变更时清理，存储错误或设备满额时失败。终态关闭批准入口，清理未激活凭证和卡。结果只在原请求认证流上回送 |

房间只传帧。所有决策包括微信授权都在 daemon 上，决定、作废、激活和设备撤销用同一串行边界解析竞争。一次批准即消耗该请求，发放失败后 App 需要新的请求。

## 4. 设备凭证的发放与恢复

扫码 `POST /set/api/pair` 继续用一次性链接凭证，并由 `DeviceCredentials.pair()` 写入 `settings-devices.json`，注册 `PanelTokens`。账号方式扩展同一 `DeviceCredentials`，复用设备令牌生成、设备上限、文件原子写入、登记和撤销。令牌仍为 `d` 加 24 字节随机 hex，`deviceId` 为令牌 SHA-256 的前 8 位小写 hex。生成时若 id 与文件中的设备冲突，则重抽。

1. 决策器拿到允许后，在独立的 `phone-join-reservations.json` 原子写入一条（0600） `{id,created_at,last_seen_at,label,pendingJoin:{requestId,expiresAt}}`，以正常设备令牌为键。预留与普通配对共用总容量，独立文件不进入令牌枚举、`bootRegister`、普通设备认证和推送登记，旧版 daemon 也只读常规设备文件。写成功后才按 §1.3 发 `offer`。同一请求重复检查返回同一预留，设备满则报 `device_limit`。预留失败回 `failed`，取消、到期或账号退出即删除。daemon 启动时删除整个预留文件。
2. App 校验请求、电脑、令牌形状与派生的 `deviceId`，写入 App 私有 SecureStore 的待激活记录，成功后发 `received`。截止前，daemon 消费预留并原子写入 `settings-devices.json`，再注册常规 `PanelTokens` 设备会话，回 `paired`。如果掉线，App 通过新握手携原请求公钥恢复，`offer` 或激活回执可重发，复用同一令牌。若 daemon 在落盘激活后崩溃，启动时正常重挂活跃令牌，App 可用待激活凭证尝试普通隧道认证来确认结果。若在激活前崩溃，重放表和预留清理会使该次请求结束。未完成时仅因离线或未知结果不得把凭证显示为已配对。到期后丢掉待加入密钥，已有待激活凭证保留到下一次能判定普通认证的连接，认证成功转正式，明确拒绝则删除。
3. App 在普通隧道认证后才把记录加入正式列表，调用既有推送登记 API。设备在 daemon 端与扫码设备共用 `origin:device`、路由白名单、推送密钥派生和撤销链路。撤销删设备记录并使会话失效，关闭对应连接，注销中继登记。账号服务无需手机凭证表，设备令牌和推送密钥不回账号服务。

## 5. App 登录、电脑目录与多配对

### 5.1 登录和凭证

- **iOS 原生 Apple**：`POST /v1/auth/apple/native/challenge` → `{nonce,expires_in}`，Apple 原生请求使用与服务端校验一致的 nonce，以测试验证系统返回的 claim。账号服务当前按原样比较 challenge 与签名令牌的 nonce 声明。取得 identity token 后 `POST /v1/auth/apple/native` JSON `{nonce,identityToken}`，收 `{access_token,refresh_token,token_type:"Bearer",expires_in}`。nonce 一次性，取消或过期重开。用 `GET /v1/me` 确定 `id` 及展示邮箱。
- **Google、邮箱码**：首版共用系统浏览器的账号页，Android 的 Apple 也可以走同一套。App 调 `POST /v1/device/code`，传 `{client_name}`，验证 `verification_uri_complete` 的可信账号源、`/activate` 和短码参数，打开重建后的 URL。网页完成 Google OAuth/PKCE，或在同一浏览器输入邮箱、通过 Turnstile、输入邮件里的六位码并提交，随后手动核对和确认 App 给出的设备短码。邮箱邮件链接也按浏览器绑定处理，跨设备可抄码回原发码页；App 不读取邮箱或浏览器 Cookie。设备短码属于账号登录，加入核对码在选电脑后另生成。
- App 持有 `device_code`，按返回 `interval` 调 `POST /v1/device/token` JSON `{device_code,grant_type:"urn:ietf:params:oauth:grant-type:device_code"}`。轮询遇 `authorization_pending` 继续，`slow_down` 累加 5 秒，429 尊重 `Retry-After`，过期或拒绝结束。首版用户从浏览器回 App，前台恢复轮询，拿到 JSON 令牌才算登录。若加入「返回 App」链接，仅在固定受信的完成页提供固定 App 回跳，回跳只唤醒轮询。服务端既有 `next` 仍限 `/activate`，深链或 URL 都没有令牌、设备密钥或邮箱。设备码已兑换但响应遗失时重做登录。网页设备授权拿到的会话没有删号所需的近期认证，需另接直接重认证，见 §8。
- Refresh token 写入独立的 App 私有 SecureStore 项 `tendhearth.account.session.v1`（iOS 钥匙串 `WHEN_UNLOCKED_THIS_DEVICE_ONLY`，Android Keystore 支持的 SecureStore，排除备份）。记录 `{v:1,origin,accountId,refreshToken}`，access token 在内存。账号和待加入密钥均与通知扩展的共享钥匙串隔离。单飞调用 `POST /v1/token/refresh` JSON `{refresh_token}`。发请求前将同一安全项记为 `{v:1,origin,accountId,rotating:true}`，在内存保留前令牌，成功后写回新令牌才对调用者发布。明确的预执行 429 可恢复旧值并遵守退避，进程退出、写入故障或结果不明确触发重新登录，避免重用已轮转令牌。配置源改变、账号切换或退出时增加客户端会话代际，丢掉迟到的登录、刷新和目录结果，清理目录和发起中的请求。退出调用 `POST /v1/logout` 尽力撤远端会话，本地清除账号，已配对电脑仍可使用。

### 5.2 从电脑目录到等待页

`GET /v1/computers` 带账号 bearer，返回 `{computers:[{computerId,name,added_at,last_seen_at}]}`。现有 `last_seen_at` 随账号加入或更新登记写入，UI 只用作目录信息，在线与能力以开加入通道结果为准。列表按验证后的 `computerId` 与本地配对对齐，已有配对直接切换；首次选中电脑先开中继握手，验电脑身份后申请许可。目录中的名字只作显示，目录没有 relay URL，测试和生产环境各用固定允许的账号与中继源。空列表引导在电脑上登录并加入，离线提示检查电脑是否在线、已开启远程连接，旧版电脑提示升级或扫码。

等待页状态为 `opening → pending → saving → connected`，错误分为账号需重登、电脑离线或版本旧、限流、拒绝、过期、取消、存储失败。只在收到经认证的 `pending` 后显示核对码和倒计时；`offer` 之后在普通连接认证成功时显示「已连接」。App 每次只保留一个正在加入的事务，持钥恢复需要的 `{computerId, relayUrl, requestId, requestHash, privateKey, expiresAt}` 在本地私有 SecureStore，成功、取消、过期或换账号后清理临时密钥。取消时若激活已经赢得竞争，确认普通认证后按已配对处理，用户可从该电脑的设备入口解除。

### 5.3 多电脑存储与切换

| 对象 | 建议格式与行为 |
| --- | --- |
| 配对索引 | 私有 `tendhearth.pairing.v2.index` 存 `{v:2,activeComputerId,computers:[{computerId,relayHost,relayUrl,label?,pairedAt,credentialRef}]}`。每电脑的设备 id、设备令牌存独立私有项，写新凭证后串行提交索引，再回收旧项。校验失败仅隔离受影响记录。按 `computerId` 唯一，relay 源取当前已验证记录 |
| 旧单条迁移 | 沿用 `tendhearth.pairing.v1` 的读选项和现有 schema。仅当 v2 索引未初始化时读取 v1，把 `daemonId` 映射为 `computerId`、旧设备凭证原样迁入，设为当前电脑。写凭证后提交并读回索引，保留 v1 作为最初那台电脑的镜像。该电脑撤销时删除 v1，换配时改写为新凭证。这样降级或关闭开关冷启动时仍有配对，旧路径会保留原凭证下的待发输入和本子待写。中断后可安全重试，已初始化的空索引也禁止把旧值重新导入。升级不会调用 `unpair_self` |
| App 会话 | 首页顶部切换。先停止旧订阅、连接和请求，再启用所选电脑的 backend，应用代际挡住旧回调及导航。草稿、输入回执、会话缓存、同步、通知跳转、未读与任务号按电脑及设备凭证代际隔离，沿用已有按配对作用域保存的输入日志。切换不删除本地配对。扫码追加新电脑，同电脑才走确认换配和现有旧配对撤销。撤销时按电脑 id 和原令牌比对后清对应条目，保留同电脑最新配对和其他电脑 |
| 推送 | App 对每个配对各调一次已认证的 `POST /v1/phone/push/register`，登记指纹按电脑与设备分开，拿到新 APNs/FCM token 时逐电脑补登记，后台任务用有界短连接。daemon 和中继仍按房间、device id 工作。扩展的共享钥匙串可存 `{v:2,entries:[{computerId,deviceId,key,lang}]}`，其中 `key` 仍是设备令牌派生值。线上密文封装不变。Swift 与 Kotlin 校验 v2 后尝试有限条密钥，通过 AEAD 的条目确定电脑。首发建议本地最多 10 台，达到上限时要求用户先移除一台，杜绝静默淘汰 |
| 通知点击 | 原生解密后保存有界的送达记录，点击只传记录 id。App 读回后检查时效并按电脑、凭证和密文身份去重，冷启动和前台都先选择电脑再加载任务。通知标识与 collapse id 加电脑作用域；新中继用按房间 id 与旧 collapse id 派生的短哈希，满足 APNs 长度约束。解不开只给中性占位，目标已撤销则回电脑列表，避免在当前电脑打开同号任务。迁移时先建立 v2 共享记录再清旧共享项，开关关闭时 App 清除 v2 并按旧路径写 v1。v2 缺失或为空时原生使用旧单电脑路径。撤销提交时记录按原凭证清理密钥及登记指纹的任务，启动和回前台重试。App 测试配对暂存需跟随索引事务，避免覆盖其他电脑 |

## 6. 安全与失败边界

| 情景 | 结果 |
| --- | --- |
| 邮箱或账号会话被盗 | 攻击者可查账号电脑目录、申请许可并用自己的密钥发请求，或耗尽限额。获得设备令牌仍需主人通过一处已有控制面核对并批准。误批会给该请求的手机完整设备权限，应经电脑的设备管理撤销 |
| 重放 | 首帧 nonce 与被签名的临时密钥防服务端握手重放。密文计数器拒绝同流重放。许可绑定请求、电脑和公钥，配合持钥恢复、D1 额度、daemon 持久重放记录、首次决策和 10 分钟期限，避免换流、重启或重放回执导致再次发放 |
| 猜测或伪造电脑 id | 随机猜中或已知 id 只能探测中继路由。伪造 daemon 需能用映射到该 id 的 Ed25519 私钥作答，中继入口和 App 各自验证。用其他 id 转发，App 拒绝签名身份，daemon 也拒绝许可中的电脑 id 不匹配 |
| 中继被攻破 | 可观察连接元数据、阻断、丢弃、改路由或伪造传输错误。正确验签的 App 只向选定电脑加密 JWT，修改请求、公钥或响应会使验签或 AEAD 失败。中继无批准权，也无法解出设备令牌或普通隧道、推送的内容 |
| 账号服务被攻破 | 可读取目录、签出匹配账号的访问令牌和许可、篡改目录或绕过云端限流。真实电脑上的一次批准仍必需。本地对同账号再作滚动 10 分钟最多 3 次受理限制，使用 §2 的持久重放表计数，作为本机兜底。目录被篡改时用户可能配到攻击者自有的电脑身份 |
| 退出、移除、删号 | 本机 B 步退出立即停止接受和完成该绑定的新加入。云端移除电脑、撤销会话、删号后账号服务停止签新许可。首版 daemon 离线验签，撤销前的许可可能在剩余 90 秒内被接收，已接收的请求可能按原期限结算。已发放的设备凭证按电脑撤销。若要求云端撤销即时取消等待，须再加一次服务端活会话及机器归属核验 |

## 7. 分步合入与验收

| 合入块 | 交付 | 验收 |
| --- | --- | --- |
| C1 中继、daemon 与审批(不含许可,见 §1.1) | JWKS、独立加密通道、账号绑定、三处审批契约、桌面弹窗、微信命令、设备签发。已配对 App 的卡片 UI 随 C3，C1 用已认证的手机协议测试端覆盖 | Workers 本地运行时跑账号原子计数、同请求重试、账号跨三台电脑的第 4 次拒绝、房间休眠与重连、离线/旧版、超限及原隧道回归。固定握手、请求哈希及含 daemon 核对码的密文向量跑协议包，测改公钥、id、nonce、密文重放、串流和过期。daemon 测错 JWT/账号/绑定位、JWKS 轮换和故障、并发三处决策、撤销竞态与重启。在整只 daemon 的真实形状沙盒中，用本地 Worker、假手机、假微信和隔离数据目录跑「B 绑账号 → 请求 → 微信允许 → 收令牌 → 普通隧道连接 → 推送到本地假端 → 撤销并断开」。相同夹具再实测桌面和设备路由赢得批准的两条分支，保留微信命令三档路由快照与扫码回归 |
| C2 App 登录与目录 | 原生 Apple、系统浏览器 Google/邮箱码、SecureStore 刷新与目录。可与 C1 独立合入，发布时先用开关隐藏加入按钮 | App 测假 Apple challenge、假浏览器邮箱和 Google、返回前后轮询、回跳无令牌、取消与迟到回包、refresh 轮换和账号切换。mini 的 Maestro 用离线构建与测试凭据，验证登录、取消、空列表、重新登录及扫码入口 |
| C3 App 加入、审批卡与多电脑 | 等待和持钥恢复、已配对 App 的卡与提醒、旧单条迁移、切换及 iOS/Android 原生推送。依赖 C1+C2 契约 | App 自动化覆盖钥匙串写失败和重启、断线补发与 ack 丢失、双电脑同任务号、切换时迟到的事件、单电脑撤销、换 APNs/FCM token、迁移中断与原扫码。有 Swift/JVM 推送向量验证错钥、过期、重复、旧单条兼容和点击选电脑。mini 登记新 Maestro 流程，验证登录后选择电脑、核码等待、已配对端卡片、双电脑切换、跨电脑通知点击、撤一台保留另一台，也复验现有 `pair-link`、`approve`、`push-open` |

核心链路用 [真实形状沙盒](../../maintainer/verify.md) 的隔离接线证明，mini 按 [UI lab 手册](../../maintainer/macmini-ui-lab.md) 跑离线构建、模拟权限与传输，用合成凭据登录和发通知。Maestro 回执只证明对应 UI，真实原生 Apple 授权和实际 APNs/FCM 收件由整合者在最后的授权环境验。建议先合 C1，再合 C2/C3，保持账号开关默认关闭至兼容回归通过，按账号服务 → 官方中继 → daemon/桌面 → App 的次序开放。新版 App 对未支持的电脑保留扫码路径，旧版 App 对新增推送类型需经 C3 回归确认安全降级。

## 8. 要整合者或主人定的事

| 决策 | 建议 |
| --- | --- |
| 账号服务是否新增投递许可与精确全账号账本 | **已定(整合者 11-29):不做**,见 §1.1。原建议:采用 §1 推荐。3 次/10 分钟按已成功签发的唯一请求计，明确包括后续投递失败。D 步披露最少的许可限流元数据与短期保留 |
| 账号服务移除设备或删号是否立即取消等待 | 首版接受 90 秒许可和 10 分钟等待的有界窗口，本机退出立即取消。若主人需要云端即时阻断，C1 加入最后在线复核并验停服时失败 |
| 上线账号连接支持哪些中继及是否自动开启远程连接 | 首版仅官方 Cloudflare 环境，生产和 staging 分离；继续由主人显式开启远程连接。自托管先保留扫码，等目录可安全指示中继源再支持账号投递 |
| 微信旧安装与多电脑收件归属 | 仅明确配置的主人私聊可用。整合者在发布验收确认主人消息会到目标电脑。收不到该电脑时用桌面或已配对手机，不扩大 allowFrom 权限 |
| 网页认证回 App 和删号 | 首版回到 App 即轮询，保留 B 步手抄短码。若需一键回跳，只增加固定完成链接。发布前决定把直接重认证与 App 内删号入口放入 C2 扩展还是随 D 同步上线，设备授权会话仍不能直接删号 |
| 多电脑名额和降级 | 首版 10 台，iOS/Android 共享钥匙串和通知打开行为经实测再调。升级保留旧配对，发版说明告知旧二进制回滚可能需要扫码 |
| 生产开放与凭据 | 指定一名整合者确认 Apple bundle 配置、Google Web OAuth、邮箱 Turnstile 和独立 JWKS 环境，取得沙盒和 mini 回执后先在 TestFlight 开放。已配置的项以现有维护手册和发布验收回执为准 |

> 整合者 11-29:除投递许可外,本节其余各条照「建议」一栏执行。
