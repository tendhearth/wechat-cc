# Tendhearth 账号服务

账号服务在 `apps/account`，使用 Cloudflare Worker 和 D1。线上入口是 `https://account.tendhearth.com`，预发布入口是 `https://account-staging.tendhearth.com`。这两个环境各用自己的 D1、密钥、OAuth 客户端配置和 IP 限流命名空间。

## 桌面账号开关

B 步的账号功能默认关闭。联调 staging 时，在 daemon 的 `agent-config.json` 中设置以下两项，再重启测试 daemon。

```json
{
  "account_enabled": true,
  "account_origin": "https://account-staging.tendhearth.com"
}
```

生产账号服务、中继和 App 都通过上线前验收后，再随 D 步隐私说明一起开放。

## App 账号开关

开发构建与 `TENDHEARTH_UITESTS=1` 的原生验收构建可在设置中打开「Tendhearth 账号」。发布构建默认隐藏，构建时设 `TENDHEARTH_ACCOUNT_ENABLED=1` 才显示。默认账号源为 `https://account.tendhearth.com`，开发与验收构建可用 `TENDHEARTH_ACCOUNT_ORIGIN` 指向 `https://account-staging.tendhearth.com` 或 HTTP 回环源。

iOS 用 `expo-apple-authentication` 插件声明 Sign in with Apple 能力。发布前用对应的 App ID 与描述文件验证系统授权。Google 与邮箱走浏览器同一授权页。用户确认后回到 App。账号会话放在手机私有 SecureStore，已有扫码配对独立保留。账号目录的电脑详情显示配对状态和加入日期。

## C 步联调与排障

- **加入条件**。桌面开启账号和「出门也能用」，登录后确认电脑已加入账号。App 打开账号开关，登录同一账号，在目录里选电脑申请连接。中继需支持 `/v2/join?id=<computerId>` 和 daemon 声明的加入能力。目录的 `last_seen_at` 仅在成功登记时更新。判断是否在线要看中继上的实际连接。
- **请求与审批**。App 验证电脑签名后才走加密通道提交账号访问令牌。daemon 核验签名及本机账号归属，同一台电脑上同账号十分钟最多三次请求。核对新手机上的码，在桌面的「连接新手机」卡、已配对手机的同类卡，或主人微信私聊中发送「允许 <核对码>」。同一请求只结算一次，等待十分钟作废。微信由主人发起，桌面和已配对手机也可拒绝。
- **连通与撤销**。新手机持久保存电脑在加密通道发来的设备凭证，再完成普通隧道认证。单独检查账号目录、审批结果和设备登记。退出或删除账号与撤销配对各有入口。已有设备要撤销时，从对应电脑的「已配对设备」移除。扫码可独立使用。
- **多电脑与推送**。App 开启账号开关后迁移旧单条配对，在手机上按电脑保存和切换。推送按电脑登记和解密。验收点击通知是否选中来源电脑，再打开对应事项或加入审批。取消配对时清理对应电脑的凭证和推送登记。
- **iOS 通知扩展**。扩展 `com.tendhearth.app.notify` 从现有共享钥匙串读取推送解密密钥。开关开启时，扩展还用 `group.com.tendhearth.app` 写送达记录，由主 App 读取并路由通知点击。检查主 App 与通知扩展的签名描述文件均带同一 App Group，并且扩展仍具备共享钥匙串权限。分享扩展沿用同一 App Group。

## 部署

走 GitHub 的 `Account deploy` 工作流(`.github/workflows/account.yml`),照中继那条:不需要登录过 Cloudflare 的电脑,用仓库的 `CLOUDFLARE_API_TOKEN`。

