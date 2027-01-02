/**
 * 手机界面的热更新(docs/maintainer/app-live-update.md)。发的是 HEAD,所以先提交。
 *   bun scripts/app-update.ts publish [--check]   打包、签名、传到更新源;--check 只做到签名,不上传
 *   bun scripts/app-update.ts publish --to <文件夹> --origin <地址>   不上传,按更新源的样子放进文件夹(模拟器验收用)
 *   bun scripts/app-update.ts native [--write]    原生部分和记下的那一版一样吗;--write 记成现在这样,并用当前 buildNumber 当新代号
 * 退回上一版:在那个提交上再 publish 一次。
 */
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { MANIFEST_TYPE, nativeChanges, nativeSources, signedManifest, updateManifest, type Exported, type NativeSource } from './app-update-lib'
import { readToken } from './r2'

const ROOT = join(import.meta.dir, '..'), APP = join(ROOT, 'apps/app'), NATIVE = join(APP, 'native.json')
const KEY = process.env.TENDHEARTH_APP_UPDATE_KEY ?? join(homedir(), '.private_keys/tendhearth-app-update/private-key.pem')
const hosting = JSON.parse(readFileSync(join(import.meta.dir, 'update-hosting.json'), 'utf8')) as { bucket: string; baseUrl: string }
const ORIGIN = new URL(hosting.baseUrl).origin
// 和 scripts/testflight.sh 编包时同一套:打出来的界面才和包里那份读到一样的配置
const BUILD_ENV = { TENDHEARTH_APNS_ENV: 'production', TENDHEARTH_ACCOUNT_ENABLED: '1', TENDHEARTH_LIVE_UPDATE: 'ios', EXPO_NO_TELEMETRY: '1' }
Object.assign(process.env, BUILD_ENV)

const fail = (why: string): never => { console.error(why); process.exit(1) }
function run(cmd: string, args: string[], cwd: string): string {
  const r = spawnSync(cmd, args, { cwd, encoding: 'utf8', maxBuffer: 64 << 20 })
  return r.status === 0 ? r.stdout : fail(`${cmd} ${args.slice(0, 3).join(' ')} 失败:\n${(r.stderr || r.stdout || String(r.error)).slice(-1500)}`)
}

interface Native { runtime: string; sources: Record<string, string> }
/** 编进 App 里、热更新换不了的那些东西:原生依赖、插件、图标、权限说明……(Expo 自己的算法)。 */
async function nativeNow(): Promise<Record<string, string>> {
  const expo = createRequire(createRequire(join(APP, 'package.json')).resolve('expo/package.json'))
  const { createFingerprintAsync, SourceSkips: S } = expo('@expo/fingerprint')
  const { sources } = await createFingerprintAsync(APP, {
    platforms: ['ios'], silent: true,
    extraSources: ['native', 'plugins', 'certs', 'locales'].map(filePath => ({ type: 'dir', filePath, reasons: [filePath] })),
    ignorePaths: ['native.json', '**/*.test.ts', 'plugins/fixtures/**'],
    sourceSkips: S.ExpoConfigVersions | S.ExpoConfigRuntimeVersionIfString | S.ExpoConfigExtraSection | S.PackageJsonScriptsAll | S.GitIgnore,
  }) as { sources: NativeSource[] }
  const patches = join(ROOT, 'patches')
  return nativeSources([...sources, ...readdirSync(patches).map(f => ({ type: 'contents', id: `patches/${f}`, hash: null, contents: readFileSync(join(patches, f), 'utf8') }))])
}

async function native(write: boolean) {
  const before = JSON.parse(readFileSync(NATIVE, 'utf8')) as Native, sources = await nativeNow(), changed = nativeChanges(before.sources, sources)
  if (!changed.length) return console.log(`原生部分没变,代号 ${before.runtime}`)
  if (!write) fail(`原生部分变了,只换界面不够,要出新包:\n${changed.slice(0, 20).map(c => `  ${c}`).join('\n')}${changed.length > 20 ? `\n  …共 ${changed.length} 处` : ''}`)
  const runtime = (JSON.parse(readFileSync(join(APP, 'app.json'), 'utf8')) as { expo: { ios: { buildNumber: string } } }).expo.ios.buildNumber
  if (runtime === before.runtime && Object.keys(before.sources).length) fail(`代号 ${runtime} 已经用在一版包上了:先把 apps/app/app.json 的 buildNumber 加 1`)
  writeFileSync(NATIVE, JSON.stringify({ runtime, sources }, null, 1) + '\n')
  console.log(`记下了 ${changed.length} 处,新代号 ${runtime}`)
}

