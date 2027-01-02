/**
 * CI 工作流的**接缝守卫**。
 *
 * ci.yml 里有三条约定,改错了不会当场红,只会让某个闸门安静地消失:
 *   ① 自改流水线的 CI 认 PR(2026-10-23 起它推 self/<id> 时开进 dev 的 PR):`pull_request`
 *      不能限 base、`push.branches` 不能再含 `self/**`(同一提交跑两遍,ci land 等两份 rollup),
 *      合并门(PR、队列)只用 Linux,全量(每晚、发版)三平台;队列触发或 ci · gate 少了,
 *      「合并门绿才进 dev」那道闸门就安静地没了。
 *   ② `changes` 作业算出 `apps/desktop/**` 动没动过,`desktop-e2e` 靠它的
 *      输出决定在 dev 推送上跑不跑。少了 `needs` 或 `if` 里少了那半句,
 *      桌面改动又退回「合并前才知道红」。
 *   ③ 三处 `setup-bun` 都钉 1.3.14。2026-09-15 上游发到 1.4.2,CI 在没有
 *      任何提交的情况下自己变红 —— 这条规矩原先只活在注释里。
 *
 * 检查作业和输出的接线，并用离线输入执行队列的路径判定。
 * 注:只在 bun 下跑(vitest.node.config.ts 只收 src/**)。
 */
import { describe, it, expect } from 'vitest'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse } from 'yaml'

const JOURNEYS = 11

// import.meta.dir 是 Bun 的扩展,vitest 转译后是 undefined —— 用标准写法。
const HERE = dirname(fileURLToPath(import.meta.url))
const raw = readFileSync(join(HERE, '..', '.github', 'workflows', 'ci.yml'), 'utf8')
const doc = parse(raw) as Record<string, unknown>

// YAML 1.1 把裸 `on` 读成布尔 true;yaml@2 默认 1.2 core schema 读成字符串 'on'。
// 两种都认,免得哪天换解析器这份守卫自己失灵。
const on = (doc.on ?? (doc as Record<string | number, unknown>)[true as unknown as string]) as {
  push?: { branches?: string[] }
  pull_request?: { branches?: string[] }
  merge_group?: { types?: string[] }
}
const jobs = doc.jobs as Record<string, {
  needs?: string | string[]
  if?: string
  outputs?: Record<string, string>
  steps?: Array<{ uses?: string; id?: string; with?: Record<string, unknown> }>
}>

describe('ci.yml —— 触发面', () => {
  it('自改走 PR 拿 CI:pull_request 不限 base,push 不再列 self/**(不然同一提交跑两遍)', () => {
    expect(on.pull_request?.branches).toBeUndefined()
    expect(on.push?.branches).not.toContain('self/**')
  })

  it('合并队列触发:进 dev 的最后一道在 merge_group 上跑', () => {
    expect(on.merge_group?.types).toEqual(['checks_requested'])
  })

  it('master / dev 仍在 push 分支里', () => {
    expect(on.push?.branches).toEqual(expect.arrayContaining(['master', 'dev']))
  })
})

describe('ci.yml —— desktop-e2e 按路径在 dev 上跑', () => {
  it('changes 作业存在,过滤器盯的是 apps/desktop/**', () => {
    const changes = jobs.changes
    expect(changes, 'jobs.changes 不见了').toBeTruthy()
    const filterStep = changes!.steps?.find(s => typeof s.uses === 'string' && s.uses.startsWith('dorny/paths-filter@'))
    expect(filterStep, 'changes 作业里没有 dorny/paths-filter 步骤').toBeTruthy()
    expect(String(filterStep!.with?.filters)).toContain('apps/desktop/**')
  })

  it('changes 作业把结果导出成 desktop 输出', () => {
    expect(jobs.changes?.outputs?.desktop).toBeTruthy()
  })

  it('desktop-e2e needs changes,且 if 里认这个输出', () => {
    const e2e = jobs['desktop-e2e']!
    const needs = Array.isArray(e2e.needs) ? e2e.needs : [e2e.needs]
    expect(needs).toContain('changes')
    // 全量(发版 / 每晚)或手动单点 scope=desktop 跑,合并门只跑 desktop-core。
    expect(e2e.if).toBe("needs.changes.outputs.code == 'true' && needs.changes.outputs.desktop_full == 'true'")
  })
  it('合并门跑 desktop-core(动了桌面才跑),名单里的每份测试都在', () => {
    const core = jobs['desktop-core'] as { if?: string; steps?: Array<{ run?: string }> }
    expect(core.if).toBe("needs.changes.outputs.code == 'true' && needs.changes.outputs.heavy == 'true' && needs.changes.outputs.full != 'true' && needs.changes.outputs.desktop == 'true'")
    expect(core.steps?.some(s => s.run === 'bun run test:e2e:core')).toBe(true)
    expect(jobs.gate?.needs).toContain('desktop-core')
    const desktop = join(HERE, '..', 'apps', 'desktop')
    const names = (JSON.parse(readFileSync(join(desktop, 'package.json'), 'utf8')) as { scripts: Record<string, string> }).scripts['test:e2e:core']!.replace('playwright test ', '').split(' ')
    expect(names.length).toBeGreaterThan(3)
    for (const name of names) expect(existsSync(join(desktop, 'playwright', `${name}.spec.ts`)), name).toBe(true)
  })
  it('desktop-e2e 分几份就跑几份:矩阵、作业名和 --shard 的分母一致(对不上就会安静地漏掉几份)', () => {
    const e2e = jobs['desktop-e2e'] as { name?: string; strategy?: { matrix?: { shard?: number[] } }; steps?: Array<{ run?: string }> }
    const shards = e2e.strategy?.matrix?.shard ?? []
    expect(shards).toEqual(shards.map((_, i) => i + 1))
    expect(shards.length).toBeGreaterThan(1)
    expect(e2e.name).toBe(`desktop-e2e (\${{ matrix.shard }}/${shards.length})`)
    expect(e2e.steps?.some(s => s.run === `bun x playwright test --shard=\${{ matrix.shard }}/${shards.length}`)).toBe(true)
  })

  it('e2e(起真 daemon 的那条)和沙盒:每次合并都跑,不按路径挑,只改 Markdown 时跳过', () => {
    // 2026-10-04:#197 把两条 e2e 弄红,只在 base=master 时跑 ⇒ 红了两天没人知道。
    const e2e = jobs.e2e!
    expect(e2e.needs).toBe('changes')
    expect(e2e.if).toBe("needs.changes.outputs.code == 'true' && needs.changes.outputs.heavy == 'true'")
    // 合并门里沙盒是单独的作业,全量里在三平台的 build 里跑:两边正好一边一个,不能两头都不跑。
    expect(jobs.sandbox?.if).toBe("needs.changes.outputs.code == 'true' && needs.changes.outputs.heavy == 'true' && needs.changes.outputs.full != 'true'")
    expect(jobs.sandbox?.steps?.some(s => (s as { run?: string }).run === 'bun run test:sandbox')).toBe(true)
  })
})

