#!/bin/bash
# 主人自己电脑上的桌面 app:测试机编译,这台签名,这台安装。不经 GitHub(那条留给公开发版)。
#   scripts/own-app.sh build [--allow-branch]  在 dev 的提交上跑(加 --allow-branch 允许未合 dev 的分支打本机预览包);打好、签好,打印 app 在哪。什么都不装。
#   scripts/own-app.sh install [--allow-branch] <app>  备份 → 换包 → 重启后台 → 查健康;起不来自动换回。不用每次问主人(2026-12-28 同意),装完告诉主人。预览包默认拒绝装入 /Applications。
# 为什么:2026-12-27 一次 GitHub 桌面构建从触发到拿到包 15 小时,真正在编的只有 9 分钟,其余在等批准、等空闲的 Mac。
# 说明:docs/maintainer/deploy.md「主人自己电脑上的桌面 app」。
set -euo pipefail
REPO="$(cd "$(dirname "$0")/.." && pwd)"
APP_NAME="Tendhearth CC.app"; INSTALLED="/Applications/${APP_NAME}"
TEAM="9Y6JAPDP7A"
die() { echo "✗ $*" >&2; exit 1; }
# 证书快到期就提醒,不拦;换法见 docs/maintainer/release.md「签名证书」
warn_expiry() { # <证书 SHA-1>
  local pem; pem="$(security find-certificate -a -c "Developer ID Application" -Z -p | awk -v h="$1" '/^SHA-1 hash:/ { on = ($3 == h) } on && /BEGIN CERT/ { p = 1 } p { print } /END CERT/ { p = 0 }')"
  if [ -z "${pem}" ]; then echo "⚠️ 没读出签名证书的到期日" >&2; return 0; fi
  openssl x509 -noout -checkend $((45 * 86400)) <<<"${pem}" > /dev/null \
    || echo "⚠️ 签名证书快到期了:$(openssl x509 -noout -enddate <<<"${pem}" | cut -d= -f2)。请主人换一张,步骤在 docs/maintainer/release.md「签名证书」" >&2
}
requirement() { codesign -d -r- "$1" 2>&1 | sed -n 's/^designated => //p'; }

# 测试机上跑的那一段。不走 lab 那套(快照、清单、整机锁):编译不碰屏幕,也不怕别人同时在跑,
# 只要慢一点、低优先级就行(主人 2026-12-28 同意不排队;前一次干活 3.5 分钟,排队 2 小时 11 分钟)。
# 源码每次整个换新、时间戳写成现在(tar -m),自己的代码一定重编;依赖的编译结果留在 target 里接着用。
remote_build() {
  cat <<'R'
set -euo pipefail
sha="$1"; lab="$HOME/ci/cc-ui-lab"; tools="$lab/cc-pet-feel-20261101"; w="$lab/own-app"
# 等锁的时候别人可能已经编好了同一个提交
[ ! -d "$w/out/$sha" ] || exit 0
cd "$w"; rm -rf src; mkdir -p src out home; find out -mindepth 1 -maxdepth 1 -mtime +1 -exec rm -rf {} +
git --git-dir=repo.git archive "$sha" | tar -xmf - -C src
run() { env -i HOME="$w/home" TMPDIR="${TMPDIR:-/tmp}" CI=true PATH="$tools/toolchain/bin:$HOME/.rustup/toolchains/stable-aarch64-apple-darwin/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin" \
  BUN_INSTALL_CACHE_DIR="$w/bun-cache" CARGO_HOME="$w/cargo" CARGO_TARGET_DIR="$w/target" CARGO_BUILD_JOBS=2 \
  WECHAT_CC_ATELIER_SD_CLI="$tools/public-inputs/sd-cli" WECHAT_CC_VERIFIED_BUILD_SOURCE="$sha" nice -n 15 "$@"; }
rm -rf target/release/bundle
cd src; run bun install --frozen-lockfile --ignore-scripts
run bun run --cwd apps/desktop tauri build --bundles app --no-sign --config '{"bundle":{"createUpdaterArtifacts":false}}' -- --locked
rm -rf "$w/out/$sha.part"; mkdir "$w/out/$sha.part"; ditto "$w/target/release/bundle/macos/Tendhearth CC.app" "$w/out/$sha.part/Tendhearth CC.app"; mv "$w/out/$sha.part" "$w/out/$sha"
R
}

