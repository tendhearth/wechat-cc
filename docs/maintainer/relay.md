# 官方中继 v2(apps/relay)

> **维护者高级说明，不对外。** 用户在桌面点「连接手机」即可开通；以下部署与手动配置只用于维护和测试。

## 1. 这是什么

手机 app / 手机网页与家里电脑上的 daemon 之间,需要一个公网上的「会合点」。官方中继 v2 就是这个会合点:一个跑在 Cloudflare Workers 上的服务(每个 daemon 一个 Durable Object),转发加密后的实时通道,并在手机不在线时替 daemon 发 APNs / FCM 推送。它看不到明文。代码在 `apps/relay/`,协议在 `packages/protocol/`。

- 设计:`docs/superpowers/specs/2026-09-30-relay-cloudflare-push-design.md`
- 计划:`docs/superpowers/plans/2026-09-30-relay-cloudflare-push.md`
- 老中继(VPS,`relay/`)的 `/tunnel/*` 与协议 v1 一起在 2026-10-25 退休(架构终态 F4),代码已删;VPS 上只剩 mailbox。手机网页、公网壳页、原生 App 现在都只走这里的 `/v2/phone`。

主机名:生产 `relay.tendhearth.com`,staging `relay-staging.tendhearth.com`。

## 2. 本地

```bash
cd apps/relay
bun run typecheck
bun run test          # workerd 单测
bun run test:e2e      # node + 本地 workerd(wrangler unstable_startWorker)+ daemon 模块
bunx wrangler dev     # 本地起服务;本地连不了 APNs(workerd#4841)
```

wrangler 会在 `apps/relay/.wrangler/` 留临时目录,已在 `.gitignore`。

## 3. 部署

- dev 推了 `apps/relay/**`、`packages/protocol/**` 或 `relay/pset.src.html` ⇒ `Relay deploy` 工作流自动部署 **staging**(环境 `relay-staging`)。
- 生产:GitHub Actions → Relay deploy → Run workflow → `target: production` → 在 `relay-production` 环境批准。
- 部署前跑 typecheck + 单测;部署后轮询 `https://<host>/healthz`,直到返回的 `version` 等于本次提交前 8 位(`RELAY_VERSION`)。
- 健康检查之后,工作流自己再跑一遍冒烟(`scripts/relay-smoke.ts`,见第 5 节):拿一个现造的身份经刚部署的那台中继走一个真来回。连不上会重试,三次都没过这一轮就红。**红了不会自动回滚** —— 部署已经生效,要不要退由人定(下一条)。回滚之后也跑同一遍,看的是「现在的客户端和换回去的中继对不对得上」。
- 回滚:GitHub Actions → Relay deploy → Run workflow → `target: production`、`action: rollback` → 在 `relay-production` 环境批准。它不构建、不跑测试,让 Cloudflare 把流量切回最新版本的前一个版本(要指定版本就填 `version`,版本 id 在那次部署的日志里),然后等 `/healthz` 正常、且 `version` 确实换了才算成。和部署过同一道审批,所以能批准上线的人就能回滚,不用找一台登录过 Cloudflare 的电脑。
  - 在登录过 Cloudflare 的电脑上也可以手敲:`cd apps/relay && bunx wrangler rollback --env production`。
  - `wrangler.toml` 的 `[[migrations]]`(Durable Object 迁移)变过的两个版本之间换不回去,wrangler 会直接拒绝;改迁移的那次上线没有这条退路。
  - 同一个提交部署过两次时,换回去以后 `version` 不变,工作流的最后一步会红;这时以 wrangler 那一步的输出为准。