- 总开关是仓库变量 `ACCOUNT_DEPLOY`,设成 `on` 才会跑。打开后,`apps/account/**` 的改动推到 dev 就部署 staging。
- 手动运行时选 `target` 和 `action`:
  - `check` 只核对两样:Worker secrets 是否齐(只看名字,不读值;Worker 还没建时按一个也没有算),D1 还有哪些迁移没应用。不改任何东西。生产首次上线前先跑这一项。
  - `deploy` 依次做测试、核对 secrets、应用 D1 迁移、部署 Worker,最后核对健康:`/.well-known/jwks.json` 有签名公钥,`/login` 返回 200。
  - `rollback` 把 Worker 换回上一个版本。D1 迁移不会回退。
  - `generate-secrets` 只补「随机生成就行」的三把:`APPLE_TOKEN_ENCRYPTION_KEY`、`EMAIL_CODE_SECRET`、`JWT_SIGNING_KEYS`(kid 取这个环境的 `JWT_ACTIVE_KID`)。已有的一把不碰(换钥要先迁移),值在 GitHub 的机器上生成、直接交给 Cloudflare,不打印。服务商发的 `TURNSTILE_SECRET`、`GOOGLE_CLIENT_SECRET`、`APPLE_PRIVATE_KEY`、`RESEND_API_KEY` 只能去对应后台拿。脚本在 `scripts/account-generate-secrets.ts`。
- `production` 要过 `account-production` 环境审批,由主人在 GitHub 上点批准。`staging` 只允许 dev 分支部署。
- 生产必需的 secrets:`JWT_SIGNING_KEYS`、`EMAIL_CODE_SECRET`、`TURNSTILE_SECRET`、`GOOGLE_CLIENT_SECRET`、`APPLE_PRIVATE_KEY`、`APPLE_TOKEN_ENCRYPTION_KEY`、`RESEND_API_KEY`(生产只用 Resend 发信)。

## 本地运行

先在仓库根目录执行 `bun install --frozen-lockfile`，再运行以下命令。测试在本地 workerd 中通过正式迁移建 D1，Apple、Google、Resend、SES 和 Turnstile Siteverify 都由假服务响应。

```sh
cd apps/account
bun run typecheck
bun run test
```

