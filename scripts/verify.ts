/**
 * 本地验证一条命令:`bun run verify`(只跑改动牵连到的)/ `bun run verify --quick`(内循环几秒自测:跳过 tsc / depcheck,不记 verify 印章)/ `bun run verify --full`(跟 CI 一样四条全跑)。
 *
 * 为什么:以前每次改完要敲四条(test / test:node / typecheck / depcheck),全量 5000 多条测试;主人在用机器时
 * 跑全量会把机器压满(docs/maintainer/ci-and-flakes.md),而 CI 反正会把全量、node、三平台再跑一遍。
 * 本地要的是「我这次改的东西有没有弄红」,快出结果;全量是 CI 的事。
 *
 * 默认档做什么(相对 merge-base,基线默认 origin/dev,`--base <ref>` 换):
 *   - 只改了 Markdown ⇒ 什么都不跑(CI 也跳过,见 ci.yml 的 code 输出)。
 *   - typecheck:根项目总是跑;apps/mobile / apps/relay / apps/account / apps/app 只在它们自己或协议包动过时跑。
 *   - depcheck:总是跑(便宜)。
 *   - 测试:`vitest --changed <base>` —— 按 import 图找到牵连的测试(改了 package.json / vitest 配置 ⇒ vitest 自己
 *     改成全量,forceRerunTriggers,不是这里的 bug)。
 *   - 仓库级守卫不在本机跑(2026-12-28,主人嫌检查重复):合并队列每次都跑全部守卫(scripts/gate-tests.ts),红了几分钟就知道。
 *     想先看一眼:`bun run test:gate`。
 *   - 改了 apps/relay 或协议包 ⇒ 再跑中继自己的单测。
 *   - import 图看不见的输入(.html / .css / .json 这类被测试 readFileSync 的文件)⇒ 点名列出来,
 *     并把源码里提到这个文件名的测试一起跑;Playwright 本地不跑,改了桌面看 CI。
 *   - 不跑 node 那一遍(test:node):它测的是「换运行时」,改动牵连判不准,交给 CI;要跑就 --full。
 *   - 不跑真实形状沙盒和别的端到端(2026-12-23):合并队列里每次都跑,本机再跑一遍只是多等一分半。动了 daemon 的开机 / 关机 /
 *     可选子系统,想早点知道就自己跑 `bun run test:sandbox`;--full 照跑。
 */
import { repositorySourcePaths } from './task-cache-paths'
import { spawnSync } from 'node:child_process'
import { runVerifyStep } from './verify-runner'
import { recordVerified, workingTree } from './verify-stamp'

const argv = process.argv.slice(2)
const full = argv.includes('--full')
const quick = argv.includes('--quick') || argv.includes('-q')
if (full && quick) {
  console.error('✗ --full 和 --quick 不能同时传。')
  process.exit(2)
}
const baseArg = argv.indexOf('--base')
const BASE = baseArg >= 0 ? argv[baseArg + 1]! : 'origin/dev'

const git = (args: string[]) => spawnSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
const failed: string[] = []
// 开始时就记下检查的是哪份内容(跑的过程中又改了文件,记的仍是开始那份);全绿才记,pre-push 认它(scripts/verify-stamp.ts)
const verifiedTree = quick ? null : (() => { try { return workingTree(process.cwd()) } catch { return null } })()
const stamp = () => { if (verifiedTree) try { recordVerified(process.cwd(), verifiedTree) } catch { /* 记不下只是推的时候要重跑 */ } }

async function step(label: string, cmd: string, args: string[], cwd?: string): Promise<void> {
  console.log(`\n▶ ${label}`)
  const t0 = Date.now()
  const tests = /测试|单测|沙盒/.test(label)
  const r = await runVerifyStep(label, cmd, args, cwd, tests)
  console.log(`  ${r.status === 0 ? '✓' : '✗'} ${label}(${Math.round((Date.now() - t0) / 1000)}s)`)
  if (r.status !== 0) failed.push(label)
  if (r.timedOut || r.status === 130) finish()
}

function finish(): never {
  if (failed.length) {
    console.error(`\n✗ 红了:${failed.join('、')}`)
    process.exit(1)
  }
  stamp()
  console.log(full
    ? '\n✓ 全量四条都绿。'
    : quick
      ? '\n✓ 快速自测绿(跳过了 typecheck / depcheck,未记 verify 印章;合 dev 前跑一次 bun run verify)。'
      : '\n✓ 改动牵连到的都绿。守卫和端到端交给合并队列,全量和三平台每晚跑(要本地全跑:bun run verify --full)。')
  process.exit(0)
}

