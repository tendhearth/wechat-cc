#!/bin/bash
# iPhone 包上 TestFlight:homebot 编译(不签名,那台没有钥匙),这台签名、上传。先把 apps/app/app.json 的 buildNumber 加 1 并提交。
#   scripts/testflight.sh build    把 HEAD 送到 homebot,后台开编(5 分钟上下)
#   scripts/testflight.sh status   编到哪了
#   scripts/testflight.sh upload   取回、签名、核对、上传,再把 homebot 上那份删掉(--fetch 只取回,--check 做到核对为止)
# 上传只到内部测试组;加进外部测试组要主人先点头。
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd); HOST=homebot-mac-mini; TEAM=9Y6JAPDP7A
N=$(plutil -extract expo.ios.buildNumber raw "$ROOT/apps/app/app.json"); R=/Users/homebot/ci/cc-ui-lab/testflight-$N
[[ $N =~ ^[0-9]+$ ]] || { echo "buildNumber 不对:$N" >&2; exit 1; }
fail() { echo "$1" >&2; exit 1; }

build() {
  git -C "$ROOT" diff --quiet HEAD || fail "有没提交的改动:编的是 HEAD,先提交"
  bun "$ROOT/scripts/app-update.ts" native || fail "原生部分变了:bun scripts/app-update.ts native --write,提交后再编"
  ssh "$HOST" "test ! -e $R" || fail "homebot 上已经有 testflight-$N:先 status,或把 buildNumber 加 1"
  ssh "$HOST" "mkdir -p $R/project && df -g $R | awk 'NR==2 && \$4<20 {exit 1}'" || fail "homebot 剩不到 20 GB"
  # 和 own-app.sh 用同一份 git 仓库:只送它没有的那点,不送整份源码
  local repo=/Users/homebot/ci/cc-ui-lab/own-app/repo.git
  git -C "$ROOT" -c core.hooksPath=/dev/null push -q "$HOST:$repo" "+HEAD:refs/heads/testflight"
  ssh "$HOST" "git --git-dir=$repo archive testflight | tar xmf - -C $R/project"
  ssh "$HOST" "cat > $R/build.sh; nohup nice -n 15 bash $R/build.sh $R > $R/build.out 2>&1 < /dev/null &" <<'REMOTE'
set -euo pipefail
R=$1; T=$HOME/ci/cc-ui-lab/app-tools; L=$T/ruby/lib/ruby; A=$(ls -d "$L"/3.3.0/arm64-darwin*)
LAB=$HOME/ci/cc-ui-lab
export HOME=$R/home CFFIXED_USER_HOME=$R/home TMPDIR=$R/tmp/; mkdir -p "$HOME" "$TMPDIR" "$R/logs"
# 原生依赖下一遍要十几分钟:React Native 的预编译包(放在 ~/Library/Caches)和 CocoaPods 的都各次共用
mkdir -p "$HOME/Library/Caches" "$LAB/testflight-cache/ReactNative"; ln -s "$LAB/testflight-cache/ReactNative" "$HOME/Library/Caches/ReactNative"
export RUBYLIB=$L/3.3.0:$A:$L/site_ruby/3.3.0 GEM_HOME=$T/gems GEM_PATH=$T/gems DYLD_LIBRARY_PATH=$T/libyaml/lib
export PATH=$T/ruby/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8 COCOAPODS_DISABLE_STATS=true EXPO_NO_TELEMETRY=1
export CP_HOME_DIR=$R/cache/cocoapods CP_CACHE_DIR=$LAB/testflight-cache/pods BUN_INSTALL_CACHE_DIR=$LAB/own-app/bun-cache NODE_BINARY=/opt/homebrew/bin/node TENDHEARTH_APNS_ENV=production TENDHEARTH_ACCOUNT_ENABLED=1 TENDHEARTH_LIVE_UPDATE=ios
step() { echo "$(date +%T) $1" >> "$R/status"; }
trap 'step "FAILED: $(tail -1 "$R/status")"' ERR
# 包缓存和 own-app.sh 共用。下载的包传坏时 bun 报完错不退出,会一直挂着(build 13 挂了 28 分钟):限时,再来
cd "$R/project"; step "bun install"; ok=
for try in 1 2 3; do timeout -k 10 600 bun install --frozen-lockfile >> "$R/logs/bun.log" 2>&1 && { ok=1; break; }; step "bun install 没成,第 $try 次"; done
[ -n "$ok" ]
cd apps/app; step prebuild; node node_modules/expo/bin/cli prebuild --platform ios --clean --no-install > "$R/logs/prebuild.log" 2>&1
step "pod install"; (cd ios && ruby "$T/gems/bin/pod" install > "$R/logs/pod.log" 2>&1)
step archive; xcodebuild archive -workspace ios/Tendhearth.xcworkspace -scheme Tendhearth -configuration Release -destination generic/platform=iOS \
  -archivePath "$R/Tendhearth.xcarchive" -derivedDataPath "$R/dd" CODE_SIGNING_ALLOWED=NO CODE_SIGNING_REQUIRED=NO DEVELOPMENT_TEAM=9Y6JAPDP7A > "$R/logs/archive.log" 2>&1
step pack; cp ios/Tendhearth/Tendhearth.entitlements ios/TendhearthNotify/TendhearthNotify.entitlements ios/TendhearthCC/ShareExtension.entitlements "$R/"
cd "$R"; tar czf out.tgz Tendhearth.xcarchive ./*.entitlements; step DONE
REMOTE
  echo "开编了:testflight-$N($(git -C "$ROOT" rev-parse --short HEAD))"
}

status() { ssh "$HOST" "cat $R/status; case \$(tail -1 $R/status) in *FAILED*) grep -hE 'error:' $R/logs/*.log | sort -u | head;; esac"; }

# 自动签名只重签,不会凭空补权限:没带权限的归档导出来推送、登录、分享全没有。先按各自的 entitlements 临时签一遍,导出时换成正式的。
upload() {
  case $(ssh "$HOST" "tail -1 $R/status") in *DONE*) ;; *) fail "还没编完:scripts/testflight.sh status";; esac
  # 70 MB,慢的时候只有几十 KB/s:断了接着取,取过的不重来
  local tgz="${TMPDIR:-/tmp}/testflight-$N.tgz" try=0
  until rsync -a --partial --timeout=300 "$HOST:$R/out.tgz" "$tgz"; do try=$((try + 1)); [ $try -lt 6 ] || fail "取不回编好的包,再跑一次会接着取"; sleep 5; done
  [ "${1:-}" = --fetch ] && { echo "取回来了:$tgz"; return; }
  W=$(mktemp -d); trap 'rm -rf "$W"' EXIT; cd "$W"; tar xzf "$tgz"
  local app=Tendhearth.xcarchive/Products/Applications/Tendhearth.app e f
  for e in *.entitlements; do sed -i '' "s/\$(AppIdentifierPrefix)/$TEAM./g" "$e"; done
  find "$app/Frameworks" -depth \( -name '*.framework' -o -name '*.dylib' \) -print0 | while IFS= read -r -d '' f; do codesign -f -s - --timestamp=none "$f"; done
  presign() { codesign -f -s - --timestamp=none --generate-entitlement-der --entitlements "$1" "$2"; }
  presign ShareExtension.entitlements "$app/PlugIns/TendhearthCC.appex"; presign TendhearthNotify.entitlements "$app/PlugIns/TendhearthNotify.appex"; presign Tendhearth.entitlements "$app"
  plutil -create xml1 opts.plist
  for f in "method app-store-connect" "teamID $TEAM" "signingStyle automatic" "destination export"; do plutil -insert "${f%% *}" -string "${f#* }" opts.plist; done
  plutil -insert manageAppVersionAndBuildNumber -bool false opts.plist
  # 钥匙只在这台:ASC_KEY_PATH / ASC_KEY_ID / ASC_ISSUER_ID
  set -a; . ~/.private_keys/app-store-connect.env; set +a; local key; key=$(eval echo "$ASC_KEY_PATH")
  xcodebuild -exportArchive -archivePath Tendhearth.xcarchive -exportPath export -exportOptionsPlist opts.plist -allowProvisioningUpdates \
    -authenticationKeyPath "$key" -authenticationKeyID "$ASC_KEY_ID" -authenticationKeyIssuerID "$ASC_ISSUER_ID" > export.log 2>&1 || { grep -i error export.log | head; fail "导出失败"; }
  mkdir check; unzip -q export/Tendhearth.ipa -d check; local ipa=check/Payload/Tendhearth.app
  codesign -d --entitlements - --xml "$ipa" 2>/dev/null > ent.plist
  expect() { [ "$1" = "$2" ] || fail "核对不过($3):$1,没上传"; }
  expect "$(plutil -extract CFBundleVersion raw "$ipa/Info.plist")" "$N" "build number"
  expect "$(plutil -extract aps-environment raw ent.plist)" production 推送
  expect "$(plutil -extract get-task-allow raw ent.plist)" false 调试
  expect "$(plutil -extract 'com\.apple\.security\.application-groups.0' raw ent.plist)" group.com.tendhearth.app 分享
  expect "$(plutil -extract 'com\.apple\.developer\.associated-domains.0' raw ent.plist)" applinks:relay.tendhearth.com 链接
  expect "$(plutil -extract keychain-access-groups.1 raw ent.plist)" "$TEAM.com.tendhearth.app.shared" 钥匙串
  expect "$(plutil -extract EXUpdatesRuntimeVersion raw "$ipa/Expo.plist")" "$(plutil -extract runtime raw "$ROOT/apps/app/native.json")" 热更新
  [ "${1:-}" = --check ] && { echo "核对通过,没上传(--check)"; return; }
  xcrun altool --upload-app --type ios -f export/Tendhearth.ipa --apiKey "$ASC_KEY_ID" --apiIssuer "$ASC_ISSUER_ID" --p8-file-path "$key" > upload.log 2>&1 || { grep -i error upload.log | head; fail "上传失败"; }
  rm -f "$tgz"; ssh "$HOST" "rm -rf $R"; echo "传上去了:build ${N}。苹果处理完会出现在内部测试组"
}

case "${1:-}" in build) build ;; status) status ;; upload) upload "${2:-}" ;; *) sed -n 2,6p "$0"; exit 2 ;; esac