build() {
  local allow_branch=0 off_dev=0
  while [ $# -gt 0 ]; do
    case "$1" in
      --allow-branch) allow_branch=1; shift ;;
      *) die "未知参数:$1(用法:own-app.sh build [--allow-branch])" ;;
    esac
  done
  local host="${OWN_APP_HOST:-homebot-mac-mini}"; cd "${REPO}"
  git fetch -q origin dev
  if ! git merge-base --is-ancestor HEAD origin/dev; then
    [ "${allow_branch}" = "1" ] || die "这个提交还没进 dev(本机打预览包看原生窗口可加 --allow-branch)"
    off_dev=1
    echo "ℹ️ 分支预览包(尚未进 origin/dev):打好后可直接 open 预览窗口,默认禁止 install 进 /Applications" >&2
  fi
  local sha short cert out; sha="$(git rev-parse HEAD)"; short="$(git rev-parse --short HEAD)"
  # 证书用 SHA-1 点名:续期那阵子新旧两张同名,按名字签会报 ambiguous
  cert="$(security find-identity -v -p codesigning | awk -v t="(${TEAM})" '/Developer ID Application/ && index($0, t) { print $2; exit }')"
  [ -n "${cert}" ] || die "这台没有 Developer ID 证书"
  warn_expiry "${cert}"
  out="$(mktemp -d "${TMPDIR:-/tmp}/own-app-${short}.XXXXXX")"
  local w="ci/cc-ui-lab/own-app"
  echo "在 ${host} 上编 ${short} …"
  # 编的就是这个提交,工作树里没提交的改动不带。测试机上留一份 git 仓库,每次只送它没有的那点:
  # 整份源码 189 MB(大半是几乎不变的美术素材),2026-12-28 慢网里传了 42 分钟。
  # 连接断了要自己报错,不能干等;次数放宽是因为慢网里心跳会排在数据后面。
  local alive=(-o ServerAliveInterval=15 -o ServerAliveCountMax=8)
  ssh "${alive[@]}" "${host}" "mkdir -p ${w} && { [ -d ${w}/repo.git ] || git init -q --bare ${w}/repo.git; }"
  # 不是发布:提交早就在 dev 上,推送前那个「验过没有」的钩子管的是 GitHub 那条
  GIT_SSH_COMMAND="ssh ${alive[*]}" git -c core.hooksPath=/dev/null push -q "${host}:${w}/repo.git" "+${sha}:refs/heads/build"
  # 同一个提交编好过就不再编(下载断了重来时用得上);同时只编一份自己的 app;锁随进程走,断了自己放开
  if ! ssh "${alive[@]}" "${host}" "touch ${w}/out/${sha} 2>/dev/null && test -d ${w}/out/${sha}"; then
    remote_build | ssh "${alive[@]}" "${host}" "cat > ${w}/build-${sha}-$$.sh && /usr/bin/lockf -t 1800 ${w}/lock /bin/bash ${w}/build-${sha}-$$.sh ${sha}; r=\$?; rm -f ${w}/build-${sha}-$$.sh; exit \$r" > "${out}/build.log" 2>&1 \
      || { tail -15 "${out}/build.log" >&2; die "没编出来(${out}/build.log)"; }
  fi
  # 拿装着的那份打底,只下变了的:整包 127 MB,2027-01-02 慢网里 26 分钟才下了 22 MB。下完逐个文件对过才算数。
  mkdir "${out}/app"; [ ! -d "${INSTALLED}" ] || cp -Rc "${INSTALLED}" "${out}/app/"
  rsync -rlptcz --delete -e "ssh ${alive[*]}" "${host}:${w}/out/${sha}/" "${out}/app/"
  local here there sums='set -o pipefail; { find . -type f -print0 | LC_ALL=C sort -z | xargs -0 shasum -a 256 && find . -type l -exec /usr/bin/stat -f "%N -> %Y" {} + | LC_ALL=C sort; } | shasum -a 256'
  here="$(cd "${out}/app" && bash -c "${sums}")" || die "算不出下载的那份的校验值"
  there="$(ssh "${alive[@]}" "${host}" "cd ${w}/out/${sha} || exit 1; ${sums}")" || die "算不出测试机上那份的校验值"
  [ "${here}" = "${there}" ] || die "下载的和测试机上编的对不上"
  local app="${out}/app/${APP_NAME}" file ent="${REPO}/apps/desktop/src-tauri/entitlements.plist"
  # 必须在 codesign 之前写入预览标记,否则破坏 bundle 封条会导致 --verify --deep --strict 失败
  if [ "${off_dev}" = "1" ]; then
    mkdir -p "${app}/Contents/Resources"
    printf '%s\n' "${sha}" > "${app}/Contents/Resources/.own-app-off-dev"
  fi
  # 和 tauri 打包时同一个签法:先里面的每一个,再整个包;动态库不带 entitlements
  for file in "${app}/Contents/MacOS/"*; do
    case "${file}" in
      *.dylib) codesign --force --sign "${cert}" --options runtime --timestamp "${file}" ;;
      *) codesign --force --sign "${cert}" --options runtime --timestamp --entitlements "${ent}" "${file}" ;;
    esac
  done
  codesign --force --sign "${cert}" --options runtime --timestamp --entitlements "${ent}" "${app}"
  codesign --verify --deep --strict "${app}" || die "签完验不过"
  # 系统权限(完全磁盘访问、日历……)记在这一串上;变了主人就得重新点一遍
  if [ -d "${INSTALLED}" ]; then [ "$(requirement "${app}")" = "$(requirement "${INSTALLED}")" ] || die "签名身份和装着的不一样,装了会丢系统权限"; fi
  local version; version="$("${app}/Contents/MacOS/tendhearth-cc-cli" --version)"
  case "${version}" in *"(${sha:0:7}"*) ;; *) die "包里的版本是 ${version},不是 ${short}" ;; esac
  echo "✓ ${version}"; echo "${app}"
}