- **部署和回滚都不会把连着的电脑、手机踢下线**(2026-12-14 实测,和以前不一样)。Cloudflare 从 2026-10-30 起缺省推迟更新 Durable Object 的代码:一个房间等到休眠(大约 10 秒没有事件)才换成新代码,最多推迟 300 秒;经休眠接口接进来的 WebSocket 在这当中一直连着([Durable Objects code updates](https://developers.cloudflare.com/durable-objects/deployments/durable-objects-code-updates/))。这带来三件事:
  - 部署之后 daemon 的日志里**不会**出现 `relay socket closed` 和新的 `relay v2 login ok`。这是正常的,不说明它没用上新版本,也别拿「看到重连」当验收。
  - 部署后的 5 分钟里,入口已经是新代码,某个房间可能还在跑旧代码。入口和房间之间的改动要前后都兼容。
  - 所以验收(第 5 节)要在部署满 5 分钟之后再跑一遍,那一遍才说明「带着旧数据的老房间在新代码上是好的」。
  - 这是平台缺省,`wrangler.toml` 里没有配。要所有房间立刻换(会断开全部连接),给 `wrangler deploy` / `wrangler rollback` 加 `--durable-objects-code-update-mode immediate`。
- **2026-12-14(UTC)正式环境从 10-14 的 `76b8dae1` 更新到 `a73cd056`**,中间隔着主备纪元、`/v2/join`、壳页分享链接等改动。照这个顺序做的,下次可以照抄:
  1. 在 staging 上先走一遍回滚(`action: rollback`,`33540fb6` → `7f3378ce`,`/healthz` 的版本确实换了),再部署回来。回滚这条路是那天才加的(#1216),第一次真的跑。
  2. 拿一个现造的身份,用 daemon 真正的隧道客户端和手机侧协议库,经 staging 走一个来回(登录、手机请求到达并返回、不认识的令牌被拒)。同一个脚本先对着旧的正式环境跑过,证明脚本本身是对的。脚本是 `bun scripts/relay-smoke.ts wss://<中继主机>`,不碰真实的 daemon 和设备。
  3. 看主脑上没有在跑的会话和交办,再发起 `target: production`,在 `relay-production` 批准。从批准到 `/healthz` 报新版本 53 秒。
  4. 部署后马上、以及满 5 分钟后,各在主脑上跑一次 `selftest phone`,两次都是 18 项全过;主脑和「手」的连接全程没断。
  5. 设仓库变量 `RELAY_WATCH=on`,手动跑了一次巡检,绿。`CF_ANALYTICS_TOKEN` 还没设,所以巡检目前只看 `/healthz`,推送失败率那一步是跳过的。
  - 没验的:没有拿真手机在外网点一遍(自检走的是同一条中继路径,但不是真 App);主备(纪元)那套在正式环境上没有人用过,主脑仍是单机登录。
- 手动部署一律带 `--env staging` / `--env production`。`wrangler.toml` 顶层 `name` 是 `wechat-cc-relay-dev`,不带 `--env` 的裸 `wrangler deploy` 只会建出一个无路由的 dev worker,覆盖不了生产。
- **按 IP 限速(Worker 内,随部署生效,不用手动配)**:spec §6「按 IP 限制连接尝试」落在 Worker 里——Workers Rate Limiting 绑定 `IP_LIMIT`(`wrangler.toml` 的 `ratelimits`,staging `namespace_id = "1101"`、production `"1001"`,各自计数),按 `CF-Connecting-IP` 计 **60 次 / 10 秒**,只管 `/v2/` 路径;超了回 **429** + `Retry-After: 10` + `{"error":"rate_limited"}`。代码 `apps/relay/src/ip-limit.ts`。房间里的限额只管已知 id 的单个房间,挡不住一个 IP 狂开连接 / 扫 id,这一层就是补这个的。
  - 不记 IP、不记 `?id=`(spec §7):超限只打一个不带标识的 Analytics 计数 `ip_rate_limited`。
  - 没绑(本地 `wrangler dev`、裸顶层配置)或拿不到客户端 IP ⇒ 不限;绑定自己出错 ⇒ 放行。计数按机房本地、最终一致,不是精确账本。
  - `period` 只能 10 或 60;改了要同步 `IP_LIMIT_RETRY_AFTER_S`。`namespace_id` 是账号内唯一的正整数字符串,新环境别复用。
  - **为什么不用 WAF 限速规则**:区域 `tendhearth.com` 是 Free 计划,只允许 **一条** rate limiting rule,已经给更新源 `dl.tendhearth.com` 用掉了。升到付费计划后可以**另加**一条 WAF 规则当外层(表达式 `http.host in {"relay.tendhearth.com" "relay-staging.tendhearth.com"} and starts_with(http.request.uri.path, "/v2/")`,按 IP、60 次 / 10 秒、Block 60 秒)——它在 Worker 之前拦,不计 Worker 请求数;但这是可选加固,Worker 内这层不要因此拿掉。
- 巡检:`Relay watch` 每小时查生产 `/healthz`(非 200 或 `ok!=true` 即失败,GitHub 发失败邮件),并用 Analytics Engine SQL API 查过去 1 小时 `push_ok` / `push_fail`:`fail ≥ 20` 且 `fail/(ok+fail) > 0.5` 即失败。没设 `CF_ANALYTICS_TOKEN` 时只跳过后一步并打印提示。

## 4. Secrets(只列名字)

Worker(每个环境各设一次):

```bash
cd apps/relay
bunx wrangler secret put <NAME> --env staging      # 或 production
```

`APNS_KEY_P8`、`APNS_KEY_ID`、`APNS_TEAM_ID`(`9Y6JAPDP7A`)、`APNS_TOPIC`、`FCM_SERVICE_ACCOUNT`、`ANDROID_CERT_SHA256`(可选;逗号分隔的安卓签名 SHA-256,见第 9 节)。

GitHub:
- secret `CLOUDFLARE_API_TOKEN`(Workers Scripts Edit + Workers Routes Edit + Account Read;两个环境各一份或共用)
- secret `CF_ANALYTICS_TOKEN`(Account Analytics Read,仅巡检用)
- variable `CLOUDFLARE_ACCOUNT_ID`
- environments:`relay-staging`、`relay-production`(后者配 required reviewers)

## 5. 验收

```bash
wechat-cc selftest phone --executor cursor --relay v2
```

在**日常那台 daemon 所在的机器**上跑(2026-12-07 起是主脑,用装好的包里的 CLI;`--executor` 取那台配了的执行者)。它配一台一次性设备经真中继连回 daemon,走完配对、订阅、推送凭据、撤销,收尾会撤销这台设备;日志里最后那行 `frame auth failed … dropped` 是「撤销后的令牌连不上」那一项,是预期的。中继部署后要跑两遍:马上一遍,满 5 分钟再一遍(原因见第 3 节)。

冒烟脚本在每次部署和回滚之后由工作流自动跑(2026-12-14 起);不想动日常那台 daemon、或者要在上线**之前**看 staging 时,也可以手动跑:

```bash
bun scripts/relay-smoke.ts wss://relay-staging.tendhearth.com
```

它拿一个现造的身份,用 daemon 的隧道客户端和手机侧的协议库经那台中继走一个来回(电脑登录、手机请求往返、不认识的令牌被拒)。它新建的房间一上来就是新代码,所以验不了「老房间换到新代码以后好不好」,那一项还是要靠上面的 `selftest phone`。

## 6. 过渡(已结束)

v2 **默认关**:daemon 只有在 `agent-config.json` 里 `remote_tunnel: true` 且显式设了 `relay_v2_url`(非空)才开远程。没设 `relay_v2_url` ⇒ 远程关(日志 `relay_v2_url is not set — remote off this boot`)。想让某台 daemon 先走 staging:设 `"relay_v2_url": "wss://relay-staging.tendhearth.com"` 后重启 daemon。

2026-10-25 主人定:老中继隧道与协议 v1 直接退休,不等生产中继(架构终态 F4)。daemon 不再连老中继、不再说 v1;还指着老中继的网页(`t…` id)提示「连接方式升级了，请在电脑上重新扫码配对」。发版顺序见下面第 8 节「F4 发版顺序」。

## 7. 排障

| 现象 | 原因 / 处理 |
|---|---|
| `login_failed` | 身份文件(`relay-identity.json`)不对或被换过。挑战签名不看时间,所以不是时钟问题。 |
| `not_configured` | Worker 的 secrets 没设(见第 4 节)。**刚设完也会这样**:已在跑的房间(Durable Object)还拿着设之前的 env,健康检查却已显示 `apns:true`。等 daemon 的中继连接断开重连一次(日志 `relay v2 login ok`)再测;2026-10-01 设 staging 时实测如此。 |
| `InvalidProviderToken` | APNs:`.p8` / key id / team id 不对。 |
| `DeviceTokenNotForTopic` | `APNS_TOPIC` 与 app 的 bundle id 不符。 |

## 8. 上线前后必读 / go-live notes

- **首次部署前:先开 Workers Analytics Engine(账号级,一次)**:`wrangler.toml` 两个环境都绑了 `analytics_engine_datasets`(`METRICS`)。账号没开 Analytics Engine 时 `wrangler deploy` 直接失败,报错码 **10089**。到 Cloudflare 控制台 → Workers & Pages → Analytics Engine,点一次启用即可(数据集会在第一次写入时自动建)。**别为了让部署过去而删掉这个绑定**——巡检的 `push_ok` / `push_fail` 和 `ip_rate_limited` 计数都靠它。
- **上线步骤(顺序不能反)**:① 生产 Worker 部署完、secrets 设好、`https://relay.tendhearth.com/healthz` 正常;② 按 IP 限速随部署自带(第 3 节,Worker 内的 `IP_LIMIT`,无需手动配);③ 再在 `agent-config.json` 设 `"relay_v2_url": "wss://relay.tendhearth.com"` 并重启 daemon(`self deploy`)。设了之后 daemon 会把新生成的链接、`/m` 页的 REMOTE、手机上存的 `ccRemote` 全部切到 v2 中继(`r…` id)。没设这个键时 daemon 不开远程(老中继 2026-10-25 已退休)。
- **id 变化**:daemon id 从 `t…` 变 `r…` 时,手机网页里按 id 存的浏览器缓存(首页缓存、附件 / 事项 / 条目草稿)会被孤立一次——预期行为。
- **自建中继**:`remote_relay_url`(自建的老中继)随 v1 退休,daemon 不再用它(还读得进,不报错);自建者改部署 `apps/relay`,设 `relay_v2_url`。
- **身份文件损坏**:`relay-identity.json` 损坏的 daemon 这次不开远程(日志 `relay v2 disabled this boot: relay_identity_corrupt`;桌面「连接手机」显示 relay_unavailable)。修好它,或有意删掉(= 新身份,手机要重新配对)。
- **F4 发版顺序(2026-10-25,v1 退休)**:① 先部署中继 Worker(staging,然后 production;`apps/relay` 代码没变,变的是它打包的 `relay/pset.html` —— 新壳页说 v2;老 daemon 本来就会说 v2,所以新壳页对新老 daemon 都能用);② 再 `self deploy` daemon(停说 v1、停连老中继;网页由 daemon 自带,跟着一起换成 v2);③ 最后(可选)VPS:把 `relay/server.ts` 换成新版(只剩 mailbox,`/tunnel/*` 404),并把 VPS 静态目录里的 `pset.html` 换成新生成的那份 —— 老主屏图标打开时直接显示「连接方式升级了，请在电脑上重新扫码配对」,而不是一直「连回你的电脑…」。① 不能晚于 ②:daemon 先停 v1 时,还没换的老壳页取不到页面(daemon 回 upgrade_required,老壳页只会显示「连接出错」)。注意 staging 是「推 dev 自动部署」(第 3 节):标准回路里 `self ship` 在 `git push origin dev` 之前,照做的话 ① 会晚于 ②。F4 这一次请先推 dev、等 `Relay deploy` 把 staging 部署完(`/healthz` 的 `version` 等于这次提交),再 `self ship`;(这一段是 10-25 当时的状况:那时主人的 daemon 指着 staging。2026-12-14 核对:主脑指着正式环境 `relay.tendhearth.com`,正式环境已经是 F4 之后的代码和新壳页,见第 3 节的记录。)
- **不要双开**:绝不要让两个 daemon 用同一份 `relay-identity.json`——它们会互相顶掉(关闭码 4000,带退避)。
- **开关(首次运行前做完)**:先在 GitHub 建好环境 `relay-staging` 和 `relay-production`(后者要设 required reviewer = 主人,并把 deployment branch policy 限制为 dev / master),再设仓库变量 `RELAY_DEPLOY=on`(打开部署工作流);中继上线后再设 `RELAY_WATCH=on`(打开每小时巡检)。变量没设时两个工作流的作业是跳过状态,不会红、不会发邮件。
- **手机 app 的推送**需要:中继 v2 上线且 daemon 设了 `relay_v2_url`(否则 app 设置页显示「电脑还没用上 Tendhearth 中继」)、Worker 的 APNs / FCM secrets(第 4 节)。开发构建登记的是 `apns_sandbox`,TestFlight / 商店是 `apns`。

## 9. 通用链接 / App Links(plan 7a)

- Worker 在两个主机上都发 `/.well-known/apple-app-site-association`(appID `9Y6JAPDP7A.com.tendhearth.app`,只覆盖 `/pset`、`/pset/*`)与 `/.well-known/assetlinks.json`(`com.tendhearth.app`)。代码 `apps/relay/src/well-known.ts`。
- 安卓指纹:Play Console → 应用完整性 → 应用签名密钥证书的 SHA-256(EAS / 上传密钥的也加上),逗号分隔:`bunx wrangler secret put ANDROID_CERT_SHA256 --env staging`(production 同理)。格式必须是冒号分隔的 32 字节大写十六进制,畸形项会被丢掉。没设时 assetlinks 是 `[]`,安卓扫码照旧开网页壳。
- 自查:`curl -sI https://relay.tendhearth.com/.well-known/apple-app-site-association`(200、`application/json`、无重定向);`curl -s https://relay.tendhearth.com/.well-known/assetlinks.json`。Apple 走自己的 CDN 缓存 AASA,改完可能要等;开发构建可在设备「开发者 → 关联域名开发」里绕过。
