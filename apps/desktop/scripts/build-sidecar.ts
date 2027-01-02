import '../../../scripts/build-cc-starter-pack'
import './vendor-pdf'
import './vendor-site'
/**
 * Compile the CLI that Tauri bundles as its production sidecar.
 *
 * `tauri build` used to reuse whatever binary happened to be in
 * src-tauri/binaries. That made a locally built desktop app capable of
 * shipping an older CLI than its frontend, even though both came from the
 * same checkout. Keep the sidecar tied to the current `cli.ts` on every
 * production build.
 */
import { chmodSync, copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { sidecarNameFor } from '../../../src/lib/app-identity'
import { sidecarBuildCommit, sidecarNativePlugin, stageOrtFrameworks } from './sidecar-native'
import { writeWorkbenchRoutes } from '../../../scripts/gen-routes'
import { buildDesktopUi, OUT as SHARED_UI_OUT } from '../../app/scripts/build-desktop-ui'

type Target = { bunTarget: string; rustTriple: string; extension?: string }

const targets: Record<string, Target> = {
  'darwin-arm64': { bunTarget: 'bun-darwin-arm64', rustTriple: 'aarch64-apple-darwin' },
  'darwin-x64': { bunTarget: 'bun-darwin-x64', rustTriple: 'x86_64-apple-darwin' },
  'linux-arm64': { bunTarget: 'bun-linux-arm64', rustTriple: 'aarch64-unknown-linux-gnu' },
  'linux-x64': { bunTarget: 'bun-linux-x64', rustTriple: 'x86_64-unknown-linux-gnu' },
  'win32-arm64': { bunTarget: 'bun-windows-arm64', rustTriple: 'aarch64-pc-windows-msvc', extension: '.exe' },
  'win32-x64': { bunTarget: 'bun-windows-x64', rustTriple: 'x86_64-pc-windows-msvc', extension: '.exe' },
}

const target = targets[`${process.platform}-${process.arch}`]
if (!target) {
  throw new Error(`unsupported desktop sidecar platform: ${process.platform}-${process.arch}`)
}

const root = resolve(import.meta.dir, '../../..')
// lib.rs 用 include_str! 编进 generated/workbench-routes.json:打包前按路由表重新生成一遍(内容没变就不碰文件)。
if (writeWorkbenchRoutes()) console.log('workbench-routes.json 按路由表更新了 —— 记得提交')
// shared-ui.js 不进 Git:每次编桌面包前自动生成最新一份。
writeFileSync(SHARED_UI_OUT, await buildDesktopUi())
// 1.7.5 起 macOS 的 sidecar 叫 `tendhearth-cc-cli`(活动监视器里看得到的名字,
// 见 src/lib/app-identity.ts 与 tauri.macos.conf.json 的 externalBin);别的平台照旧。
const output = join(
  root,
  'apps/desktop/src-tauri/binaries',
  `${sidecarNameFor(process.platform)}-${target.rustTriple}${target.extension ?? ''}`,
)

mkdirSync(dirname(output), { recursive: true })

// 构建标识:编译期把 git 短 sha 钉进产物(src/lib/app-version.ts 读它)。
// 为什么:版本号在两次发版之间从不变,`self deploy` 的健康门打印的又正是 `--version`
// 的输出 —— 没有 sha 就没法从输出里看出新构建到底起没起来。拿不到 sha(不在 git
// 仓库里构建)不算失败,退回 `unknown`,产物照出。
const buildSha = (() => {
  let checkout = ''
  try {
    const r = Bun.spawnSync({ cmd: ['git', 'rev-parse', '--short', 'HEAD'], cwd: root, stdout: 'pipe', stderr: 'pipe' })
    if (r.exitCode === 0) checkout = new TextDecoder().decode(r.stdout).trim()
  } catch { /* The verified source archive intentionally has no .git directory. */ }
  return sidecarBuildCommit(checkout, process.env.WECHAT_CC_VERIFIED_BUILD_SOURCE)
})()

// 用 Bun.build 而不是 CLI:要插件(见 sidecar-native.ts —— onnxruntime 从 sidecar 旁边载入、sharp 换空壳)。
const compiled = await Bun.build({
  // 第二个入口:daemon 的卡死看门狗线程(src/daemon/stall-watchdog/index.ts 按 './src/daemon/stall-watchdog/stall-worker.ts' 找它)
  entrypoints: [join(root, 'cli.ts'), join(root, 'src', 'daemon', 'stall-watchdog', 'stall-worker.ts')],
  compile: { target: target.bunTarget as Bun.Build.CompileTarget, outfile: output, ...(process.platform === 'win32' ? { windows: { hideConsole: true } } : {}) },
  define: { __BUILD_SHA__: JSON.stringify(buildSha) },
  plugins: [sidecarNativePlugin(process.platform)],
})
if (!compiled.success) {
  for (const log of compiled.logs) console.error(log)
  throw new Error('failed to compile the desktop CLI sidecar')
}
if (process.platform === 'darwin') {
  for (const file of stageOrtFrameworks(root, process.arch, target.rustTriple)) {
    // 同 sidecar:Tauri 打包前先给一个 ad-hoc 签名,最终签名在 Tauri 那一步。
    await Bun.spawn({ cmd: ['codesign', '--force', '--sign', '-', file], stdout: 'ignore', stderr: 'inherit' }).exited
  }
}

if (process.platform === 'win32') {
  // Bun 1.3.x accepts --windows-hide-console but still emits a CONSOLE PE;
  // Bun 1.4+ honors the flag and emits GUI directly (2026-08-26, first
  // real Windows build). Idempotent: CONSOLE(3) → patch to GUI(2);
  // already-GUI(2) → nothing to do; anything else is genuinely unexpected.
  const bytes = new Uint8Array(await Bun.file(output).arrayBuffer())
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const peOffset = view.getUint32(0x3c, true)
  const subsystemOffset = peOffset + 0x5c
  const subsystem = view.getUint16(subsystemOffset, true)
  if (subsystem === 3) {
    view.setUint16(subsystemOffset, 2, true)
    await Bun.write(output, bytes)
  } else if (subsystem !== 2) {
    throw new Error(`unexpected PE subsystem ${subsystem} (want CONSOLE=3 or GUI=2)`)
  }
} else {
  chmodSync(output, 0o755)
}

if (process.platform === 'darwin') {
  // Bun-compiled macOS binaries need an ad-hoc signature before Tauri bundles
  // them. The app bundle receives its final signature in the Tauri step.
  await Bun.spawn({ cmd: ['xattr', '-cr', output], stdout: 'ignore', stderr: 'ignore' }).exited
  await Bun.spawn({ cmd: ['codesign', '--remove-signature', output], stdout: 'ignore', stderr: 'ignore' }).exited
  const signed = Bun.spawn({
    cmd: ['codesign', '--force', '--sign', '-', '--identifier=com.tendhearth.wechat-cc.cli', output],
    stdout: 'inherit',
    stderr: 'inherit',
  })
  if (await signed.exited !== 0) {
    throw new Error('failed to ad-hoc sign the desktop CLI sidecar')
  }
}

console.log(`desktop sidecar ready: ${output}`)

// ── cc-jobspawn:Windows 上「杀掉整棵进程树」靠的那一层壳(scripts/jobspawn.rs)──
//
// 为什么**所有平台**都编:`tauri.conf.json` 的 `externalBin` 一旦加了条目,当前
// target 的文件必须存在,否则 mac / linux 的 `tauri build` 直接失败。POSIX 上这个
// 程序的行为是直通(exec 目标命令),而且 TS 侧只在 win32 包 —— 宁可多带三百来 KB,
// 也不要按平台改配置那种脆弱做法。
//
// 零外部 crate 依赖 ⇒ `rustc` 单文件编译就够(win-test 是域机,未必连得上 crates.io)。
// rustc 必须在 PATH 上;Tauri 构建本来就要 Rust 工具链,所以这不是新依赖。
{
  const jobspawnSource = join(root, 'scripts', 'jobspawn.rs')
  const jobspawnOutput = join(
    root,
    'apps/desktop/src-tauri/binaries',
    `cc-jobspawn-${target.rustTriple}${target.extension ?? ''}`,
  )
  const built = Bun.spawn({
    cmd: ['rustc', '-O', '-C', 'strip=symbols', '-C', 'debuginfo=0', '--edition', '2021',
      '-o', jobspawnOutput, jobspawnSource],
    stdout: 'inherit',
    stderr: 'inherit',
  })
  if (await built.exited !== 0) {
    throw new Error('failed to compile cc-jobspawn from scripts/jobspawn.rs (is `rustc` on PATH?)')
  }
  if (process.platform !== 'win32') chmodSync(jobspawnOutput, 0o755)
  if (process.platform === 'darwin') {
    // 同 CLI sidecar:Tauri 打包之前先要一个 ad-hoc 签名,最终签名在 Tauri 那一步。
    await Bun.spawn({ cmd: ['xattr', '-cr', jobspawnOutput], stdout: 'ignore', stderr: 'ignore' }).exited
    await Bun.spawn({ cmd: ['codesign', '--remove-signature', jobspawnOutput], stdout: 'ignore', stderr: 'ignore' }).exited
    const signed = Bun.spawn({
      cmd: ['codesign', '--force', '--sign', '-', '--identifier=com.tendhearth.wechat-cc.jobspawn', jobspawnOutput],
      stdout: 'inherit',
      stderr: 'inherit',
    })
    if (await signed.exited !== 0) throw new Error('failed to ad-hoc sign cc-jobspawn')
  }
  console.log(`jobspawn ready: ${jobspawnOutput}`)
}

// CC Atelier's first release target is Apple Silicon. The static sd-cli is
// built separately because it is a large native artifact; allow the release
// job/developer to provide it explicitly, and keep the checked-out local copy
// when it is already present. The macOS platform config references this file;
// Tauri will fail clearly if a macOS build is attempted without it.
if (process.platform === 'darwin' && process.arch === 'arm64') {
  const atelierOutput = join(
    root,
    'apps/desktop/src-tauri/binaries',
    'sd-cli-aarch64-apple-darwin',
  )
  const supplied = process.env.WECHAT_CC_ATELIER_SD_CLI
  if (supplied) {
    if (!existsSync(supplied)) throw new Error(`CC Atelier sd-cli not found: ${supplied}`)
    copyFileSync(supplied, atelierOutput)
    chmodSync(atelierOutput, 0o755)
    await Bun.spawn({ cmd: ['xattr', '-cr', atelierOutput], stdout: 'ignore', stderr: 'ignore' }).exited
    const signed = Bun.spawn({
      cmd: ['codesign', '--force', '--sign', '-', '--identifier=dev.wechat-cc.atelier.sd-cli', atelierOutput],
      stdout: 'inherit', stderr: 'inherit',
    })
    if (await signed.exited !== 0) throw new Error('failed to ad-hoc sign the CC Atelier sd-cli sidecar')
  }
  if (existsSync(atelierOutput)) console.log(`atelier sidecar ready: ${atelierOutput}`)
  else console.warn(`atelier sidecar missing: ${atelierOutput} (macOS Tauri build will be unavailable)`)
}

// ── 打包资源安全断言 (2026-08-26 数据泄露后加固) ──
// beforeBuildCommand 每次构建必跑,是最早的关卡。核对 tauri.conf 声明的
// bundle.resources:禁止目录通配(会吞符号链接指向的仓库外数据 —— 曾把
// 105MB 解密私人微信库打进给别人的安装包),禁止符号链接,禁止巨文件。
// 数据泄露的修复本靠人盯注释;这条把它变成构建期硬 guard。
{
  const { readFileSync: rf, lstatSync, existsSync: ex } = await import('node:fs')
  const confPath = resolve(import.meta.dir, '..', 'src-tauri', 'tauri.conf.json')
  const conf = JSON.parse(rf(confPath, 'utf8')) as { bundle?: { resources?: string[] } }
  const resources = conf.bundle?.resources ?? []
  const MAX_RESOURCE_BYTES = 2 * 1024 * 1024   // 单个打包资源 2MB 上限(源码/文档级,远超即可疑)
  const srcTauri = resolve(import.meta.dir, '..', 'src-tauri')
  const problems: string[] = []
  for (const res of resources) {
    if (res.includes('*') || res.endsWith('/')) { problems.push(`resources 含目录/通配 "${res}" —— 会吞符号链接指向的仓库外数据,改为逐个列出具体文件`); continue }
    const abs = resolve(srcTauri, res)
    if (!ex(abs)) { problems.push(`resources "${res}" 不存在`); continue }
    const st = lstatSync(abs)
    if (st.isSymbolicLink()) { problems.push(`resources "${res}" 是符号链接 —— 可能指向仓库外的私密数据,禁止打包`); continue }
    if (st.isFile() && st.size > MAX_RESOURCE_BYTES) { problems.push(`resources "${res}" ${(st.size/1048576).toFixed(1)}MB 超过 ${MAX_RESOURCE_BYTES/1048576}MB 上限 —— 确认不含用户数据后再放行`) }
  }
  if (problems.length) {
    console.error('打包资源安全检查未通过:')
    for (const p of problems) console.error(`  ✗ ${p}`)
    throw new Error('bundle.resources 安全断言失败 —— 见上;数据泄露防线,不要绕过')
  }
  console.log(`bundle.resources 安全检查通过(${resources.length} 项)`)
}

// ── 内置插件不进安装包(2026-09-30 说清楚) ──
// 上面那道断言保证安装包里**没有**一等插件(wxvault 等:法律敏感 + 曾带出私密数据)。
// 打包版 daemon 从状态目录里登记的来源加载它们(`wechat-cc plugin source <dir>`;
// 从源码 checkout 跑 `self deploy` 会自动登记)。09-11 起正是这一环没人接,插件静默
// 全丢了三周 —— 所以每次构建都把这件事打出来,而不是让人以为插件随包走。
{
  const { pluginNamesIn } = await import('../../../src/lib/plugins-source')
  const here = pluginNamesIn(join(root, 'plugins'))
  console.log(here.length
    ? `内置插件不随包:本 checkout 的 plugins/ 有 ${here.join(', ')} —— daemon 经 \`wechat-cc plugin source\` 登记的来源加载(self deploy 会自动登记)`
    : '内置插件不随包:本 checkout 的 plugins/ 里没有插件(工作树常态)—— daemon 从已登记的来源加载;确认:`wechat-cc plugin source`')
}