describe('ci.yml —— e2e 作业要装 Playwright chromium', () => {
  // 2026-09-27 PR #121(dev→master)第一次跑 e2e 就红:src/daemon/__e2e__/mobile-workbench.e2e.test.ts
  // (09-22 加的)用 Playwright 驱动真页面,而 e2e 作业只 bun install、没装浏览器 ——
  // 「Executable doesn't exist at ~/.cache/ms-playwright/…」。desktop-e2e 作业早就有这一步。
  it('e2e 作业里有一步 `playwright install … chromium`(__e2e__ 里有测试 import playwright)', () => {
    const steps = jobs.e2e!.steps ?? []
    const install = steps.find(s => typeof (s as { run?: unknown }).run === 'string' && /playwright install .*chromium/.test(String((s as { run?: string }).run)))
    expect(install, 'e2e 作业缺 playwright install chromium 步骤').toBeTruthy()
  })
})

describe('三个 workflow —— bun 版本钉死', () => {
  it('ci.yml / desktop.yml / publish-update.yml / relay.yml / account.yml 每一处 setup-bun 都是 1.3.14(2026-09-15 bun 1.4.2 把 CI 弄红;发版链此前仍是 latest,2026-09-27 一并钉住)', () => {
    const pins: string[] = []
    for (const file of ['ci.yml', 'nightly.yml', 'desktop.yml', 'publish-update.yml', 'relay.yml', 'account.yml']) {
      const wf = parse(readFileSync(join(HERE, '..', '.github', 'workflows', file), 'utf8')) as { jobs: Record<string, { steps?: Array<{ uses?: string; with?: Record<string, unknown> }> }> }
      for (const job of Object.values(wf.jobs)) {
        for (const step of job.steps ?? []) {
          if (typeof step.uses === 'string' && step.uses.startsWith('oven-sh/setup-bun@')) {
            pins.push(`${file}:${String(step.with?.['bun-version'])}`)
          }
        }
      }
    }
    expect(pins.length).toBeGreaterThanOrEqual(6)
    for (const p of pins) expect(p, p).toMatch(/:1\.3\.14$/)
  })
})

describe('ci.yml —— 中继作业', () => {
  it('changes 算出 relay 输出,relay 作业依赖它', () => {
    const changes = jobs.changes!
    expect(changes.outputs?.relay).toBeDefined()
    const filter = changes.steps?.find(s => s.id === 'filter')?.with?.filters as string
    expect(filter).toContain('apps/relay/**')
    expect(filter).toContain('packages/protocol/**')
    const relay = jobs.relay!
    expect(relay.needs).toContain('changes')
    expect(relay.if).toContain("needs.changes.outputs.relay == 'true'")
  })
  it('relay 作业的 setup-bun 也钉 1.3.14', () => {
    const bun = jobs.relay!.steps?.find(s => s.uses?.startsWith('oven-sh/setup-bun'))
    expect(bun?.with?.['bun-version']).toBe('1.3.14')
  })
})