async function publish(check: boolean, local?: { dir: string; origin: string }) {
  if (run('git', ['status', '--porcelain'], ROOT)) fail('有没提交的改动:发的是 HEAD,先提交')
  if (!existsSync(KEY)) fail(`没有签名私钥:${KEY}`)
  const token = check || local ? null : readToken() ?? fail('没有 R2 令牌(钥匙串 wechat-cc-r2)')
  const { runtime } = JSON.parse(readFileSync(NATIVE, 'utf8')) as Native, commit = run('git', ['rev-parse', '--short=9', 'HEAD'], ROOT).trim()
  const out = mkdtempSync(join(tmpdir(), 'app-update-'))
  try {
    const cli = join(APP, 'node_modules/expo/bin/cli')
    await native(false)
    const expoClient = JSON.parse(run('node', [cli, 'config', '--type', 'public', '--json'], APP))
    run('node', [cli, 'export', '--platform', 'ios', '--output-dir', out], APP)
    const meta = JSON.parse(readFileSync(join(out, 'metadata.json'), 'utf8')) as { fileMetadata: { ios: Exported } }
    const { manifest, files } = updateManifest({ exported: meta.fileMetadata.ios, read: p => readFileSync(join(out, p)), base: `${local?.origin ?? ORIGIN}/app`, runtime, expoClient, id: randomUUID(), createdAt: new Date().toISOString(), commit })
    const body = signedManifest(manifest, readFileSync(KEY, 'utf8'), readFileSync(join(APP, 'certs/app-update.pem'), 'utf8'))
    console.log(`打好了:${commit},代号 ${runtime},${files.length} 个文件,界面 ${(files[0]!.bytes.length / 1e6).toFixed(1)} MB`)
    if (local) {
      for (const f of [...files, { key: `ios/${runtime}/manifest`, bytes: body }]) {
        const path = join(local.dir, 'app', f.key)
        mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, f.bytes)
      }
    }
    if (!token) return
    // 先放文件,最后才换单子:手机看到新单子时,东西一定齐了
    const put = await bucket(token)
    const fresh = (await Promise.all(files.map(async f => ((await fetch(`${ORIGIN}/app/${f.key}`, { method: 'HEAD' })).ok ? null : f)))).filter(f => f !== null)
    for (let i = 0; i < fresh.length; i += 6) await Promise.all(fresh.slice(i, i + 6).map(f => put(`app/${f.key}`, f.bytes, f.type)))
    const path = `app/ios/${runtime}/manifest`
    await put(path, body, MANIFEST_TYPE)
    const seen = await fetch(`${ORIGIN}/${path}?${Date.now()}`)
    if (!seen.ok || seen.headers.get('content-type') !== MANIFEST_TYPE || await seen.text() !== body) fail(`传上去了,但读回来不一样(${seen.status} ${seen.headers.get('content-type')})`)
    console.log(`发布了:传了 ${fresh.length} 个新文件。手机下次打开、或切回来时会自己下载`)
  } finally { rmSync(out, { recursive: true, force: true }) }
}

async function bucket(token: string) {
  const auth = { Authorization: `Bearer ${token}` }, api = 'https://api.cloudflare.com/client/v4/accounts'
  const account = ((await (await fetch(api, { headers: auth })).json()) as { result?: Array<{ id: string }> }).result?.[0]?.id ?? fail('R2 令牌无效或没有账户权限')
  return async (key: string, bytes: Uint8Array | string, type: string) => {
    const r = await fetch(`${api}/${account}/r2/buckets/${hosting.bucket}/objects/${encodeURIComponent(key)}`, { method: 'PUT', headers: { ...auth, 'content-type': type }, body: bytes as BodyInit })
    if (!r.ok) fail(`传 ${key} 失败:${r.status} ${(await r.text()).slice(0, 200)}`)
  }
}

const [what, flag, dir, originFlag, origin] = process.argv.slice(2)
if (what === 'publish' && (!flag || flag === '--check')) await publish(flag === '--check')
else if (what === 'publish' && flag === '--to' && dir && originFlag === '--origin' && origin) await publish(true, { dir: resolve(dir), origin })
else if (what === 'native' && (!flag || flag === '--write')) await native(flag === '--write')
else fail('用法:bun scripts/app-update.ts publish [--check] | native [--write]')
