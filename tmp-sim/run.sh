set -uo pipefail
S=$RUNNER_TEMP/shots W=$RUNNER_TEMP/www; mkdir -p $S $W/app
cat > $RUNNER_TEMP/serve.ts <<'TS'
Bun.serve({ hostname: '127.0.0.1', port: 8099, async fetch(r) {
  const p = new URL(r.url).pathname, f = Bun.file(process.env.W + p), ok = await f.exists(); console.log(ok ? 200 : 404, p)
  return ok ? new Response(f, { headers: { 'content-type': p.endsWith('/manifest') ? 'multipart/mixed; boundary=tendhearth-app-update' : 'application/octet-stream' } }) : new Response('', { status: 404 })
} })
TS
W=$W bun $RUNNER_TEMP/serve.ts > $S/server.log 2>&1 &
U=$(xcrun simctl list devices available -j | python3 -c "import json,sys;d=json.load(sys.stdin)['devices'];print([x['udid'] for k in sorted(d) if 'iOS' in k for x in d[k] if 'iPhone' in x['name']][-1])")
xcrun simctl boot $U; xcrun simctl bootstatus $U -b | tail -1; xcrun simctl install $U $RUNNER_TEMP/dd/Build/Products/Release-iphonesimulator/Tendhearth.app
A=com.tendhearth.app; bad=0
serve() { cp -R $RUNNER_TEMP/$1/app/. $W/app/; echo "--- serve $1" >> $S/server.log; }
flow() { xcrun simctl io $U screenshot $S/$1-before.png 2>/dev/null; printf 'appId: %s\n---\n%s\n' $A "$2" > $RUNNER_TEMP/$1.yaml; (cd $S && maestro --device $U test $RUNNER_TEMP/$1.yaml > $S/$1.log 2>&1) && echo "PASS $1" || { echo "FAIL $1"; tail -25 $S/$1.log; bad=1; }; }
restart() { xcrun simctl terminate $U $A; xcrun simctl launch $U $A; sleep ${1:-12}; }
see() { flow "$1" "- extendedWaitUntil: {visible: '$2', timeout: 20000}
- takeScreenshot: $1"; }
flow 1-first "- launchApp: {clearState: true}
- extendedWaitUntil: {visible: 'Explore a preview first', timeout: 60000}
- takeScreenshot: 1-first"
if [ "$1" = tap ]; then
serve two; restart 15
mkdir -p $S/frames; (while :; do xcrun simctl io $U screenshot --type=jpeg $S/frames/$(date +%H%M%S).jpg 2>/dev/null; sleep 1; done) & F=$!
flow 2-tap "- assertVisible: 'Explore a preview first'
- tapOn: {id: welcome-look-first}
- takeScreenshot: 2-after-first-tap
- repeat:
    times: 3
    while: {visible: {id: welcome-look-first}}
    commands:
      - tapOn: {id: welcome-look-first}
- extendedWaitUntil: {visible: {id: update-ready}, timeout: 30000}
- takeScreenshot: 2-ready
- tapOn: {id: update-ready}
- extendedWaitUntil: {visible: 'LIVE TWO', timeout: 40000}
- takeScreenshot: 2-switched
- tapOn: {id: welcome-look-first}
- repeat:
    times: 3
    while: {visible: {id: welcome-look-first}}
    commands:
      - tapOn: {id: welcome-look-first}
- extendedWaitUntil: {visible: {id: chat-input}, timeout: 20000}
- assertNotVisible: {id: update-ready}
- takeScreenshot: 2-home"
kill $F
else
serve two; restart; restart; see 2-cold 'LIVE TWO'
serve three; M=$W/app/ios/16/manifest; sed -i '' 's/"createdAt":"20/"createdAt":"21/' $M; restart; restart; see 3-tampered 'LIVE TWO'
serve three; restart; restart; see 4-cold 'LIVE THREE'
serve four; restart; restart 20; restart 15; see 5-recovered 'LIVE THREE'
fi
xcrun simctl spawn $U log show --last 15m --predicate 'process == "Tendhearth" AND (eventMessage CONTAINS[c] "update" OR eventMessage CONTAINS "broken")' 2>/dev/null | tail -120 > $S/app.log
cp -R ~/.maestro/tests $S/maestro 2>/dev/null; cat $S/server.log | sort | uniq -c | sort -rn | head -20; exit $bad
