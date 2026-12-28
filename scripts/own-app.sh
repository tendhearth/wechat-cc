#!/bin/bash
# 主人自己电脑上的桌面 app:测试机编译,这台签名,这台安装。不经 GitHub(那条留给公开发版)。
#   scripts/own-app.sh build [homebot|xgz]   在 dev 的提交上跑;打好、签好,打印 app 在哪。什么都不装。
#   scripts/own-app.sh install <app>         备份 → 换包 → 重启后台 → 查健康;起不来自动换回。要主人点头才跑。
# 为什么:2026-12-27 一次 GitHub 桌面构建从触发到拿到包 15 小时,真正在编的只有 9 分钟,其余在等批准、等空闲的 Mac。
# 说明:docs/maintainer/deploy.md「主人自己电脑上的桌面 app」。
set -euo pipefail
REPO="$(cd "$(dirname "$0")/.." && pwd)"
APP_NAME="Tendhearth CC.app"; INSTALLED="/Applications/${APP_NAME}"
TEAM="9Y6JAPDP7A"
die() { echo "✗ $*" >&2; exit 1; }
requirement() { codesign -d -r- "$1" 2>&1 | sed -n 's/^designated => //p'; }

build() {
  local mac="${1:-homebot}" host; cd "${REPO}"
  case "${mac}" in homebot) host=homebot-mac-mini ;; xgz) host=xgz-mac-mini ;; *) die "不认识的测试机 ${mac}" ;; esac
  git fetch -q origin dev
  [ -z "$(git status --porcelain)" ] || die "工作树不干净"
  git merge-base --is-ancestor HEAD origin/dev || die "这个提交还没进 dev"
  local sha short cert out line; sha="$(git rev-parse HEAD)"; short="$(git rev-parse --short HEAD)"
  # 证书用 SHA-1 点名:续期那阵子新旧两张同名,按名字签会报 ambiguous
  cert="$(security find-identity -v -p codesigning | awk -v t="(${TEAM})" '/Developer ID Application/ && index($0, t) { print $2; exit }')"
  [ -n "${cert}" ] || die "这台没有 Developer ID 证书"
  out="$(mktemp -d "${TMPDIR:-/tmp}/own-app-${short}.XXXXXX")"
  echo "送源码到 ${mac} …"; node apps/desktop/scripts/macmini-browser-snapshot.mjs after "${mac}" > "${out}/snapshot.log" 2>&1 || { tail -5 "${out}/snapshot.log" >&2; die "源码没送到(${out}/snapshot.log)"; }
  echo "编译(机器被别的任务占着就排队)…"
  CC_UI_EXPECTED_SOURCE="${sha}" node apps/desktop/scripts/macmini-ui.mjs production-build "${mac}" > "${out}/build.log" 2>&1 || { tail -5 "${out}/build.log" >&2; die "没编出来(${out}/build.log)"; }
  line="$(grep '^{"ok":true' "${out}/build.log" | tail -1)" || die "读不到构建结果"
  local archive want commit
  IFS=$'\t' read -r archive want commit < <(python3 -I -c 'import json,sys; p=json.loads(sys.argv[1])["result"]["package"]; print(p["archive"],p["archiveSha256"],p["commit"],sep="\t")' "${line}")
  [ "${commit}" = "${sha}" ] || die "编的是 ${commit},不是 ${sha}"
  scp -q "${host}:${archive}" "${out}/unsigned.zip"
  [ "$(shasum -a 256 "${out}/unsigned.zip" | cut -d' ' -f1)" = "${want}" ] || die "传回来的包对不上摘要"
  mkdir "${out}/app"; ditto -x -k "${out}/unsigned.zip" "${out}/app"; rm "${out}/unsigned.zip"
  local app="${out}/app/${APP_NAME}" file ent="${REPO}/apps/desktop/src-tauri/entitlements.plist"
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
head_of() { "$1/Contents/MacOS/tendhearth-cc-cli" --version | sed -n 's/.*(\([0-9a-f]*\)).*/\1/p' | cut -c1-7; }

install() {
  local new="${1:?用法:own-app.sh install <app>}" plist="${HOME}/Library/LaunchAgents/com.wechat-cc.daemon.plist"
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
    if pgrep -f "Contents/MacOS/Tendhearth CC$" >/dev/null; then echo "桌面窗口还开着旧的那份:退出再打开才是新的"; fi
  else
    mv "${INSTALLED}" "${backups}/${APP_NAME}.${newhead}-failed-${start}"; mv "${backup}" "${INSTALLED}"
    start="$(date +%s)"; launchctl kickstart -k "${label}" || true; health "${oldhead}" "${start}" || true
    die "新的起不来,已经换回 ${oldhead}"
  fi
}

case "${1:-}" in build) shift; build "$@" ;; install) shift; install "$@" ;; *) sed -n '2,5p' "$0"; exit 2 ;; esac