health() { # <提交前缀> <起点秒数,0 = 现在就要是好的而且没有会话在跑>
  STATE="${STATE}" python3 -I - "$1" "$2" <<'PY'
import json,os,sys,time,urllib.request
p=os.path.join(os.environ['STATE'],'internal-api-info.json'); want,since=sys.argv[1],float(sys.argv[2])
end=time.time()+(75 if since else 8); last=''
while time.time()<end:
    try:
        i=json.load(open(p))
        if os.path.getmtime(p)>=since:
            r=urllib.request.Request(i['baseUrl']+'/v1/health',headers={'Authorization':'Bearer '+open(i['tokenFilePath']).read().strip()})
            h=json.load(urllib.request.urlopen(r,timeout=5)); last='head=%s sessions_live=%s'%(h['version']['head'],h.get('sessions_live'))
            if h['version']['head'].startswith(want) and (since or h.get('sessions_live')==0): print(last); sys.exit(0)
    except Exception as e: last=repr(e)
    time.sleep(1)
print('没好:',last); sys.exit(1)
PY
}
# 桌面窗口打开时会自己做这一步(bundle_migrate.rs),这里只重启后台、不开窗口,所以要替它做:
# 转发脚本、钩子路径、以前写短了的批准时限。2026-12-30 漏过:新版装好了,Claude Code 的批准时限还是 150 秒。
repair() {
  WECHAT_STATE_DIR="${STATE}" "${INSTALLED}/Contents/MacOS/tendhearth-cc-cli" service repair --json \
    | python3 -I -c 'import json,sys
d=json.load(sys.stdin); print("✓ 接线核对过" + (",Claude Code 的批准时限已加长" if d.get("permissionWaitExtended") else "")); sys.exit(not d["ok"])' \
    || echo "⚠️ 新版在跑,但接线没核对成:手动跑一次 service repair" >&2
}
head_of() { "$1/Contents/MacOS/tendhearth-cc-cli" --version | sed -n 's/.*(\([0-9a-f]*\)).*/\1/p' | cut -c1-7; }