it('账号手册的已知限制说明删号前发起的登录可创建新空账号', () => {
  const doc = readFileSync(join(HERE, '..', 'docs', 'maintainer', 'account.md'), 'utf8')
  const knownLimits = doc.match(/^## 已知限制\r?\n([\s\S]*?)(?=^## |$(?![\s\S]))/m)?.[1]
  expect(knownLimits).toMatch(/删号前已发起、删号后才回来的登录会建一个新的空账号/)
})

describe('ci.yml —— Tendhearth 账号服务作业', () => {
  it('PR、推送和队列在账号、协议、共享依赖或工作流改动时跑 Linux 作业，结果进入 gate', () => {
    const changes = jobs.changes!
    const filter = parse(changes.steps?.find(s => s.id === 'filter')?.with?.filters as string) as Record<string, string[]>
    expect(filter.account).toEqual(['apps/account/**', 'packages/protocol/**', 'bun.lock', 'package.json',
      '.github/workflows/ci.yml', 'scripts/task-cache-paths.ts'])
    expect(changes.outputs?.account).toBe('${{ steps.stack.outputs.all || steps.queue.outputs.all || steps.filter.outputs.account }}')
    expect(jobs.account).toMatchObject({
      name: 'account · workers', needs: 'changes', 'runs-on': 'ubuntu-latest', if: "needs.changes.outputs.account == 'true' && needs.changes.outputs.heavy == 'true'",
    })
    expect(jobs.gate?.needs).toContain('account')
  })

  it('队列只有共享测试配置改动时也会启用账号作业', () => {
    const queue = jobs.changes!.steps?.find(s => s.id === 'queue') as { run?: string }
    const markdownOnly = queue.run?.match(/grep -qv '([^']+)'/)?.[1]
    expect(markdownOnly).toBeTruthy()
    expect('scripts/task-cache-paths.ts').not.toMatch(new RegExp(markdownOnly!))
  })
  it.each([
    ['scripts/task-cache-paths.ts', 'all=true\n'],
    ['docs/maintainer/account.md', ''],
    ['apps/desktop/src-tauri/src/nav_guard.rs', 'all=true\n'],
  ])('执行队列步骤，仅改 %s 时检查实际输出', (file, expected) => {
    const queue = jobs.changes!.steps?.find(s => s.id === 'queue') as { run?: string }
    expect(queue.run).toBeTruthy()
    const dir = mkdtempSync(join(tmpdir(), 'ci-queue-guard-'))
    try {
      writeFileSync(join(dir, 'output'), '')
      const bash = process.platform === 'win32'
        ? join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Git', 'bin', 'bash.exe')
        : 'bash'
      const result = spawnSync(bash, ['--noprofile', '--norc', '-e', '-c', `
git() {
  case "$*" in
    'fetch --no-tags --depth=1 origin fixture-base') return 0 ;;
    'diff --no-renames --name-only fixture-base HEAD') printf '%s\\n' "$QUEUE_FILE" ;;
    *) return 2 ;;
  esac
}
${queue.run}`], {
        cwd: dir, encoding: 'utf8',
        env: { ...process.env, BASE_SHA: 'fixture-base', GITHUB_OUTPUT: 'output', QUEUE_FILE: file },
      })
      expect(result.error).toBeUndefined()
      expect(result.status, result.stderr).toBe(0)
      expect(readFileSync(join(dir, 'output'), 'utf8')).toBe(expected)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('ci.yml —— Tendhearth 手机 app 作业', () => {
  it('changes 算出 app 输出(apps/app 与协议包),app 作业依赖它', () => {
    const changes = jobs.changes!
    expect(changes.outputs?.app).toBe('${{ steps.stack.outputs.all || steps.queue.outputs.all || steps.filter.outputs.app }}')
    const filter = parse(changes.steps?.find(s => s.id === 'filter')?.with?.filters as string) as Record<string, string[]>
    expect(filter.app).toEqual(expect.arrayContaining(['apps/app/**', 'packages/protocol/**']))
    const app = jobs.app!
    expect(app.needs).toContain('changes')
    expect(app.if).toContain("needs.changes.outputs.app == 'true'")
  })
  it('app 作业的 setup-bun 也钉 1.3.14', () => {
    const bun = jobs.app!.steps?.find(s => s.uses?.startsWith('oven-sh/setup-bun'))
    expect(bun?.with?.['bun-version']).toBe('1.3.14')
  })
  it('app-native 在原生代码或协议包变化时跑,且保留 Swift 与 Kotlin 两端', () => {
    const changes = jobs.changes!
    expect(changes.outputs?.app_native).toBe('${{ steps.stack.outputs.native || steps.queue.outputs.all || steps.filter.outputs.app_native }}')
    const filter = parse(changes.steps?.find(s => s.id === 'filter')?.with?.filters as string) as Record<string, string[]>
    expect(filter.app_native).toEqual(['apps/app/native/**', 'packages/protocol/**'])
    const native = jobs['app-native']!
    expect(native.needs).toContain('changes')
    expect(native.if).toContain("needs.changes.outputs.app_native == 'true'")
    const text = JSON.stringify(native)
    expect(text).toContain('swift test')
    expect(text).toContain('android-push/test.sh')
  })
})

// 2026-12-13:桌面壳的一百来条 Rust 单测此前没有任何自动的地方跑(发版工作流只编不测,测试机的 unit 道跑的是旧底座)。
// 这份作业安静地没了、不进 gate、或者忘了清 externalBin(编不过)都不会在别处红,钉在这里。
describe('ci.yml —— desktop-rust(桌面壳的 Rust 单测)', () => {
  const job = jobs['desktop-rust'] as { name?: string; needs?: string; if?: string; 'runs-on'?: string
    steps?: Array<{ uses?: string; run?: string; env?: Record<string, string>; 'working-directory'?: string }> } | undefined
  it('PR / 推送按路径跑(壳的 Rust 源码动过),队列里不等 macOS 机器', () => {
    const changes = jobs.changes!
    expect(changes.outputs?.desktop_native).toBe('${{ steps.stack.outputs.native || steps.queue.outputs.all || steps.filter.outputs.desktop_native }}')
    const filter = parse(changes.steps?.find(s => s.id === 'filter')?.with?.filters as string) as Record<string, string[]>
    expect(filter.desktop_native).toEqual(['apps/desktop/src-tauri/**'])
    expect(job, 'jobs.desktop-rust 不见了').toBeTruthy()
    expect(job!.needs).toBe('changes')
    expect(job!.if).toBe("needs.changes.outputs.desktop_native == 'true' && github.event_name != 'merge_group'")
  })
  it('在 macOS 上用锁定的依赖跑 lib 测试,清掉 externalBin,结果进 gate', () => {
    expect(job!['runs-on']).toBe('macos-latest')
    const test = job!.steps?.find(s => s.run?.includes('cargo test'))
    expect(test?.run).toBe('cargo test --locked --lib')
    expect(test?.['working-directory']).toBe('apps/desktop/src-tauri')
    expect(JSON.parse(test!.env!.TAURI_CONFIG!)).toEqual({ bundle: { externalBin: [] } })
    expect(jobs.gate?.needs).toContain('desktop-rust')
  })
})

// 主线不许删(2026-12-23 主人定)。以前靠读 PR 描述的一道检查,写漏一行就红一轮;2026-12-26 换成数条数:真要删主线,改这个数,评审看得见。
it('主线(journeys.e2e.test.ts)只增不减', () => {
  const src = readFileSync(join(HERE, '..', 'src', 'daemon', '__e2e__', 'journeys.e2e.test.ts'), 'utf8')
  expect(src.match(/^ {2}it\(/gm)?.length ?? 0).toBeGreaterThanOrEqual(JOURNEYS)
  expect(src).not.toMatch(/\bit\.(skip|only|todo|skipIf|runIf)\b|\bdescribe\.(skip|only)\(/)
})

describe('中继工作流 —— 未配置 Cloudflare 时整体跳过', () => {
  const load = (f: string) => parse(readFileSync(join(HERE, '..', '.github', 'workflows', f), 'utf8')) as { jobs: Record<string, { if?: string }>; on?: { schedule?: Array<{ cron: string }> } }
  it('relay.yml 的部署作业受 RELAY_DEPLOY 开关控制', () => {
    expect(load('relay.yml').jobs.deploy!.if).toContain("vars.RELAY_DEPLOY == 'on'")
  })
  it('relay-watch.yml 受 RELAY_WATCH 开关控制,且每小时一次', () => {
    const wf = load('relay-watch.yml')
    expect(wf.jobs.watch!.if).toContain("vars.RELAY_WATCH == 'on'")
    const on = (wf.on ?? (wf as Record<string, unknown>)[true as unknown as string]) as { schedule: Array<{ cron: string }> }
    expect(on.schedule[0]!.cron).toBe('0 * * * *')
  })
})

// 2026-12-13:正式中继要上线时发现回滚只有一条路 —— 在装了 Cloudflare 登录的电脑上手敲 `wrangler rollback`。
// 能批准上线的人不一定在那台电脑前,所以回滚也进同一个工作流、过同一道环境门。
describe('relay.yml —— 部署和回滚是同一个作业的两条路', () => {
  type Step = { name?: string; if?: string; run?: string; env?: Record<string, string> }
  const wf = parse(readFileSync(join(HERE, '..', '.github', 'workflows', 'relay.yml'), 'utf8')) as Record<string, unknown>
  const trigger = (wf.on ?? (wf as Record<string | number, unknown>)[true as unknown as string]) as {
    workflow_dispatch: { inputs: Record<string, { type?: string; default?: string; options?: string[]; required?: boolean }> }
  }
  const job = (wf.jobs as Record<string, { environment: string; env: Record<string, string>; steps: Step[] }>).deploy!
  const step = (name: string) => job.steps.find(s => s.name === name)

  it('手动触发可选 deploy / rollback,缺省 deploy;dev 推送没有输入,也算 deploy', () => {
    expect(trigger.workflow_dispatch.inputs.action).toMatchObject({ type: 'choice', default: 'deploy', options: ['deploy', 'rollback'] })
    expect(job.env.ACTION).toBe("${{ github.event.inputs.action || 'deploy' }}")
  })
  it('回滚和部署过同一道环境门:production 仍要 relay-production 审批', () => {
    expect(job.environment).toBe("${{ github.event.inputs.target == 'production' && 'relay-production' || 'relay-staging' }}")
  })
  it('测试、部署、部署后的健康检查只在 deploy 时跑;回滚的两步只在 rollback 时跑', () => {
    for (const name of ['Test before deploy', 'Deploy', 'Health']) expect(step(name)?.if, name).toBe("env.ACTION == 'deploy'")
    for (const name of ['Rollback', 'Health after rollback']) expect(step(name)?.if, name).toBe("env.ACTION == 'rollback'")
  })
  it('回滚一律带 --env 和 --yes:裸 wrangler 动的是没有路由的 dev worker,少了 --yes 会停在确认上', () => {
    const run = step('Rollback')?.run ?? ''
    expect(run).toContain('wrangler rollback')
    expect(run).toContain('--env "$TARGET"')
    expect(run).toContain('--yes')
  })
  it('要换回的版本 id 经 env 传,脚本里先验成 UUID;run 里一概不插值', () => {
    expect(step('Rollback')?.env).toEqual({ VERSION_ID: '${{ github.event.inputs.version }}' })
    expect(step('Rollback')?.run).toContain("grep -Eq '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'")
    for (const s of job.steps) if (s.run) expect(s.run, s.name).not.toContain('${{')
  })
  it('回滚后要看到 healthz 正常、版本确实换了才算成', () => {
    const run = step('Health after rollback')?.run ?? ''
    expect(run).toContain('"ok":true')
    expect(run).toContain('"$now" != "$BEFORE"')
  })
  // /healthz 只说明入口活着。部署和回滚之后都再走一个真来回:电脑登录、手机请求往返、不认识的令牌被拒。
  it('部署和回滚之后都跑冒烟:排在两条路各自的健康检查之后,不分 deploy / rollback', () => {
    const names = job.steps.map(s => s.name)
    const smoke = names.indexOf('Smoke')
    expect(smoke).toBeGreaterThan(names.indexOf('Health'))
    expect(smoke).toBeGreaterThan(names.indexOf('Health after rollback'))
    // 不写 if ⇒ 两条路都跑;前面任何一步红了它就不跑(缺省的 success())。
    expect(step('Smoke')?.if).toBeUndefined()
  })
  it('冒烟对着这次动的那台中继跑,连不上重试两次,三次都没过才红', () => {
    const run = step('Smoke')?.run ?? ''
    expect(run).toContain('[ "$TARGET" = production ] && echo relay.tendhearth.com || echo relay-staging.tendhearth.com')
    expect(run).toContain('bun scripts/relay-smoke.ts "wss://$host"')
    expect(run).toContain('for i in 1 2 3')
    expect(run).toMatch(/exit 1\s*$/)
  })
  it('冒烟脚本在仓库里', () => {
    expect(existsSync(join(HERE, 'relay-smoke.ts'))).toBe(true)
  })
})

// 2026-10-23:一次 CI 约 20 分钟,开发一直在等。三处提速,各自的边界钉在这里 —— 放宽一步就是安静地少一道闸。
describe('ci.yml —— 提速的边界', () => {
  const codeStep = jobs.changes!.steps?.find(s => s.id === 'code')
  it('code 过滤器只排除 Markdown(别的文件都算代码),且单独一步用 every', () => {
    expect(codeStep?.uses).toMatch(/^dorny\/paths-filter@/)
    expect(codeStep?.with?.['predicate-quantifier']).toBe('every')
    const f = parse(codeStep?.with?.filters as string) as Record<string, string[]>
    expect(f.code).toEqual(['**', '!**/*.md'])
    expect(jobs.changes!.outputs?.code).toBe('${{ steps.stack.outputs.all || steps.stack.outputs.code || steps.queue.outputs.all || steps.code.outputs.code }}')
    // 放进 id=filter 那一步,relay / app 这种多路径过滤器就变成「同时匹配」。
    expect(jobs.changes!.steps?.find(s => s.id === 'filter')?.with?.['predicate-quantifier']).toBeUndefined()
  })
  it('build / node / e2e / desktop-e2e 都认 code 输出', () => {
    for (const name of ['build', 'node', 'e2e', 'desktop-e2e']) {
      const j = jobs[name]!
      const needs = Array.isArray(j.needs) ? j.needs : [j.needs]
      expect(needs, name).toContain('changes')
      expect(j.if, name).toContain("needs.changes.outputs.code == 'true'")
    }
  })
  it('两档 + 手动分档:每晚 / 手动 full、进 master 的 PR、master 推送、队列关掉时的 PR 跑全量;手动可挑 gate / desktop', () => {
    expect(on).toHaveProperty('workflow_dispatch')
    const dispatch = (on as { workflow_dispatch?: { inputs?: Record<string, { type?: string; default?: string; options?: string[] }> } }).workflow_dispatch
    expect(dispatch?.inputs?.scope).toMatchObject({ type: 'choice', default: 'full', options: ['full', 'gate', 'desktop'] })
    expect(jobs.changes!.outputs?.full).toBe("${{ (github.event_name == 'workflow_dispatch' && (inputs.scope == '' || inputs.scope == 'full')) || github.base_ref == 'master' || github.ref == 'refs/heads/master' || (github.event_name == 'pull_request' && vars.MERGE_QUEUE != 'on') }}")
    expect(jobs.changes!.outputs?.desktop_full).toBe("${{ (github.event_name == 'workflow_dispatch' && (inputs.scope == '' || inputs.scope == 'full' || inputs.scope == 'desktop')) || github.base_ref == 'master' || github.ref == 'refs/heads/master' || (github.event_name == 'pull_request' && vars.MERGE_QUEUE != 'on') }}")
    const build = jobs.build as { strategy?: { matrix?: { os?: unknown } }; steps?: Array<{ name?: string; run?: string }> }
    expect(build.strategy?.matrix?.os).toBe(`\${{ needs.changes.outputs.full == 'true' && fromJSON('["ubuntu-latest","macos-latest","windows-latest"]') || fromJSON('["ubuntu-latest"]') }}`)
    expect(build.steps?.find(s => s.name === 'Run tests')?.run).toBe("bun run ${{ needs.changes.outputs.full == 'true' && 'test' || 'test:gate' }}")
    expect(jobs.node?.if).toContain("needs.changes.outputs.full == 'true'")
  })
  it('进 dev 的 PR 不跑重的(队列里会完整跑一遍);发版 PR、队列关掉、自改的 PR 照跑', () => {
    expect(jobs.changes!.outputs?.heavy).toBe("${{ (github.event_name == 'workflow_dispatch' && inputs.scope != 'desktop') || (github.event_name != 'pull_request' && github.event_name != 'workflow_dispatch') || github.base_ref == 'master' || (github.event_name == 'pull_request' && (vars.MERGE_QUEUE != 'on' || startsWith(github.head_ref, 'self/'))) }}")
    for (const name of ['build', 'sandbox', 'e2e', 'desktop-core', 'relay', 'account', 'app']) expect(jobs[name]?.if, name).toContain("needs.changes.outputs.heavy == 'true'")
    // node / desktop-e2e 只在全量(或手动 scope=desktop)跑;PR 上留下的只有这几条轻的和 macOS 原生的(队列里不跑它们)。
    const onPr = Object.entries(jobs).filter(([, j]) => !/outputs\.(heavy|full|desktop_full) == 'true'/.test(String(j.if))).map(([k]) => k).sort()
    expect(onPr).toEqual(['app-native', 'changes', 'desktop-rust', 'gate', 'migrations'])
  })
  it('合并队列里没有一个作业要 macOS / Windows 机器(没人接单就白等半小时)', () => {
    for (const [name, job] of Object.entries(jobs)) {
      const os = String((job as { 'runs-on'?: unknown })['runs-on'])
      if (/macos|windows/.test(os)) expect(job.if, name).toContain("github.event_name != 'merge_group'")
    }
  })
  it('ci · gate 是唯一的必过检查:always 跑、needs 全部作业', () => {
    const gate = jobs.gate as { name?: string; if?: string; needs?: string[]; steps?: Array<{ run?: string; env?: Record<string, string> }> }
    expect(gate.name).toBe('ci · gate')
    expect(gate.if).toBe('always()')
    const others = Object.keys(jobs).filter(k => k !== 'gate')
    expect([...(gate.needs ?? [])].sort()).toEqual(others.sort())
    expect(gate.steps?.[0]?.env?.RESULTS).toBe('${{ join(needs.*.result, \' \') }}')
    expect(gate.steps).toHaveLength(1)
  })
  // 把那一步的脚本真跑一遍(只读环境变量,不碰别的):只认 success / skipped,别的词一律红。
  // 2026-12-14:macOS 的机器没人接单,矩阵报 abandoned,原来只挡 failure / cancelled 的写法放行了它。
  it.skipIf(process.platform === 'win32')('ci · gate:每个结果不是 success 就得是 skipped;红、取消、没人接单、不认识的词、一个结果都没有 ⇒ 红', () => {
    const script = (jobs.gate as { steps?: Array<{ run?: string }> }).steps?.[0]?.run ?? ''
    const gate = (results: string) => spawnSync('bash', ['-e', '-c', script], { env: { PATH: process.env.PATH ?? '', RESULTS: results }, encoding: 'utf8' })
    for (const green of ['success', 'success skipped', 'skipped skipped', 'success success success skipped skipped success']) {
      expect(gate(green).status, green).toBe(0)
    }
    for (const red of [
      'success failure success',
      'success cancelled',
      // 当天那一轮的原样
      'success abandoned success skipped skipped success success success success success success success',
      'success neutral',
      'success timed_out skipped',
      'success successful',
      'skipped SUCCESS',
      '',
    ]) {
      const ran = gate(red)
      expect(ran.status, `[${red}]`).toBe(1)
    }
    expect(gate('success abandoned').stdout).toContain('not green: abandoned')
  })
  it('队列里不按路径挑作业(全跑),只有整组只改 Markdown 才跳过', () => {
    const queue = jobs.changes!.steps?.find(s => s.id === 'queue') as { if?: string; run?: string; env?: Record<string, string> }
    expect(queue.if).toBe("github.event_name == 'merge_group'")
    expect(queue.env?.BASE_SHA).toBe('${{ github.event.merge_group.base_sha }}')
    expect(queue.run).toContain("grep -qv '\\.md$'")
    // 改名成 .md 算删源码;diff 失败要红,不能被管道吞掉;空 diff 全跑。
    expect(queue.run).toContain('set -eu')
    expect(queue.run).toContain('git diff --no-renames --name-only')
    expect(queue.run).toContain('[ -z "$files" ]')
    expect(queue.run).not.toContain('${{')
    for (const [k, v] of Object.entries(jobs.changes!.outputs ?? {})) if (!['full', 'heavy', 'desktop_full'].includes(k)) expect(v, k).toContain('steps.queue.outputs.all')
  })
  it('唯一轻作业先核对 tree 回执,覆盖后不运行路径过滤器', () => {
    const changes = jobs.changes!
    const text = JSON.stringify(changes)
    expect(text).toContain('node scripts/ci-tree-coverage.mjs')
    expect(text).toContain('actions/upload-artifact@v4')
    for (const id of ['filter', 'code']) {
      const step = changes.steps?.find(s => s.id === id) as { if?: string }
      expect(step.if).toBe("steps.coverage.outputs.covered != 'true' && github.event_name != 'merge_group' && github.event_name != 'workflow_dispatch'")
    }
    expect(text).toContain('GH_TOKEN')
  })
  it('真实形状沙盒三个平台一样挡:不许 continue-on-error(Windows 在 dev 上连续绿过,2026-10-26 去掉的)', () => {
    const step = (jobs.build!.steps ?? []).find(s => (s as { name?: string }).name === 'Real-shaped sandbox') as Record<string, unknown> | undefined
    expect(step?.run).toBe('bun run test:sandbox')
    expect(step).not.toHaveProperty('continue-on-error')
  })
  it('只取消同一个 PR 的旧运行,推送一条都不取消', () => {
    const c = doc.concurrency as { group: string; 'cancel-in-progress': string }
    expect(c['cancel-in-progress']).toBe("${{ github.event_name == 'pull_request' }}")
    // 推送按 sha 分组:两次推 dev 不会互相顶掉(ci triage --wait 等的是具体提交)。
    expect(c.group).toContain('github.sha')
    // 同一个 SHA 的 merge_group 和 push 不共用一组(否则后来的会顶掉排着的那一个)。
    expect(c.group).toContain("format('{0}-{1}', github.event_name, github.sha)")
    expect(c.group).toContain('github.event.pull_request.number')
  })
  it('pull_request 不限 base:叠起来的上层 PR(base 是 claude/…)也要有 CI,一串的闸门就是它', () => {
    expect(on.pull_request?.branches).toBeUndefined()
  })
  it('叠起来的 PR 和全量(每晚、发版 PR、master 推送)每个 changes 输出都强制 true,不按路径挑;手动分档按 scope 输出', () => {
    const stack = jobs.changes!.steps?.find(s => s.id === 'stack') as { if?: string; run?: string; env?: Record<string, string> } | undefined
    expect(stack?.if).toBe("github.event_name == 'workflow_dispatch' || github.ref == 'refs/heads/master' || (github.event_name == 'pull_request' && github.base_ref != 'dev')")
    expect(stack?.run).toContain('all=true')
    expect(stack?.run).not.toContain('${{')
    expect(stack?.env).toEqual({ EVENT: '${{ github.event_name }}', SCOPE: '${{ inputs.scope }}' })
    for (const [k, v] of Object.entries(jobs.changes!.outputs ?? {})) {
      if (!['full', 'heavy', 'desktop_full'].includes(k)) expect(v, k).toMatch(/^\$\{\{ steps\.stack\.outputs\.(all|native) \|\| /)
    }
    if (process.platform !== 'win32') {
      const runStack = (event: string, scope: string) => {
        const dir = mkdtempSync(join(tmpdir(), 'ci-stack-guard-'))
        try {
          const out = join(dir, 'out')
          writeFileSync(out, '')
          const r = spawnSync('bash', ['--noprofile', '--norc', '-e', '-c', stack!.run!], {
            cwd: dir, encoding: 'utf8', env: { PATH: process.env.PATH ?? '', EVENT: event, SCOPE: scope, GITHUB_OUTPUT: out },
          })
          expect(r.status, r.stderr).toBe(0)
          return readFileSync(out, 'utf8')
        } finally { rmSync(dir, { recursive: true, force: true }) }
      }
      expect(runStack('workflow_dispatch', '')).toBe('all=true\nnative=true\n')
      expect(runStack('workflow_dispatch', 'full')).toBe('all=true\nnative=true\n')
      expect(runStack('workflow_dispatch', 'gate')).toBe('all=true\n')
      expect(runStack('workflow_dispatch', 'desktop')).toBe('code=true\n')
      expect(runStack('push', '')).toBe('all=true\nnative=true\n')
    }
  })
})

// 2026-12-19:账号服务的正式部署原来只能在登录过 Cloudflare 的电脑上手敲。照中继那条进工作流,正式环境过主人审批。
describe('account.yml —— 账号服务的部署通道', () => {
  type Step = { name?: string; if?: string; run?: string }
  const wf = parse(readFileSync(join(HERE, '..', '.github', 'workflows', 'account.yml'), 'utf8')) as Record<string, unknown>
  const trigger = (wf.on ?? (wf as Record<string | number, unknown>)[true as unknown as string]) as {
    workflow_dispatch: { inputs: Record<string, { type?: string; default?: string; options?: string[] }> }
  }
  const job = (wf.jobs as Record<string, { if: string; environment: string; env: Record<string, string>; steps: Step[] }>).deploy!
  const step = (name: string) => job.steps.find(s => s.name === name)!

  it('受 ACCOUNT_DEPLOY 开关控制;production 过 account-production 审批', () => {
    expect(job.if).toContain("vars.ACCOUNT_DEPLOY == 'on'")
    expect(job.environment).toBe("${{ github.event.inputs.target == 'production' && 'account-production' || 'account-staging' }}")
  })
  it('手动触发缺省是只核对的 check;dev 推送没有输入,算部署 staging', () => {
    expect(trigger.workflow_dispatch.inputs.action).toMatchObject({ type: 'choice', default: 'check', options: ['check', 'deploy', 'rollback', 'generate-secrets'] })
    expect(job.env.ACTION).toBe("${{ github.event.inputs.action || 'deploy' }}")
    expect(job.env.TARGET).toBe("${{ github.event.inputs.target || 'staging' }}")
  })
  it('check 不改任何东西:迁移、部署只在 deploy 时跑,回滚只在 rollback 时跑', () => {
    for (const name of ['Test before deploy', 'Migrate', 'Deploy']) expect(step(name).if).toBe("env.ACTION == 'deploy'")
    expect(step('Rollback').if).toBe("env.ACTION == 'rollback'")
    expect(step('Health').if).toBe("env.ACTION == 'deploy' || env.ACTION == 'rollback'")
    expect(step('Generate missing secrets').if).toBe("env.ACTION == 'generate-secrets'")
  })
  it('核对 secrets 只看名字:用 secret list;写 secret 只有 generate-secrets 这一步,只写脚本生成的、缺的那几把', () => {
    expect(step('Secret names').run).toContain('wrangler secret list')
    const run = step('Secrets present').run!
    const writers = job.steps.filter(s => /secret (put|bulk)/.test(s.run ?? ''))
    expect(writers.map(s => s.name)).toEqual(['Generate missing secrets'])
    expect(writers[0]!.run).toContain('bun scripts/account-generate-secrets.ts "$TARGET" "$SECRET_NAMES"')
    expect(writers[0]!.run).toMatch(/trap 'rm -f "\$f"' EXIT/)
    expect(writers[0]!.run).not.toMatch(/cat "\$f"|echo .*\$f|::set-output/)
    for (const name of ['JWT_SIGNING_KEYS', 'EMAIL_CODE_SECRET', 'TURNSTILE_SECRET', 'GOOGLE_CLIENT_SECRET', 'APPLE_PRIVATE_KEY', 'APPLE_TOKEN_ENCRYPTION_KEY', 'RESEND_API_KEY']) expect(run).toContain(name)
  })
  // 2026-12-20 production 第一次部署:自定义域名刚建,GitHub 机器第一轮解析不到(curl 退出 6),
  // `bash -e` 下 login=$(curl …) 直接把脚本带走,重试循环一轮没跑,服务好好的却报红。
  it('Health 在 bash -e 下真跑:第一轮域名还解析不到,也要等到下一轮', () => {
    const dir = mkdtempSync(join(tmpdir(), 'account-health-guard-'))
    try {
      const bash = process.platform === 'win32'
        ? join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Git', 'bin', 'bash.exe')
        : 'bash'
      const result = spawnSync(bash, ['--noprofile', '--norc', '-e', '-c', `
curl() {
  case "$*" in
    *jwks*) if [ -f second ]; then echo '{"keys":[{}]}'; else return 6; fi ;;
    *login*) if [ -f second ]; then printf 200; else printf 000; touch second; return 6; fi ;;
    *) return 2 ;;
  esac
}
bun() { input=$(cat); case "$input" in *keys*) echo 1 ;; *) echo 0 ;; esac; }
sleep() { :; }
${step('Health').run}`], { cwd: dir, encoding: 'utf8', env: { ...process.env, HOST: 'account.example.test' } })
      expect(result.error).toBeUndefined()
      expect(result.status, result.stdout + result.stderr).toBe(0)
      expect(result.stdout).toContain('jwks keys=1 login=200')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('nightly.yml —— 每晚全量', () => {
  const text = readFileSync(join(HERE, '..', '.github', 'workflows', 'nightly.yml'), 'utf8')
  const wf = parse(text) as { on: { schedule: Array<{ cron: string }> }; permissions: Record<string, string>; jobs: Record<string, { steps: Array<{ uses?: string; with?: Record<string, unknown>; run?: string }> }> }
  it('每天一次,对着 dev 跑,能触发 CI、能开 issue', () => {
    expect(wf.on.schedule[0]!.cron).toMatch(/^\d+ \d+ \* \* \*$/)
    expect(wf.permissions).toEqual({ contents: 'read', actions: 'write', issues: 'write' })
    const steps = wf.jobs.full!.steps
    expect(steps.find(s => s.uses?.startsWith('actions/checkout@'))?.with?.ref).toBe('dev')
    expect(steps.some(s => s.run === 'bun scripts/nightly-full.ts')).toBe(true)
  })
})
