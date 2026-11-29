# Tendhearth 账号服务

账号服务在 `apps/account`，使用 Cloudflare Worker 和 D1。线上入口是 `https://account.tendhearth.com`，预发布入口是 `https://account-staging.tendhearth.com`。这两个环境各用自己的 D1、密钥、OAuth 客户端配置和 IP 限流命名空间。

## 本地运行

先在仓库根目录执行 `bun install --frozen-lockfile`，再运行以下命令。测试在本地 workerd 中通过正式迁移建 D1，Apple、Google、Resend 和 SES 都由假服务响应。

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
| `JWT_ACTIVE_KID` | 当前签名钥匙的 `kid`。 |
| `GOOGLE_CLIENT_ID`、`GOOGLE_AUTHORIZE_URL`、`GOOGLE_TOKEN_URL`、`GOOGLE_JWKS_URL` | Google Web OAuth 客户端和端点。授权回调为当前 origin 加 `/login/google/callback`。 |
| `APPLE_CLIENT_ID`、`APPLE_BUNDLE_ID`、`APPLE_TEAM_ID`、`APPLE_KEY_ID` | Apple Web Services ID、iOS App Bundle ID、Team ID 和签名密钥编号。授权回调为当前 origin 加 `/login/apple/callback`。 |
| `APPLE_AUTHORIZE_URL`、`APPLE_TOKEN_URL`、`APPLE_JWKS_URL` | Apple 授权、换码和公钥端点。 |
| `MAIL_FROM`、`MAIL_PROVIDERS` | 已在服务商验证的发件人地址和发送顺序，例如 `resend:3000,ses:0`。0 表示不限。按 UTC 月计已成功发送的量，达到额度的九成切换。 |
| `RESEND_URL`、`SES_URL`、`SES_REGION` | 邮件 API 地址及 SES 签名区域。SES URL 路径固定为 `/v2/email/outbound-emails`。 |

| Secret | 格式 |
| --- | --- |
| `JWT_SIGNING_KEYS` | 一或两把 Ed25519 私钥 JWK 的 JSON 数组。每项包括 `kty=OKP`、`crv=Ed25519`、`x` 和唯一的 `kid`。签名用的私钥项还须包括 `d`。 |
| `EMAIL_CODE_SECRET` | 独立随机 secret，用 HMAC 保护六位验证码。 |
| `GOOGLE_CLIENT_SECRET` | Google Web OAuth 客户端 secret。 |
| `APPLE_PRIVATE_KEY` | Sign in with Apple 私钥，PKCS#8 PEM（保留换行）。 |
| `RESEND_API_KEY` | 启用 Resend 时填写。 |
| `SES_ACCESS_KEY_ID`、`SES_SECRET_ACCESS_KEY`、`SES_SESSION_TOKEN` | 启用 SES 时填写 IAM 凭据。临时凭据还需要 session token。 |

轮换 JWT 密钥时，先加入新钥匙并发布两把公钥，再切换 `JWT_ACTIVE_KID`。旧钥匙停止签名至少 15 分钟并留出时钟偏差后再移除旧钥匙。

## 客户端约定

- 网页登录设置 30 天的 `HttpOnly; Secure; SameSite=Lax` 会话 Cookie。Apple 网页回调另用 10 分钟、限此次 OAuth 流程的 `SameSite=None` Cookie 绑定 `state`。
- 原生 Apple 客户端先 POST `/v1/auth/apple/native/challenge`。将返回的 `nonce` 原样设为 Apple 请求的 `nonce`，再提交 `{identityToken, nonce}` 到 `/v1/auth/apple/native`。访问令牌有效 15 分钟，刷新链有效期为初次签发后 30 天。客户端须串行刷新，并丢弃已经用过的刷新令牌。
- 桌面用 `POST /v1/device/code` 取得设备码并打开 `verification_uri_complete`。用 `POST /v1/device/token` 提交 `device_code`，收到 `slow_down` 后每次都把轮询间隔加 5 秒，直到授权终止。 [RFC 8628](https://www.rfc-editor.org/rfc/rfc8628)
- 电脑加入时把 `ts` 作为 Unix 秒整数，`pub` 和 `sig` 用无填充的 base64url。相同账号可以重试加入，`last_seen_at` 由成功加入操作更新。
- 验证码表单绑定本次发送的邮件。链接需要发码浏览器的 Cookie。每封邮件的验证码和链接共享一次兑换。没有登录的数据会按有效期定时清理，发码记录保留一小时用于限流。

## 首次部署

1. 在 Cloudflare 下分别为 staging 和 production 建 D1。把对应环境的 `TODO-create-with-wrangler` 替换成各自的数据库 ID，保留顶层本地占位。
2. 在 Google Cloud 注册 Web OAuth 回调。在 Apple Developer 配置 Web Services ID、回调和 App Bundle ID。在配置使用的邮件服务商验证发件身份。SES 的 IAM 凭据只需发信权限。 [Google OpenID Connect](https://developers.google.com/identity/openid-connect/openid-connect) · [Apple 网页授权](https://developer.apple.com/documentation/signinwithapplerestapi/request-an-authorization-to-the-sign-in-with-apple-server) · [SES SendEmail](https://docs.aws.amazon.com/ses/latest/APIReference-V2/API_SendEmail.html)
3. 填写各环境变量并为各环境上传独立 secrets。以下以 staging 为例，对表中启用的 secrets 逐项执行上传。
4. 先在 staging 应用 D1 迁移并部署，确认自定义域名、真实 OAuth 回调、发信和 JWKS。验收后按同样顺序处理 production。

```sh
cd apps/account
bun x wrangler d1 create wechat-cc-account-staging
bun x wrangler secret put JWT_SIGNING_KEYS --env staging
bun x wrangler d1 migrations apply DB --env staging --remote
bun run deploy:staging
```

Google 与其他登录方式按已验证邮箱合并。Google 的第三方邮箱声明可能早于邮箱归属变更，这会影响自动合并的安全性。Apple 私密转发地址按 Apple subject 隔离。跨服务商切换时，超时可能发生在第一家已接受邮件之后，两家都可能投递同一个验证码。 [Google 对第三方邮箱的说明](https://developers.google.com/identity/sign-in/web/backend-auth)