if (full) {
  await step('typecheck', 'bun', ['run', 'typecheck'])
  await step('depcheck', 'bun', ['run', 'depcheck'])
  await step('测试(bun)', 'bun', ['run', 'test'])
  await step('测试(node)', 'npm', ['run', 'test:node'])
  await step('App 单测', 'bun', ['run', 'test'], 'apps/app')
  await step('真实形状沙盒', 'bun', ['run', 'test:sandbox'])
  await step('账号服务单测', 'bun', ['run', 'test'], 'apps/account')
  finish()
}

const mb = git(['merge-base', 'HEAD', BASE])
if (mb.status !== 0) {
  console.error(`✗ 找不到 HEAD 和 ${BASE} 的共同祖先(先 git fetch?或者 --base <ref>)。`)
  process.exit(2)
}
const base = mb.stdout.trim()
const lines = (s: string) => s.split('\n').map(l => l.trim()).filter(Boolean)
const changed = repositorySourcePaths([...new Set([
  ...lines(git(['diff', '--name-only', base]).stdout),
  ...lines(git(['ls-files', '--others', '--exclude-standard']).stdout),
])])

if (changed.length === 0) {
  console.log(`相对 ${BASE} 没有改动,不用跑。`)
  stamp()
  process.exit(0)
}
if (changed.every(f => f.endsWith('.md'))) {
  console.log(`只改了 Markdown(${changed.length} 个文件),不用跑。`)
  stamp()
  process.exit(0)
}

const touched = (...prefixes: string[]) => changed.some(f => prefixes.some(p => f.startsWith(p)))
console.log(`相对 ${BASE}(${base.slice(0, 8)})改了 ${changed.length} 个文件。`)

if (!quick) {
  // 类型和依赖互不相干,一起跑;根项目那次最久,别的都在它跑完之前跑完
  const smaller = async () => {
    for (const app of ['apps/mobile', 'apps/relay', 'apps/account', 'apps/app']) {
      if (touched(`${app}/`, 'packages/protocol/')) await step(`typecheck · ${app}`, 'bun', ['x', 'tsc', '--noEmit', '-p', app])
    }
    await step('depcheck', 'bun', ['run', 'depcheck'])
  }
  await Promise.all([step('typecheck · 根项目', 'bun', ['x', 'tsc', '--noEmit']), smaller()])
}
await step('测试 · 改动牵连到的', 'bun', ['--bun', 'vitest', 'run', '--changed', base, '--passWithNoTests'])

const CODE = /\.(ts|tsx|js|mjs|cjs|jsx)$/
const nonImport = changed.filter(f => !CODE.test(f) && !f.endsWith('.md') && !['package.json', 'bun.lock'].includes(f))
if (nonImport.length) {
  console.log(`\nimport 图看不见这些文件:${nonImport.join('、')}`)
  const names = [...new Set(nonImport.map(f => f.split('/').pop()!))]
  const grep = git(['grep', '-lF', ...names.flatMap(n => ['-e', n]), '--', '*.test.ts', '*.test.tsx'])
  const tests = repositorySourcePaths(lines(grep.stdout)).filter(f => !f.startsWith('apps/app/') && !f.startsWith('apps/relay/') && !f.startsWith('apps/account/'))
  if (tests.length) await step(`测试 · 提到这些文件名的(${tests.length})`, 'bun', ['--bun', 'vitest', 'run', ...tests])
  if (touched('apps/desktop/')) console.log('  改了桌面:Playwright 本地不跑,合并门跑核心几页,整套每晚跑。')
}
if (touched('apps/app/', 'packages/design-tokens/', 'packages/protocol/')) await step('App 单测', 'bun', ['run', 'test'], 'apps/app')
// 手机的画面和文案有一份打进桌面:忘了重打,以前要到合并队列里才红(#1363),几秒的事在这里就拦下
if (touched('apps/app/src/', 'packages/design-tokens/', 'packages/protocol/')) await step('桌面共用的画面包没过期', 'bun', ['--bun', 'vitest', 'run', 'scripts/desktop-ui.guard.test.ts'])
if (touched('apps/relay/', 'packages/protocol/')) await step('中继单测', 'bun', ['run', 'test'], 'apps/relay')
if (touched('apps/account/', 'packages/protocol/')) await step('账号服务单测', 'bun', ['run', 'test'], 'apps/account')
finish()
