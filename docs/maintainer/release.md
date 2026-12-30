# 发版(桌面 + 自动更新源)

> 2026-09-27 首版。此前整条链只写在三个 workflow 的头注释里,`roadmap` 把「发版管线」链到 `deploy.md`(那页讲的是本机换 sidecar)。

`self deploy`([deploy.md](deploy.md))是**本机**换 sidecar;这页是**给用户**发版。两者共用同一个版本号(`scripts/version-consistency.guard.test.ts` 钉住四处 + `Cargo.toml`)。

## 一次发版要人做的四件事

| # | 人做什么 | 机器接着做什么 |
|---|---|---|
| 1 | 在 dev 上把版本号升到 X.Y.Z(根 `package.json`、`apps/desktop/package.json`、`apps/desktop/src-tauri/tauri.conf.json`、`apps/desktop/src-tauri/Cargo.toml`;`bun --bun vitest run scripts/version-consistency.guard.test.ts` 绿),写 `docs/releases/desktop-vX.Y.Z.md`,合进 master(squash PR) | — |
| 1.5 | **squash 合进 master 之后,立刻在 dev 上补一条簿记合并**:`git merge -s ours --no-ff origin/master -m "chore: 记录 #NN 的 squash 已并入 dev(树不变,发版簿记)"` 然后推 dev。树不变,只是把 master 的 squash 提交挂成 dev 的祖先 | 少了这一步,下一次 dev→master 的 PR 会拿上一次的 merge base 比,两边都改过的文件全判冲突,GitHub 连 pull_request 作业都不跑(2026-09-27 PR #121 就是这样 CONFLICTING 的;#88–#93 每次都补了,#117 漏了) |
| 2 | 在 master 的发版提交上打 tag 并推:`git tag -a vX.Y.Z <sha> -m "desktop vX.Y.Z" && git push origin vX.Y.Z` | `mirror-desktop-tag.yml` 用 `RELEASE_PAT_WECHAT_CC` 把它镜像成 `desktop-vX.Y.Z`(GITHUB_TOKEN 推的 tag 不会触发下游 workflow,这是 v0.5.17 踩过的坑) |
| 3 | 到 Actions 里给 `Desktop Build` 的 `release-signing` 环境点**批准**(签名私钥挂在这个环境上,每次构建都要点) | `desktop.yml` 三平台构建(linux-x86_64 / macos-aarch64 / windows-x86_64;macOS Intel 跳过)→ 建 **Draft** Release 并挂产物 |
| 4 | 在 Releases 页检查 Draft(产物齐、说明对),点 **Publish**;随后再给 `Publish Update Channel` 的 `release-signing` 点一次批准 | `publish-update.yml` 用 release 自己的资产跑 `scripts/publish-update.ts --from-dir … --no-github`,生成 `latest.json` 上传 R2(`dl.tendhearth.com/wechat-cc/latest.json`;只发 darwin-aarch64 + windows-x86_64;每平台留 3 版)。老用户的 Tauri updater 从此看到新版 |

补发(某次 R2 令牌过期):Actions → `Publish Update Channel` → Run workflow,填 `desktop-vX.Y.Z`。

## 两道批准是有意的;谁来点是主人的事

签名私钥 = 让所有已安装 app 自动下载并运行任意代码的钥匙;R2 令牌 = 决定所有已安装 app 该装哪个版本。都挂在带必需审批人(`ggshr9`)的 `release-signing` 环境上,每次取用留痕。**环境门本身不要拆掉。**

2026-09-27 主人定:批准可以由主人机器上的助手(Claude Code / Codex)用主人自己的 gh 凭据经 API 通过(`POST /repos/{owner}/{repo}/actions/runs/{run_id}/pending_deployments`,`environment_ids` 取 `release-signing` 的 id,`state: approved`),Publish 也可由助手 `gh release edit <tag> --draft=false`。安全属性没变 —— 仍然要主人的凭据,别人往分支推的 workflow 拿不到 —— 只是主人不必亲手点。前提:助手在做之前把「要发什么、产物齐不齐」报给主人一次。

## 签名证书(要主人每年换一次)

现在这张 `Developer ID Application`(Nate Gu & Co LLC)**2027-02-01 22:12 GMT 到期**:签发它的苹果旧机构那一刻整个停用。之后没有新证书就签不了新的 Mac 版本:公开发版、`self ship-to`、`own-app.sh` 都停。已经装着的不受影响,前提是签名时带了安全时间戳(2026-12-30 查过,家里那台和 MacBook 上的整包和主程序都带)。我们不发 `.pkg`,苹果说的「旧安装包装不上」和我们无关。TestFlight 用的不是这张证书。

以后每年都要换:新机构 G2 发的证书只有一年。`own-app.sh build` 在到期前 45 天开始提醒。

只有开发者账号的 Account Holder 能做:

1. 在签名的那台 Mac 上开「钥匙串访问」→ 证书助理 → 从证书颁发机构请求证书 → 存到磁盘(私钥留在这台的登录钥匙串里)。
2. [Certificates, Identifiers & Profiles](https://developer.apple.com/account/resources/certificates/list) → ＋ → Software 下的 **Developer ID Application**。问签发机构时选 **G2 Sub-CA (Xcode 11.4.1 or later)**,选别的可能又拿到一张 2027-02-01 到期的。
3. 上传刚才的请求,下载证书,双击装进登录钥匙串。

其余助手能接着做:

4. 核对新证书:`security find-certificate -a -c "Developer ID Application" -p` 拆开看,新的那张签发者带 `OU=G2`、到期约在一年后,而且在 `security find-identity -v -p codesigning` 里(说明私钥也在)。
5. 本机脚本挑的是列出来的第一张有效证书,新旧同名并存时可能还在用旧的。两张都有效时先照常用;要提前切过去,就用新的那张的 SHA-1 签一份,跟装着的比 `codesign -d -r-`:一字不差才装(比的是「标识 + 团队」,换机构不该变,不变系统权限就不掉)。
6. CI 用的是 GitHub `release-signing` 环境里的 `APPLE_CERTIFICATE`(`.p12` 的 base64)和 `APPLE_CERTIFICATE_PASSWORD`:从钥匙串导出新的那张,要主人在场(会弹钥匙串密码),再用 `gh secret set --env release-signing` 更新。名字没变,`APPLE_SIGNING_IDENTITY` 不用动。GitHub 的 macOS 机器上已经装了 G2 的中间证书。
7. 旧证书不用吊销,让它自己到期。

出处:苹果 [换证书](https://developer.apple.com/help/account/certificates/replace-developer-id-certificates)、[旧机构到期通知](https://developer.apple.com/news?id=w4atic4c)(2026-12-30 读的)。

## 已知坑

- `wechat-cc update` **不读** `v*` tag,它比的是 `origin/<branch>`(`src/cli/update.ts`);`v*` tag 唯一的作用是被镜像成 `desktop-v*`。
- Windows 只在 CI 编译;签名与发布固定在 Mac / CI(Win32 给环境变量赋空串等于删除,tauri 签名步骤会挂死等密码)。
- `.sig` 是 minisign 签名、平台无关;曾被发版脚本的双层过滤丢掉过(2026-09-03,已修)。
- 产物名与平台映射在 `scripts/publish-update.platforms.ts`,守卫 `scripts/release-pipeline.guard.test.ts`。1.7.5 起 macOS 的 updater 包叫 `Tendhearth CC.app.tar.gz`(GitHub release 上空格变点:`Tendhearth.CC.app.tar.gz`),dmg 叫 `Tendhearth CC_<ver>_aarch64.dmg`;R2 对象名与 latest.json 形状不变,老客户端照常更新 —— 它们把新包原地装进 `wechat-cc.app`,app 首次启动再自己改名。见 [app-rename-migration.md](app-rename-migration.md)。Windows / Linux 产物名不变。
- 发版 workflow 的 bun 版本与 CI 一样钉死(2026-09-27 起,`scripts/ci-workflow.guard.test.ts`);别改回 `latest`。
- **Cloudflare R2 令牌会过期。** 2026-09-27 发 1.7.0 时 `release-signing` 环境的 `CF_API_TOKEN` 与本机钥匙串 `wechat-cc-r2` 都已失效(`/user/tokens/verify` 401),`publish-update` 作业「降级为本地暂存」还报绿,GitHub Release 发了、`latest.json` 还停在 1.6.5。现在 CI 带 `--strict`,再失效会直接红。换令牌:Cloudflare 后台 → API Tokens → 建一枚带 `Account · Workers R2 Storage · Edit` + `Account · Account Settings · Read` 的令牌 → 本机 `security add-generic-password -a "$USER" -s wechat-cc-r2 -w '<token>' -U` → `gh secret set CF_API_TOKEN --env release-signing` → Actions 里 `Publish Update Channel` → Run workflow 填 `desktop-vX.Y.Z` 补发。探令牌是否还活着:任何真实调用(`GET /accounts`)返回 success 即可,别只看 verify。
- **公证变量空串会触发公证**(2026-09-27):macOS 上环境变量设成空串不等于没设,tauri-bundler 看到 `APPLE_TEAM_ID` 就去公证。三个公证变量只在证书 import 成功后写进 `$GITHUB_ENV`。
- **`.app` 已公证不代表 DMG 外壳有 ticket**(1.7.8 / 1.7.9):打包后须对 DMG 单独 `xcrun notarytool submit --wait` 并 `xcrun stapler staple` 再上传,否则新用户断网首次打开会被拦;缺凭据时跳过,有凭据时失败必须让作业失败。
- **stable-diffusion.cpp 要带子模块克隆**(2026-09-27):`--depth 1` 不带 `--recurse-submodules` 时 `ggml/` 是空目录,macOS 构建在 CMake 处停。