install() {
  local allow_branch=0 new=""
  while [ $# -gt 0 ]; do
    case "$1" in
      --allow-branch) allow_branch=1; shift ;;
      -*) die "未知参数:$1(用法:own-app.sh install [--allow-branch] <app>)" ;;
      *) [ -z "${new}" ] || die "多余参数:$1"; new="$1"; shift ;;
    esac
  done
  [ -n "${new}" ] || die "用法:own-app.sh install [--allow-branch] <app>"
  local plist="${HOME}/Library/LaunchAgents/com.wechat-cc.daemon.plist"
  if [ -e "${new}/Contents/Resources/.own-app-off-dev" ] && [ "${allow_branch}" != "1" ]; then
    die "这是分支预览包(还没进 dev),默认不装进 /Applications;直接 open 预览,或合进 dev 后重打(真要装加 --allow-branch)"
  fi
  codesign --verify --deep --strict "${new}" || die "新包的签名验不过,什么都没动"
  [ "$(requirement "${new}")" = "$(requirement "${INSTALLED}")" ] || die "签名身份不一样,什么都没动"
  local newhead oldhead label backups stamp backup staged start
  newhead="$(head_of "${new}")"; oldhead="$(head_of "${INSTALLED}")"
  [ -n "${newhead}" ] && [ -n "${oldhead}" ] || die "读不出版本,什么都没动"
  STATE="$(plutil -extract EnvironmentVariables.WECHAT_STATE_DIR raw -o - "${plist}")" || die "读不到状态目录,什么都没动"
  label="gui/$(id -u)/com.wechat-cc.daemon"
  backups="${HOME}/tendhearth-cc-rollback"; stamp="${oldhead}-$(date +%Y%m%d-%H%M%S)"
  backup="${backups}/${APP_NAME}.${stamp}"; staged="/Applications/.${APP_NAME%.app}.staged.app"
  [ ! -e "${staged}" ] || die "上次的暂存还在:${staged}"
  health "${oldhead}" 0 || die "后台没在好好跑,或者有会话在跑,什么都没动"
  mkdir -p "${backups}"
  python3 -I - "${STATE}/wechat-cc.db" "${backups}/wechat-cc.db.${stamp}" <<'PY' || die "数据没备份成,什么都没动"
import os,sqlite3,sys
a=sqlite3.connect('file:'+sys.argv[1]+'?mode=ro',uri=True); b=sqlite3.connect(sys.argv[2]); a.backup(b); os.chmod(sys.argv[2],0o600)
r=b.execute('pragma integrity_check').fetchone()[0]; print('数据备份',r); sys.exit(r!='ok')
PY
  ditto "${new}" "${staged}" && codesign --verify --deep --strict "${staged}" || { rm -rf "${staged}"; die "没拷好,什么都没动"; }
  start="$(date +%s)"
  mv "${INSTALLED}" "${backup}" && mv "${staged}" "${INSTALLED}" || { [ -e "${INSTALLED}" ] || mv "${backup}" "${INSTALLED}"; die "换不进去,旧的还在"; }
  if launchctl kickstart -k "${label}" && health "${newhead}" "${start}"; then
    echo "✓ 装好了 ${newhead};旧的在 ${backup}"
    repair
    if pgrep -f "Contents/MacOS/Tendhearth CC$" >/dev/null; then echo "桌面窗口还开着旧的那份:退出再打开才是新的"; fi
  else
    mv "${INSTALLED}" "${backups}/${APP_NAME}.${newhead}-failed-${start}"; mv "${backup}" "${INSTALLED}"
    start="$(date +%s)"; launchctl kickstart -k "${label}" || true; health "${oldhead}" "${start}" || true
    die "新的起不来,已经换回 ${oldhead}"
  fi
}

case "${1:-}" in build) shift; build "$@" ;; install) shift; install "$@" ;; *) sed -n '2,5p' "$0"; exit 2 ;; esac