在浏览器查看 SSR 页面时，使用本地 D1 和 Wrangler 的本地模式。访问 `http://localhost:8787/login`。如需走完整流程，在 `.dev.vars` 中用测试密钥覆盖配置并把端点指向本地假服务。顶层配置的提供方端点都使用保留的 `.test` 域名。 [D1 Wrangler 命令](https://developers.cloudflare.com/d1/wrangler-commands/)

```sh
bun x wrangler d1 migrations apply DB --local
bun x wrangler dev --local --port 8787
```

## 变量和 secrets

| 变量 | 用途 |
| --- | --- |
| `ACCOUNT_ORIGIN` | 当前环境的公开 origin，无尾部斜杠。访问令牌的 `iss` 固定为 `https://account.tendhearth.com`，两环境用独立密钥。 |
| `TURNSTILE_SITE_KEY` | 发码表单的小部件公钥。staging 和 production 都必须换掉占位值。 |
| `TURNSTILE_VERIFY_URL` | 服务端 Siteverify 地址。staging 和 production 均使用 `https://challenges.cloudflare.com/turnstile/v0/siteverify`，测试使用假地址。 |
| `TURNSTILE_DISABLED` | 顶层本地 dev 默认设为 `true`，仅当 `ACCOUNT_ORIGIN` 为 HTTP 回环地址时生效。用假服务验证发码时设为 `false`。 |
| `JWT_ACTIVE_KID` | 当前签名钥匙的 `kid`。 |
| `GOOGLE_CLIENT_ID`、`GOOGLE_AUTHORIZE_URL`、`GOOGLE_TOKEN_URL`、`GOOGLE_JWKS_URL` | Google Web OAuth 客户端和端点。授权回调为当前 origin 加 `/login/google/callback`。 |
| `APPLE_CLIENT_ID`、`APPLE_BUNDLE_ID`、`APPLE_TEAM_ID`、`APPLE_KEY_ID` | Apple Web Services ID、iOS App Bundle ID、Team ID 和签名密钥编号。授权回调为当前 origin 加 `/login/apple/callback`。 |
| `APPLE_AUTHORIZE_URL`、`APPLE_TOKEN_URL`、`APPLE_REVOKE_URL`、`APPLE_JWKS_URL` | Apple 授权、换码、撤销和公钥端点。 |
| `MAIL_FROM`、`MAIL_PROVIDERS` | 已在服务商验证的发件人地址和发送顺序，例如 `resend:3000,ses:0`。0 表示不限。按服务商以 UTC 月计量，达到额度的九成切换。接受发送或结果不明都会计入额度。 |
| `MAIL_DAILY_BUDGET` | 全服务每日发码预算，按 UTC 日计，默认 500。通过限流并创建验证码即扣 1 次，同一封切换服务商只扣 1 次。0 停止发码。 |
| `RESEND_URL`、`SES_URL`、`SES_REGION` | 邮件 API 地址及 SES 签名区域。SES URL 路径固定为 `/v2/email/outbound-emails`。 |

| Secret | 格式 |
| --- | --- |
| `JWT_SIGNING_KEYS` | 一或两把 Ed25519 私钥 JWK 的 JSON 数组。每项包括 `kty=OKP`、`crv=Ed25519`、`x` 和唯一的 `kid`。签名用的私钥项还须包括 `d`。 |
| `EMAIL_CODE_SECRET` | 独立随机 secret，分别为六位验证码和限流用的邮箱地址计算 HMAC。 |
| `TURNSTILE_SECRET` | 与站点公钥配对的 Siteverify 密钥。staging 和 production 都必须配置。 |
| `GOOGLE_CLIENT_SECRET` | Google Web OAuth 客户端 secret。 |
| `APPLE_PRIVATE_KEY` | Sign in with Apple 私钥，PKCS#8 PEM（保留换行）。用同一私钥分别为 Bundle ID 和 Services ID 签 client secret。 |
| `APPLE_TOKEN_ENCRYPTION_KEY` | 每环境独立的 32 字节随机密钥，编码为无填充 base64url。用于 AES-256-GCM 加密 Apple refresh token。先配置再部署，换密钥前迁移现存密文与撤销队列。 |
| `RESEND_API_KEY` | 启用 Resend 时填写。 |
| `SES_ACCESS_KEY_ID`、`SES_SECRET_ACCESS_KEY`、`SES_SESSION_TOKEN` | 启用 SES 时填写 IAM 凭据。临时凭据还需要 session token。 |

公开 JWKS 可缓存 5 分钟。轮换 JWT 密钥时，先并列发布新旧公钥，等满 5 分钟再切换 `JWT_ACTIVE_KID`。旧钥停止签名后至少再保留 15 分钟加 60 秒时钟余量。紧急撤键时，已缓存旧公钥的 daemon 最多会继续使用它 5 分钟。

## 客户端约定

- 网页登录设置 30 天的 `HttpOnly; Secure; SameSite=Lax` 会话 Cookie。Apple 网页回调另用 10 分钟、限此次 OAuth 流程的 `SameSite=None` Cookie 绑定 `state`。
- 原生 Apple 客户端先 POST `/v1/auth/apple/native/challenge`。将返回的 `nonce` 原样设为 Apple 请求的 `nonce`，再提交 `{identityToken, authorizationCode, nonce}` 到 `/v1/auth/apple/native`。访问令牌有效 15 分钟，刷新链有效期为初次签发后 30 天。客户端须串行刷新，并丢弃已经用过的刷新令牌。旧令牌在轮换后 60 秒内重试返回 `invalid_grant`，超过 60 秒重放会撤销整条刷新链。
- 桌面用 `POST /v1/device/code` 取得设备码，可选传入最多 60 字的 `client_name`，确认 `verification_uri_complete` 与配置源同源、路径为 `/activate`，且唯一的 `code` 等于 `user_code`。用该源和短码重建链接。用户在同一登录会话中手动抄入桌面显示的短码再确认。用 `POST /v1/device/token` 提交 `device_code`，收到 `slow_down` 后每次都把轮询间隔加 5 秒，遇到网络错误、超时、5xx 或 429 时在设备码有效期内退避，保留累计间隔，并遵守服务端的 `Retry-After`。批准后也要等到下一次允许的轮询。 [RFC 8628](https://www.rfc-editor.org/rfc/rfc8628)
- 桌面会话随签发它的 origin 持久化。更换 origin 或遇到旧版无 origin 会话时在本地丢弃。读取账号状态只访问本地，设备码换到凭据并落盘后立即显示已登录，加入进度单独显示。
- 桌面只在加入或补读邮箱需要访问令牌时串行刷新。请求前写入轮换标记，重启见到标记则要求重新登录。仅收到 429 `rate_limited` 时恢复原会话并退避，其他失败要求重新登录。
- 桌面退出先清本地，再提交 `POST /v1/logout` 和 JSON `{refresh_token}`，访问令牌过期时也可用，无需刷新。服务端按 IP 限流，撤销该令牌所属的整条会话，未知或已撤销的令牌同样返回 204。只带有效 Bearer 的用法及网页 `POST /logout` 仍可用。网络中断或服务端返回失败时，桌面和 CLI 会提示本机已退出、服务端未确认，CLI 以非零状态退出。
- 电脑加入的两次请求均携带访问令牌。先 POST `/v1/computers/join/challenge`，提交 `{computerId}`，取得绑定当前账号和该电脑的 `{nonce, expires_in}`。挑战 5 分钟有效。签发分别按账号和 IP 限流，每个账号最多保留 10 个有效挑战，超限返回 429 `rate_limited`。
- 用电脑的 Ed25519 私钥签名 UTF-8 字符串 `tendhearth/account/v1/join:<accountId>:<computerId>:<nonce>:<sha256(name)>`。最后一段为请求中 `name` 原样以 UTF-8 编码的 SHA-256 小写十六进制。POST `/v1/computers/join` 传 `{computerId, name, nonce, pub, sig}`，其中 `pub` 和 `sig` 用无填充的 base64url。加入与兑换挑战在同一事务中完成。更新名称或重试加入需取得新挑战，成功时刷新 `last_seen_at`。移除电脑会作废该电脑已发出且尚未使用的挑战。
- 验证短码须提交发送表单返回的 `challenge`。每封邮件只能兑换一次，短码的 5 次尝试用尽后仍可用链接。链接在发码浏览器中打开确认页，提交同源表单后才兑换。每个邮箱加发码浏览器组合每小时最多发 5 封，同邮箱合计最多 15 封。发码记录保留一小时用于限流。`email_send_limits` 只存随机挑战 ID、邮箱 HMAC、浏览器摘要和发码时间。重认证过期、登出或删号会清除关联的验证凭据，限流记录仍按原发码时间定时清理。明确未发出时退还小时额度。
- 首次发码和重发均须通过 Turnstile。Siteverify 校验通过后才计入 IP 限流、创建验证码并扣发信额度。
- 邮件服务商返回完整的 4xx 时退该服务商月度额度并换下一家。本地配置导致未出站时直接换下一家。遇到 5xx、超时、网络中断或截断时保留额度和验证码，显示已发送并结束本次发码。所有候选均拒绝、未出站或额度不足时显示邮件暂时发不出去。

## App 内删除账号

- 账号开关启用后，在设置的账号页点「删除账号」。确认页说明会清除账号、登录方式、电脑目录、会话和关联的验证记录。已配对的设备继续可用，撤销配对在对应的电脑上操作。
- iOS 用原会话 Bearer 调用 `POST /v1/auth/apple/native/delete/challenge`，再向 `POST /v1/auth/apple/native/delete` 提交 Apple 的 identity token、授权码和挑战 nonce。Worker 核对原会话和已关联 Apple subject。
- 浏览器验证使用当前有效的 Bearer 调用 `POST /v1/device/code`，传 `{"purpose":"reauth"}`。码绑定发起会话及其账号，原会话撤销或过期就无法完成验证。激活页要求手抄 App 短码，随后必须完成和本次请求绑定的邮箱或 OAuth 登录。服务端跳过原来的网页会话 Cookie，Google 会先显示账号选择器。登录身份须已关联到发起请求的账号，账号不一致时浏览器和设备轮询都返回 `reauth_account_mismatch`。
- 回到 App 后带原 Bearer 和 `purpose: "reauth"` 轮询 `POST /v1/device/token`，只兑换一次。浏览器和原生两条路径均只返回 `{account_id, deletion_token, expires_in}`。App 核对账号 ID 后用原 Bearer 和 `{deletion_token}` 调用 `DELETE /v1/me`。收到 204 后清理本地账号会话，保留已有配对。若本地清理失败，只重试清理。
- 未收到 204 时向 `POST /v1/me/deletion-result` 提交原 `{deletion_token}` 查询回执，无需 Bearer。未确认时 App 在当前进程内保留同一操作标识，供用户重试。

## 首次部署

1. 在 Cloudflare 下分别为 staging 和 production 建 D1。把对应环境的 `TODO-create-with-wrangler` 替换成各自的数据库 ID，保留顶层本地占位。（2026-11-29 已建：`wechat-cc-account-staging`、`wechat-cc-account`，ID 已写进 `wrangler.toml`；两个环境的 Turnstile 小部件也已建，site key 已写进去，secret 在部署机的钥匙串。）
2. 在 Google Cloud 注册 Web OAuth 回调。在 Apple Developer 配置 Web Services ID、回调和 App Bundle ID。在配置使用的邮件服务商验证发件身份。SES 的 IAM 凭据只需发信权限。 [Google OpenID Connect](https://developers.google.com/identity/openid-connect/openid-connect) · [Apple 网页授权](https://developer.apple.com/documentation/signinwithapplerestapi/request-an-authorization-to-the-sign-in-with-apple-server) · [SES SendEmail](https://docs.aws.amazon.com/ses/latest/APIReference-V2/API_SendEmail.html)
3. 填写各环境变量并为各环境上传独立 secrets。以下以 staging 为例，对表中启用的 secrets 逐项执行上传。
4. 先在 staging 应用 D1 迁移并部署，确认自定义域名、真实 OAuth 回调、发信和 JWKS。验收后按同样顺序处理 production。

已有环境也按顺序配置 Worker secrets、应用迁移至 `0008_email_send_limits.sql`、部署新 Worker，再发布 App 并打开账号开关。先演练 staging。Worker 升级期间保持 App 账号开关关闭，`0007` 会清理旧流程的未完成重认证。

`0008` 无法在 SQL 里用 Worker secret 回填邮箱 HMAC。新 Worker 会合并计算旧版仍在 `email_codes` 中的发码记录。若旧环境已开放重认证，可提前一小时设置 `ACCOUNT_REAUTH_DISABLED=true`，让旧版重认证邮件先走完限流窗口，再升级并重新开放。

```sh
cd apps/account
bun x wrangler d1 create wechat-cc-account-staging
bun x wrangler secret put JWT_SIGNING_KEYS --env staging
bun x wrangler d1 migrations apply DB --env staging --remote
bun run deploy:staging
```

Google 只有 `gmail.com`、`googlemail.com` 或邮箱域与已签名的 `hd` 一致时，才按已验证邮箱合并。其余 Google 身份和 Apple 私密转发地址都按各自的提供方 subject 隔离。 [Google 对第三方邮箱的说明](https://developers.google.com/identity/sign-in/web/backend-auth)

## App 删号与回滚

重认证凭据最长 10 分钟，只能由发起操作的 Bearer 会话用于删号。事务内核对活会话、写入 10 分钟回执、删除账号及关联记录并消费凭据。回执只留操作凭据的哈希、事务随机标识、到期时间和 Apple 手动撤销提示位。

Apple 换码校验签名、client 与 subject 后，在 D1 的 `apple_credentials` 中按账号、subject 和 client 保存加密的 refresh token。网页用 Services ID，原生用 Bundle ID。删号事务级联删除这些账号凭据，仅把匹配已关联 subject 的密文、client 和随机操作摘要移到 `apple_revocations`。立即尝试撤销，失败每约 15 分钟重试，任务成功即删除，最迟 24 小时停止重试并由定时任务清除。没有可用凭据时 App 显示手动撤销路径。 [Apple TN3194](https://developer.apple.com/documentation/technotes/tn3194-handling-account-deletions-and-revoking-tokens-for-sign-in-with-apple)

回滚顺序：

1. 用支持本流程的 Worker 设置 `ACCOUNT_REAUTH_DISABLED=true`，等配置全量生效，并关闭 App 删号入口。已完成操作仍可查询回执。
2. 在对应 D1 事务中清除 `native_delete_challenges`、`deletion_grants`，以及 `device_auth WHERE reauth_session_id IS NOT NULL`。关联 OAuth 和邮件验证凭据由触发器清理。保留 `0006` 至 `0008` 及撤销队列，保留能运行撤销任务和定时清理 `email_send_limits` 的 Worker。
3. 回滚到保留上述拒绝逻辑的 Worker。普通激活和兑换应排除重认证行。即使更早的普通激活 SQL 忽略标记，D1 也会拒绝把重认证行设成普通的 `approved` 状态。避免回到旧版 DELETE 仍接受普通登录会话的 Worker。

## 已知限制

删号前已发起、删号后才回来的登录会建一个新的空账号。这里指普通登录。删号重认证回调绑定原会话，账号删除后即失效。

Google Workspace 地址被回收再分配时，签名的 `hd` 无法区分前后两任持有人。上线前若要隔离，合并时须由已有账号明确授权。

## 上线前待办

- [x] 建独立的 staging 和 production D1 及 Turnstile 小部件。数据库 ID、站点公钥和生产公开配置已入库。Resend 验证了发件域名，staging 已部署过。
- [x] R2 设备授权先显示短码对应的目标设备名，再要求确认。R3 发码和重发均经 Turnstile。R7 短码依赖原发码页面的挑战 ID，保留现有限制。
- [x] D 步更新 App 隐私说明、设置文案与守卫。
- [x] App 内删号已接入单用途重认证凭据,删号时撤销 Apple 授权(#1160)。R4 的刷新结果不明时，客户端仍需要重新登录来恢复会话。
- [x] 核对或上传 production 独立 secrets，按上面的变量表核对启用项。给 production D1 应用全部迁移，部署 production Worker，核对自定义域名、JWKS、Turnstile、Resend 和真实 OAuth 回调。(2026-12-20:随机三把由 `generate-secrets` 生成;服务商四把从部署机钥匙串 `tendhearth-account-*` 与 Sign in with Apple 的 p8 写入;GitHub 令牌补了 D1 Write;0001–0008 已应用,版本 ddd4c4d4,`/login` 200、JWKS 1 把。Turnstile、Resend 和真实登录随真机验收。)
- [ ] 生产中继 12-14 已更新到 `a73cd056`(#1216,含 `/v2/join`)。确认当前在线 daemon 能声明加入能力并完成端到端加入。核对 APNs 和生产中继监控。
- [x] 将 Google Web OAuth 发布给生产用户，核对生产回调。核对 Apple Web Services ID、原生 Sign in with Apple 能力与签名描述文件。(2026-12-20:Google 后台 In production、External;两个环境的 Google 与 Apple 回调都被接受,对照的未登记回调 Apple 回 403;`com.tendhearth.app` 有 Sign in with Apple。Xcode 托管的描述文件在出包时重新生成。)
- [ ] 将通知扩展 App ID `com.tendhearth.app.notify` 加入 `group.com.tendhearth.app`，刷新描述文件并检查签名产物的 entitlements。(2026-12-20 主人已在开发者后台勾上 App Groups;签名产物的 entitlements 待 build 10 核对。)
- [x] 删号请求(主人 2026-12-19 定):主人处理;写信删号只受理从账号邮箱发来的请求;30 天内答复并完成删除。隐私页中英文已写明,送审说明照此填。R4 服务端另要求十分钟内直接登录才可在 App 内删号。
- [ ] 随 D 步发布中英文隐私页。用 `TENDHEARTH_ACCOUNT_ENABLED=1` 构建 TestFlight 验收包，再按发布安排开放桌面开关。(2026-12-20:隐私页已发布到 `cc.tendhearth.com/privacy/`,tendhearth-pages 版本 6540c157;TestFlight build 10 在出。)
- [ ] 真机验收。跑 Apple、Google、邮箱三种登录和重新登录。升级时验证旧扫码配对，退出或删号后验证旧配对与单独撤销。分别从桌面、已配对手机、主人微信允许新手机，并核对拒绝、过期及断线恢复。连接两台电脑，切换后验证会话和通知归属。用生产 APNs 检查通知扩展在后台解密，点普通通知和加入审批通知都进入正确的电脑。最后再用关闭开关的构建验扫码。
