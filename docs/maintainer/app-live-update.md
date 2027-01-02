# 手机界面热更新

改的只是画面(`apps/app/src`、共用包)⇒ 不用出新包,发一次更新,手机自己换上。动了原生 ⇒ 照旧走 `scripts/testflight.sh` 出包。

```bash
bun scripts/app-update.ts publish --check   # 打包、签名,不上传(十几秒)
bun scripts/app-update.ts publish           # 真发:所有装了同一代号包的手机都会收到
```

- **发的是 HEAD**,有没提交的改动就拒绝。
- **手机什么时候换**:打开 App、或切回来时(十分钟内只查一次)在后台下好;下次重新打开自动换上,想马上换就点首页那行「界面有新版。换上」。正写着话时不提示。设置 › 关于里能看到正在用哪一份。
- **退回**:在想退回的那个提交上再 `publish` 一次。新界面一打开就崩时,`expo-updates` 自己会退回上一份。
- **原生变了就发不出去**:`apps/app/native.json` 记着这一代原生部分的校验值,`publish` 先比。变了会列出差在哪,这时把 `app.json` 的 `buildNumber` 加 1,跑 `bun scripts/app-update.ts native --write`,提交,再出新包。代号(`runtime`)变了,旧包不会收到新界面。
- **只认我们签的**:私钥在发布那台的 `~/.private_keys/tendhearth-app-update/`(不进仓库),证书 `apps/app/certs/app-update.pem` 编在包里。私钥丢了 ⇒ 换一对,再出一次新包。
- 放在下载站的 `app/` 下:`app/assets/<内容校验值>` 放过就不改、不删;`app/ios/<代号>/manifest` 是最新那张单子。

两处和 Expo 现成做法不一样:

1. 下载站是静态的,加不了 `expo-protocol-version` 响应头;`patches/expo-updates@*.patch` 让缺这个头时按 1 算。签名照查。升级 `expo-updates` 要把补丁带过去。
2. `@expo/fingerprint` 在这个仓库里**算不出**依赖目录的校验值,也不报错。`scripts/app-update-lib.ts` 的 `nativeSources` 改认包名、版本和补丁内容。

只有 TestFlight 那条线打开(`TENDHEARTH_LIVE_UPDATE=ios`)。安卓还没有,开之前更新地址要先分开。
