import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { fakeState, gitReply, greenTriage, makeFakeDeps, memoryStore, type FakeOpts } from './pipeline.fixture'
import type { SelfChangeState } from './state'
import { failingTestFiles, SUMMARY_MAX_CHARS, steps } from './steps'

const HEAD_SHA = 'a'.repeat(40)
const BASE_SHA = 'b'.repeat(40)
/** `testConfig()` 里的 workdir。 */
const WORKDIR = '/w'
/** 中枢克隆:只 fetch、只管工作树。 */
const HUB_DIR = join(WORKDIR, 'repo')
/** `fakeState()` 那条运行自己的工作树(`<workdir>/runs/<id>`)。 */
const RUN_DIR = join(WORKDIR, 'runs', 'ab12cd34')

/** 一条 git 的「头两个词 + 它跑在哪儿」—— cwd 断言读起来能看出是哪条命令。 */
function whereGit(rec: { gitCwd: Array<{ args: string[]; cwd: string | undefined }> }): Array<[string, string | undefined]> {
  return rec.gitCwd.map(r => [r.args.slice(0, 2).join(' '), r.cwd])
}

describe('intake', () => {
  it('停机了就不干活(blocked)', async () => {
    const { deps, rec } = makeFakeDeps({ config: { haltedAt: 1_699_000_000_000, haltReason: 'selftest_failed_rolled_back' } })
    const out = await steps.intake(fakeState(), deps)
    expect(out).toMatchObject({ ok: false, fail: 'self_change_halted' })
    expect(out.detail).toContain('selftest_failed_rolled_back')
    expect(rec.notices).toEqual([])
  })

  it('今天跑够了就不干活,而且不把自己算进去', async () => {
    const now = 1_700_000_000_000
    const today = [1, 2].map(i => fakeState({ id: `same-day-${i}`, startedAt: now - 1000 }))
    const mine = fakeState({ id: 'mine', startedAt: now })
    const { deps } = makeFakeDeps({ config: { maxPerDay: 3 }, now: () => now, state: memory([...today, mine]) })
    // 自己 + 两条 = 3 条,但上限算的是「别的」,所以还能跑。
    expect(await steps.intake(mine, deps)).toMatchObject({ ok: true, next: 'repo' })

    const { deps: deps2 } = makeFakeDeps({ config: { maxPerDay: 2 }, now: () => now, state: memory([...today, mine]) })
    expect(await steps.intake(mine, deps2)).toMatchObject({ ok: false, fail: 'self_change_quota' })
  })

  it('daemon 没起就不干活(没人能拍板)', async () => {
    const { deps } = makeFakeDeps({ health: false })
    expect(await steps.intake(fakeState(), deps)).toMatchObject({ ok: false, fail: 'daemon_not_running' })
  })

  it('三道门都过 ⇒ 报一句开始', async () => {
    const { deps, rec } = makeFakeDeps()
    const s = fakeState()
    expect(await steps.intake(s, deps)).toEqual({ ok: true, next: 'repo' })
    expect(rec.notices[0]).toContain('自改 #ab12cd34 开始:给 flake 表加一行')
    // 报出去的原话也要留在 state 里,事后追账不用去翻微信。
    expect(s.notices).toEqual(rec.notices)
  })
})

function memory(rows: ReturnType<typeof fakeState>[]): ReturnType<typeof makeFakeDeps>['deps']['state'] {
  return {
    load: id => rows.find(r => r.id === id) ?? null,
    save: () => {},
    list: () => rows,
    countSince: ts => rows.filter(r => r.startedAt >= ts).length,
  }
}

describe('repo', () => {
  it('没有中枢克隆就 clone,有就 fetch;两条路都给这一条运行开一个自己的工作树', async () => {
    const s = fakeState()
    const fresh = makeFakeDeps({ exists: () => false, git: gitReply({ 'rev-parse origin/dev': BASE_SHA }) })
    expect(await steps.repo(s, fresh.deps)).toEqual({ ok: true, next: 'implement' })
    expect(fresh.rec.git[0]).toEqual(['clone', 'file:///tmp/remote.git', 'repo'])
    const lines = fresh.rec.git.map(a => a.join(' '))
    expect(lines).toContain('worktree prune')
    expect(lines).toContain(`worktree add -B self/ab12cd34 ${RUN_DIR} origin/dev`)
    // 中枢克隆里不再 checkout 业务分支 —— 那一手正是「B 在 A 的树底下换文件」的来源。
    expect(lines.some(l => l.startsWith('checkout'))).toBe(false)
    expect(lines.some(l => l.startsWith('reset --hard'))).toBe(false)
    expect(s.baseSha).toBe(BASE_SHA)
    expect(fresh.files.get(join('/w', 'briefs', 'ab12cd34.md'))).toContain('自改 #ab12cd34')
    expect(fresh.rec.exec[0]).toEqual(['bun', 'install', '--frozen-lockfile'])
    // 装依赖在工作树里跑,不在中枢克隆里。
    expect(fresh.rec.execOpts[0]?.cwd).toBe(RUN_DIR)
    // **repo 步一条 git 都不打在这条运行的工作树里**:clone 在 workdir 上
    // (那时候中枢还不存在),其余全在中枢。
    expect(whereGit(fresh.rec)).toEqual([
      ['clone file:///tmp/remote.git', WORKDIR],
      ['worktree prune', HUB_DIR],
      ['worktree add', HUB_DIR],
      ['rev-parse origin/dev', HUB_DIR],
    ])

    const reused = makeFakeDeps({ exists: () => true, git: gitReply({ 'rev-parse origin/dev': BASE_SHA }) })
    await steps.repo(fakeState(), reused.deps)
    // 同一个 id 重跑(`--resume` 到 repo):旧工作树要先让路;分支用 `-B` 让路
    // (不是无条件 `branch -D` —— 新 id 的分支本来就不存在,那条注定失败一次)。
    expect(whereGit(reused.rec)).toEqual([
      ['fetch origin', HUB_DIR],
      ['worktree prune', HUB_DIR],
      ['worktree remove', HUB_DIR],
      ['worktree add', HUB_DIR],
      ['rev-parse origin/dev', HUB_DIR],
    ])
    expect(reused.rec.git.map(a => a.join(' '))).toEqual(expect.arrayContaining([
      `worktree remove --force ${RUN_DIR}`,
      `worktree add -B self/ab12cd34 ${RUN_DIR} origin/dev`,
    ]))
    expect(reused.rec.git.some(a => a[0] === 'branch')).toBe(false)
  })

  // 没有清理器的话 `<workdir>/runs` 会一条一条攒下去。但门**不是「收场了没」,
  // 是「这条运行还有没有人可能接着跑」**:`--resume` 从 state.step 起步,只有
  // deploy 会重开工作树 —— 扫掉一条停在 approval 的树,`--resume` 的第一条 git
  // 就在不存在的 cwd 里 spawn(ENOENT),而那轮实现已经花过钱了。
  it('只扫不可恢复的终局(done / declined / abandoned)且超过一天的;能 resume 的一律不碰', async () => {
    const now = 1_700_000_000_000
    const day = 25 * 60 * 60_000
    const { deps, rec } = makeFakeDeps({
      exists: () => true,
      now: () => now,
      state: memoryStore([
        fakeState({ id: 'done1111', result: 'done', updatedAt: now - day }),
        fakeState({ id: 'deny1111', result: 'declined', updatedAt: now - day }),
        // `--abandon` 删树失败时留下的那种:主人已经说了不接,下一条顺手补删。
        fakeState({ id: 'aban1111', result: 'abandoned', updatedAt: now - day }),
        fakeState({ id: 'fresh111', result: 'done', updatedAt: now - 60_000 }),
        fakeState({ id: 'nores111', result: null, updatedAt: now - day }),
        // 下面这几条文档明说 `--resume` 能接着跑 —— 扫了就接不回来了。
        fakeState({ id: 'timeo111', result: 'approval_timeout', updatedAt: now - day }),
        fakeState({ id: 'noci1111', result: 'ci_unavailable', updatedAt: now - day }),
        fakeState({ id: 'confl111', result: 'merge_conflict', updatedAt: now - day }),
        fakeState({ id: 'exhau111', result: 'tests_exhausted', updatedAt: now - day }),
        fakeState({ id: 'depfa111', result: 'deploy_failed', updatedAt: now - day }),
      ]),
      git: gitReply({ 'rev-parse origin/dev': BASE_SHA }),
    })
    expect(await steps.repo(fakeState(), deps)).toMatchObject({ ok: true })
    const removed = rec.git.filter(a => a[0] === 'worktree' && a[1] === 'remove').map(a => a[3])
    expect(removed).toContain(join(WORKDIR, 'runs', 'done1111'))
    expect(removed).toContain(join(WORKDIR, 'runs', 'deny1111'))
    expect(removed).toContain(join(WORKDIR, 'runs', 'aban1111'))
    for (const kept of ['fresh111', 'nores111', 'timeo111', 'noci1111', 'confl111', 'exhau111', 'depfa111']) {
      expect(removed, kept).not.toContain(join(WORKDIR, 'runs', kept))
    }
  })

  it('清理失败不影响这一条(老工作树删不掉只记一笔)', async () => {
    const now = 1_700_000_000_000
    const { deps } = makeFakeDeps({
      exists: () => true,
      now: () => now,
      state: memoryStore([fakeState({ id: 'done1111', result: 'done', updatedAt: now - 25 * 60 * 60_000 })]),
      git: args => (args[0] === 'worktree' && args[1] === 'remove' ? { code: 128, stderr: 'fatal: 不是工作树' } : undefined),
    })
    expect(await steps.repo(fakeState(), deps)).toMatchObject({ ok: true, next: 'implement' })
  })

  it('git 失败 ⇒ repo_failed,原文带上', async () => {
    const { deps } = makeFakeDeps({ exists: () => true, git: gitReply({ fetch: { code: 128, stderr: 'fatal: 远端没了' } }) })
    const out = await steps.repo(fakeState(), deps)
    expect(out).toMatchObject({ ok: false, fail: 'repo_failed' })
    expect(out.detail).toContain('fatal: 远端没了')
  })

  it('bun install 红了也是 repo_failed', async () => {
    const { deps } = makeFakeDeps({ exists: () => true, exec: () => ({ code: 1, stderr: 'lockfile 对不上' }) })
    expect(await steps.repo(fakeState(), deps)).toMatchObject({ ok: false, fail: 'repo_failed' })
  })
})

describe('implement', () => {
  it('执行者忘了提交 ⇒ 流水线替它提交,不算失败', async () => {
    const s = fakeState()
    const { deps, rec } = makeFakeDeps({
      git: gitReply({ 'status --porcelain': ' M src/a.ts\n', 'rev-list --count': '2\n' }),
    })
    expect(await steps.implement(s, deps)).toEqual({ ok: true, next: 'guard' })
    const commit = rec.git.find(a => a.includes('commit'))
    expect(commit?.at(-1)).toBe('自改 #ab12cd34:执行者未提交的改动')
    // 全局没身份 ⇒ 临时补一个,不然 git commit 会以「你是谁」整条失败。
    expect(commit?.slice(0, 4)).toEqual(['-c', 'user.name=wechat-cc self-change', '-c', 'user.email=self-change@wechat-cc.local'])
    expect(s.implement.sessionId).toBe('sess-1')
    expect(s.implement.costUsd).toBe(1)
  })

  it('只配了 user.email 没配 user.name 的机器,也要走临时身份', async () => {
    const { deps, rec } = makeFakeDeps({
      git: gitReply({
        'config --get user.email': 'owner@example.com\n',
        'config --get user.name': { code: 1 },
        'status --porcelain': ' M src/a.ts\n',
        'rev-list --count': '1\n',
      }),
    })
    expect(await steps.implement(fakeState(), deps)).toEqual({ ok: true, next: 'guard' })
    expect(rec.git.find(a => a.includes('commit'))?.[1]).toBe('user.name=wechat-cc self-change')
  })

  it('主人自己的身份齐全时就用他的,不加 -c', async () => {
    const { deps, rec } = makeFakeDeps({
      git: gitReply({ 'config --get': 'owner\n', 'status --porcelain': ' M src/a.ts\n', 'rev-list --count': '1\n' }),
    })
    await steps.implement(fakeState(), deps)
    expect(rec.git.find(a => a.includes('commit'))?.[0]).toBe('commit')
  })

  it('执行者最后那段话留进 state(拍板卡要用)', async () => {
    const s = fakeState()
    const long = 'x'.repeat(2000) + '\n收尾:改了 a.ts,跑了四条验证。'
    const { deps } = makeFakeDeps({
      runner: () => ({ text: long }),
      git: gitReply({ 'rev-list --count': '1\n' }),
    })
    await steps.implement(s, deps)
    expect(s.implement.summary).toContain('收尾:改了 a.ts')
    // 微信里一条几千字的卡片没人读 —— 留尾巴 1500 字。
    expect(s.implement.summary.length).toBe(SUMMARY_MAX_CHARS)
  })

  it('一个提交都没有 ⇒ no_changes(不进修复轮)', async () => {
    const { deps } = makeFakeDeps({ git: gitReply({ 'rev-list --count': '0\n' }) })
    const out = await steps.implement(fakeState(), deps)
    expect(out).toMatchObject({ ok: false, fail: 'no_changes' })
    expect(out.fixRound).toBeUndefined()
  })

  it('执行者自己失败 ⇒ implement_failed,带上 error', async () => {
    const { deps } = makeFakeDeps({ runner: () => ({ ok: false, error: 'claude_exit_null', text: '超时了' }) })
    const out = await steps.implement(fakeState(), deps)
    expect(out).toMatchObject({ ok: false, fail: 'implement_failed' })
    expect(out.detail).toContain('claude_exit_null')
  })
})

describe('guard', () => {
  it('碰了禁改清单 ⇒ forbidden_paths,列出文件', async () => {
    const { deps } = makeFakeDeps({ git: gitReply({ 'diff --name-only': 'src/a.ts\nsrc/cli/self-deploy.ts\n' }) })
    const out = await steps.guard(fakeState(), deps)
    expect(out).toMatchObject({ ok: false, fail: 'forbidden_paths' })
    expect(out.detail).toContain('src/cli/self-deploy.ts')
    expect(out.detail).not.toContain('- src/a.ts')
  })

  it('没碰 ⇒ 去跑测试', async () => {
    const { deps } = makeFakeDeps({ git: gitReply({ 'diff --name-only': 'src/a.ts\ndocs/x.md\n' }) })
    expect(await steps.guard(fakeState(), deps)).toEqual({ ok: true, next: 'tests' })
  })
})

describe('failingTestFiles', () => {
  it('认 FAIL 行、去 ANSI、去重;认不出来的给空表', () => {
    const out = failingTestFiles([
      ' \u001b[31mFAIL\u001b[0m  src/a.test.ts > 第一条',
      ' FAIL  src/a.test.ts > 第二条',
      ' FAIL  src/b/c.test.ts',
      'AssertionError: expected 1 to be 2',
    ].join('\n'))
    expect(out).toEqual(['src/a.test.ts', 'src/b/c.test.ts'])
    expect(failingTestFiles('timed out after 1800000ms')).toEqual([])
  })
})

describe('tests', () => {
  it('四条依次跑,全绿 ⇒ 去评审', async () => {
    const { deps, rec } = makeFakeDeps()
    expect(await steps.tests(fakeState(), deps)).toEqual({ ok: true, next: 'review' })
    expect(rec.exec.map(c => c.join(' '))).toEqual([
      'bun run typecheck', 'bun run depcheck', 'bun run test', 'npm run test:node -- --reporter=dot',
    ])
  })

  it('第一条红就停,失败尾巴(去 ANSI)进修复轮', async () => {
    const { deps, rec } = makeFakeDeps({
      exec: (_cmd, args) => args.includes('depcheck') ? { code: 1, stdout: '[31mFAIL src/a.test.ts[0m' } : undefined,
      git: gitReply({ 'diff --name-only': 'src/a.ts\n' }),
    })
    const out = await steps.tests(fakeState(), deps)
    expect(out.fixRound).toBe('tests')
    expect(out.detail).toContain('FAIL src/a.test.ts')
    expect(out.detail).not.toContain('[31m')
    expect(out.fixPrompt).toContain('本地测试没过')
    // src/a.test.ts ↔ src/a.ts:红的正是这轮改的东西,不重跑,直接交回。
    expect(rec.exec.length).toBe(2)
  })

  // 真机 f65f4c09:满载机器把整套测试拖超时,红的跟这次改动毫无关系,
  // 修复轮却花了 $10 让执行者改了 10 个无关文件。抖动不该由执行者来「修」。
  it('红的测试文件与本次改动无关 ⇒ 原样重跑一次,绿了就接着走并记一笔抖动', async () => {
    let testCalls = 0
    const s = fakeState()
    const { deps, rec } = makeFakeDeps({
      exec: (cmd, args) => cmd === 'bun' && args.includes('test')
        ? (testCalls++ === 0 ? { code: 1, stdout: ' FAIL  src/unrelated.test.ts > 某个断言\n' } : undefined)
        : undefined,
      git: gitReply({ 'diff --name-only': 'docs/maintainer/ci-and-flakes.md\n' }),
    })
    expect(await steps.tests(s, deps)).toEqual({ ok: true, next: 'review' })
    expect(s.tests.flakes).toEqual(['bun run test'])
    expect(rec.exec.map(c => c.join(' '))).toEqual([
      'bun run typecheck', 'bun run depcheck', 'bun run test', 'bun run test', 'npm run test:node -- --reporter=dot',
    ])
  })

  it('一条 FAIL 都解析不出来(整套被超时杀掉)也当抖动重跑', async () => {
    let calls = 0
    const s = fakeState()
    const { deps, rec } = makeFakeDeps({
      exec: (cmd) => cmd === 'bun' && calls++ === 2 ? { code: 1, stderr: 'timed out after 1800000ms\n' } : undefined,
      git: gitReply({ 'diff --name-only': 'docs/x.md\n' }),
    })
    expect(await steps.tests(s, deps)).toEqual({ ok: true, next: 'review' })
    expect(s.tests.flakes).toEqual(['bun run test'])
    expect(rec.exec.length).toBe(5)
  })

  it('无关的红重跑还是红 ⇒ 照旧进修复轮(带第二次的输出)', async () => {
    const { deps, rec } = makeFakeDeps({
      exec: (_cmd, args) => args.includes('depcheck')
        ? { code: 1, stdout: ' FAIL  src/unrelated.test.ts\n' }
        : undefined,
      git: gitReply({ 'diff --name-only': 'docs/x.md\n' }),
    })
    const out = await steps.tests(fakeState(), deps)
    expect(out.fixRound).toBe('tests')
    expect(out.detail).toContain('src/unrelated.test.ts')
    // typecheck + depcheck + depcheck(重跑)
    expect(rec.exec.length).toBe(3)
  })

  // typecheck / depcheck 的红是确定性的:它们没有 FAIL 行不是因为抖动,
  // 是因为它们压根不长那个样子。重跑一次只是白等。
  it('typecheck / depcheck 红了一律直接进修复轮,不重跑', async () => {
    for (const which of ['typecheck', 'depcheck']) {
      const { deps, rec } = makeFakeDeps({
        exec: (_cmd, args) => args.includes(which) ? { code: 1, stdout: 'error TS2353: …' } : undefined,
        git: gitReply({ 'diff --name-only': 'docs/x.md\n' }),
      })
      const out = await steps.tests(fakeState(), deps)
      expect(out.fixRound).toBe('tests')
      expect(rec.exec.length).toBe(which === 'typecheck' ? 1 : 2)
    }
  })

  it('改动文件列表问不出来时不敢判抖动:不重跑,直接进修复轮', async () => {
    const { deps, rec } = makeFakeDeps({
      exec: (_cmd, args) => args.includes('depcheck') ? { code: 1, stdout: 'boom' } : undefined,
      git: gitReply({ 'diff --name-only': { code: 128, stderr: 'fatal: bad revision' } }),
    })
    expect((await steps.tests(fakeState(), deps)).fixRound).toBe('tests')
    expect(rec.exec.length).toBe(2)
  })

  it('修复轮的提示词里写着范围纪律(不准为了变绿放宽阈值)', async () => {
    const { deps } = makeFakeDeps({
      exec: (_cmd, args) => args.includes('depcheck') ? { code: 1, stdout: ' FAIL  src/a.test.ts\n' } : undefined,
      git: gitReply({ 'diff --name-only': 'src/a.ts\n' }),
    })
    const out = await steps.tests(fakeState(), deps)
    expect(out.fixPrompt).toContain('与本次改动无关')
    expect(out.fixPrompt).toContain('不要调超时')
  })
})

describe('review', () => {
  it('approve ⇒ 去 CI;findings 记在 state 上', async () => {
    const s = fakeState()
    const { deps, rec } = makeFakeDeps({
      runner: () => ({ text: '还行。\n```json\n{"verdict":"approve","findings":[{"severity":"minor","summary":"命名可以再好点"}]}\n```' }),
      git: gitReply({ 'rev-parse HEAD': HEAD_SHA }),
    })
    expect(await steps.review(s, deps)).toEqual({ ok: true, next: 'ci' })
    expect(rec.runner[0]?.readOnly).toBe(true)
    expect(s.review.verdict).toBe('approve')
    expect(s.review.findings).toEqual([{ severity: 'minor', summary: '命名可以再好点' }])
  })

  it('给了 reviewer ⇒ 评审走它(不走实现那个 runner),谁审、为什么记进 state', async () => {
    const s = fakeState()
    const { deps, rec } = makeFakeDeps({ git: gitReply({ 'rev-parse HEAD': HEAD_SHA }) })
    const seen: boolean[] = []
    deps.reviewer = () => ({
      choice: { id: 'codex', why: '实现是 Claude,评审换 Codex' },
      runner: { run: async (input) => { seen.push(input.readOnly === true); return { ok: true, sessionId: 't1', text: '{"verdict":"approve","findings":[]}', costUsd: 0, turns: 1, stderrTail: [], timedOut: false } } },
    })
    expect(await steps.review(s, deps)).toEqual({ ok: true, next: 'ci' })
    expect(seen).toEqual([true])
    expect(rec.runner).toEqual([]) // 实现那个 runner 一次都没被叫
    expect(s.review.by).toBe('codex')
    expect(s.review.why).toContain('Codex')
    expect(s.review.sessionId).toBe('t1')
  })

  it('有 important ⇒ 修复轮', async () => {
    const { deps } = makeFakeDeps({
      runner: () => ({ text: '```json\n{"verdict":"changes","findings":[{"severity":"important","file":"src/a.ts","line":3,"summary":"错误吞了"}]}\n```' }),
      git: gitReply({ 'rev-parse HEAD': HEAD_SHA }),
    })
    const out = await steps.review(fakeState(), deps)
    expect(out.fixRound).toBe('review')
    expect(out.fixPrompt).toContain('src/a.ts:3 错误吞了')
  })

  it('评审只是改脏了工作树(HEAD 没动)⇒ 也要 reset --hard,不能只 checkout 索引', async () => {
    const s = fakeState()
    const { deps, rec } = makeFakeDeps({
      runner: () => ({ text: '```json\n{"verdict":"approve","findings":[]}\n```' }),
      git: gitReply({ 'status --porcelain': 'M  src/a.ts\n', 'rev-parse HEAD': HEAD_SHA }),
    })
    const out = await steps.review(s, deps)
    expect(out.fixRound).toBe('review')
    expect(s.review.verdict).toBe('changes')
    expect(s.review.findings[0]).toEqual({ severity: 'important', summary: '评审会话改了工作树,已还原' })
    // `M ` 是**已暂存**的改动:`checkout -- .` 会把索引刷回工作树,等于原样留着,
    // 接着的 review 修复轮就会把评审的手笔提交进去。必须硬还原。
    expect(rec.git.some(a => a.join(' ') === `reset --hard ${HEAD_SHA}`)).toBe(true)
    expect(rec.git.some(a => a.join(' ') === 'clean -fd')).toBe(true)
    expect(rec.git.some(a => a.join(' ') === 'checkout -- .')).toBe(false)
  })

  it('评审动了 HEAD ⇒ 硬还原到评审前那个 HEAD', async () => {
    let calls = 0
    const { deps, rec } = makeFakeDeps({
      runner: () => ({ text: '```json\n{"verdict":"approve","findings":[]}\n```' }),
      git: args => {
        if (args.join(' ') === 'rev-parse HEAD') return { stdout: calls++ === 0 ? HEAD_SHA : 'c'.repeat(40) }
        return undefined
      },
    })
    const out = await steps.review(fakeState(), deps)
    expect(out.fixRound).toBe('review')
    expect(rec.git.some(a => a.join(' ') === `reset --hard ${HEAD_SHA}`)).toBe(true)
  })

  it('判了 changes 却一条 critical / important 都没列 ⇒ 照样回一轮修复轮', async () => {
    const s = fakeState()
    const { deps } = makeFakeDeps({
      runner: () => ({ text: '```json\n{"verdict":"changes","findings":[{"severity":"minor","summary":"命名可以再好点"}]}\n```' }),
      git: gitReply({ 'rev-parse HEAD': HEAD_SHA }),
    })
    const out = await steps.review(s, deps)
    // 「说要改却说不出哪里要改」不该当成放行 —— spec 的「只剩 minor ⇒ 通过」
    // 说的是 approve 那一边。
    expect(out.fixRound).toBe('review')
    expect(out.fixPrompt).toContain('命名可以再好点')
    expect(s.review.verdict).toBe('changes')
  })

  it('judge 一条意见都没给的 changes 也回修复轮', async () => {
    const { deps } = makeFakeDeps({
      runner: () => ({ text: '```json\n{"verdict":"changes","findings":[]}\n```' }),
      git: gitReply({ 'rev-parse HEAD': HEAD_SHA }),
    })
    const out = await steps.review(fakeState(), deps)
    expect(out.fixRound).toBe('review')
    expect(out.detail).toContain('一条意见都没列出来')
  })

  it('approve + 只剩 minor ⇒ 照旧放行(这条没变)', async () => {
    const { deps } = makeFakeDeps({
      runner: () => ({ text: '```json\n{"verdict":"approve","findings":[{"severity":"minor","summary":"小事"}]}\n```' }),
      git: gitReply({ 'rev-parse HEAD': HEAD_SHA }),
    })
    expect(await steps.review(fakeState(), deps)).toEqual({ ok: true, next: 'ci' })
  })

  // 真机 f65f4c09:越界改动只被记了一条 minor 就合进了 dev。现在它是 important,
  // 而且修复轮要的是「还原」不是「修」—— 让执行者去「修」那些文件等于让它接着改。
  it('scope: 的 important ⇒ 修复轮的提示词是还原,带文件清单和 checkout 命令', async () => {
    const { deps } = makeFakeDeps({
      runner: () => ({ text: '```json\n{"verdict":"changes","findings":[{"severity":"important","file":"vitest.config.ts","summary":"scope:vitest.config.ts 把超时从 5s 放到 20s,与需求无关"},{"severity":"important","summary":"scope:src/fixture.ts 顺手改了夹具"}]}\n```' }),
      git: gitReply({ 'rev-parse HEAD': HEAD_SHA, 'diff --name-only': 'docs/x.md\nvitest.config.ts\nsrc/fixture.ts\n' }),
    })
    const out = await steps.review(fakeState(), deps)
    expect(out.fixRound).toBe('review')
    expect(out.fixPrompt).toContain('还原')
    expect(out.fixPrompt).toContain('vitest.config.ts')
    expect(out.fixPrompt).toContain('src/fixture.ts')
    expect(out.fixPrompt).toContain('git checkout origin/dev -- vitest.config.ts src/fixture.ts')
    // 越界的那条仍然原样进 detail(拍板卡和存盘里看得见)。
    expect(out.detail).toContain('scope:vitest.config.ts')
  })

  // 越界那条不能把同一轮里别的问题吞掉:只还原不修,下一轮评审照样把它打回来。
  it('一条 scope: + 一条 critical ⇒ 还原清单和那条 critical 都在提示词里', async () => {
    const { deps } = makeFakeDeps({
      runner: () => ({ text: '```json\n{"verdict":"changes","findings":[{"severity":"important","file":"vitest.config.ts","summary":"scope:vitest.config.ts 与需求无关"},{"severity":"critical","file":"src/a.ts","line":3,"summary":"新加的那段把错误吞了"}]}\n```' }),
      git: gitReply({ 'rev-parse HEAD': HEAD_SHA, 'diff --name-only': 'src/a.ts\nvitest.config.ts\n' }),
    })
    const out = await steps.review(fakeState(), deps)
    expect(out.fixPrompt).toContain('git checkout origin/dev -- vitest.config.ts')
    expect(out.fixPrompt).toContain('新加的那段把错误吞了')
    expect(out.detail).toContain('新加的那段把错误吞了')
  })

  // 评审给的「文件名」常常根本不是文件(「scope:与需求无关」的第一个词),
  // 或者是它自己想出来的路径。拿这种东西去 git checkout 只会白烧一轮预算。
  it('scope: 取不到真改过的文件(没写 file / 文件不在 diff 里)⇒ 退回普通修复提示词', async () => {
    const { deps } = makeFakeDeps({
      runner: () => ({ text: '```json\n{"verdict":"changes","findings":[{"severity":"important","summary":"scope:与需求无关"},{"severity":"important","file":"bogus.ts","summary":"scope:bogus.ts 顺手改的"}]}\n```' }),
      git: gitReply({ 'rev-parse HEAD': HEAD_SHA, 'diff --name-only': 'docs/x.md\n' }),
    })
    const out = await steps.review(fakeState(), deps)
    expect(out.fixRound).toBe('review')
    expect(out.fixPrompt).toContain('被独立评审判了要改')
    expect(out.fixPrompt).not.toContain('git checkout')
    expect(out.fixPrompt).toContain('scope:与需求无关')
  })

  it('没有 scope: 的 important 还是走原来那份修复提示词', async () => {
    const { deps } = makeFakeDeps({
      runner: () => ({ text: '```json\n{"verdict":"changes","findings":[{"severity":"important","file":"src/a.ts","summary":"错误吞了"}]}\n```' }),
      git: gitReply({ 'rev-parse HEAD': HEAD_SHA }),
    })
    const out = await steps.review(fakeState(), deps)
    expect(out.fixPrompt).toContain('被独立评审判了要改')
    expect(out.fixPrompt).not.toContain('git checkout')
  })

  it('评审会话本身失败 ⇒ review_failed', async () => {
    const { deps } = makeFakeDeps({ runner: () => ({ ok: false, error: 'claude_exit_null' }) })
    expect(await steps.review(fakeState(), deps)).toMatchObject({ ok: false, fail: 'review_failed' })
  })
})

describe('ci', () => {
  it('强推 self 分支 → triage 绿 ⇒ 去拍板', async () => {
    const s = fakeState()
    const { deps, rec } = makeFakeDeps({ git: gitReply({ 'rev-parse HEAD': HEAD_SHA }) })
    expect(await steps.ci(s, deps)).toEqual({ ok: true, next: 'approval' })
    expect(rec.git[0]).toEqual(['push', '-u', '--force', 'origin', 'self/ab12cd34'])
    expect(s.ci).toEqual({ runId: 42, url: 'https://github.com/x/y/actions/runs/42', verdict: 'green', sha: HEAD_SHA })
  })

  it('推完开进 dev 的 PR(CI 只认 PR 那一份);存盘里有就不再开', async () => {
    const s = fakeState({ request: '修一下 [migration-edit] 的事' })
    const { deps, rec } = makeFakeDeps({ git: gitReply({ 'rev-parse HEAD': HEAD_SHA }) })
    await steps.ci(s, deps)
    expect(rec.forge).toEqual([['ensurePr', 'self/ab12cd34', 'dev', '自改 #ab12cd34:修一下 的事']])
    expect(s.pr).toEqual({ number: 77, url: 'https://github.com/x/y/pull/77' })
    await steps.ci(s, deps)
    expect(rec.forge).toHaveLength(1)
  })

  it('开不了 PR ⇒ ci_unavailable(没有 PR 就没有 CI),不去等 triage', async () => {
    let triaged = false
    const { deps } = makeFakeDeps({ forge: { ensurePr: async () => { throw new Error('gh: not logged in') } } })
    deps.ciTriage = async o => { triaged = true; return { report: greenTriage(o.sha), exitCode: 0 } }
    const out = await steps.ci(fakeState(), deps)
    expect(out).toMatchObject({ ok: false, fail: 'ci_unavailable' })
    expect(out.detail).toContain('not logged in')
    expect(triaged).toBe(false)
  })

  it('不绿 ⇒ 修复轮,prompt 是 triage 的人读输出', async () => {
    const { deps } = makeFakeDeps({ git: gitReply({ 'rev-parse HEAD': HEAD_SHA }), ciTriage: o => greenTriage(o.sha, 'real') })
    const out = await steps.ci(fakeState(), deps)
    expect(out.fixRound).toBe('ci')
    expect(out.fixPrompt).toContain('verdict=real')
  })

  it('triage 退 2(没有运行 / 等超时 / gh 出错)⇒ ci_unavailable,不烧修复轮', async () => {
    const { deps } = makeFakeDeps({ git: gitReply({ 'rev-parse HEAD': HEAD_SHA }) })
    deps.ciTriage = async o => ({ report: { ...greenTriage(o.sha, 'unknown'), runId: null, url: null }, exitCode: 2 })
    const out = await steps.ci(fakeState(), deps)
    expect(out).toMatchObject({ ok: false, fail: 'ci_unavailable' })
    expect(out.fixRound).toBeUndefined()
    expect(out.detail).toContain('看不到 CI 结果')
  })

  it('推不上去 ⇒ push_failed', async () => {
    const { deps } = makeFakeDeps({ git: gitReply({ push: { code: 1, stderr: 'permission denied' } }) })
    expect(await steps.ci(fakeState(), deps)).toMatchObject({ ok: false, fail: 'push_failed' })
  })
})

describe('approval', () => {
  it('allow ⇒ 去合并;卡片里有需求 / 分支 / CI / 费用', async () => {
    const s = fakeState({ ci: { runId: 1, url: 'https://ci/1', verdict: 'green', sha: HEAD_SHA } })
    s.implement.summary = '把 flake 表补了一行,跑了四条验证全绿'
    s.implement.costUsd = 3.5
    s.review.costUsd = 0.5
    const { deps, rec } = makeFakeDeps({ git: gitReply({ 'diff --stat': ' src/a.ts | 2 +-\n' }) })
    expect(await steps.approval(s, deps)).toEqual({ ok: true, next: 'merge' })
    expect(rec.asks[0]).toContain('给 flake 表加一行')
    expect(rec.asks[0]).toContain('self/ab12cd34 → dev')
    expect(rec.asks[0]).toContain('https://ci/1')
    expect(rec.asks[0]).toContain('$4.00')
    // brief 里向执行者承诺过「最后那段话原样进拍板卡」—— 主人看 diffstat
    // 看不出为什么这么改。
    expect(rec.asks[0]).toContain('执行者说')
    expect(rec.asks[0]).toContain('把 flake 表补了一行,跑了四条验证全绿')
    expect(s.approval).toMatchObject({ hash: 'h1', code: 'AB12', decision: 'allow' })
  })

  // 「四条全绿」是最后的口径,但中间抖过一次的话主人有权在拍板前知道。
  it('抖动重跑过的命令在拍板卡上占一行;没抖过就没有这一行', async () => {
    const s = fakeState()
    s.tests.flakes = ['bun run test', 'npm run test:node -- --reporter=dot']
    const { deps, rec } = makeFakeDeps()
    await steps.approval(s, deps)
    expect(rec.asks[0]).toContain('测试抖动重跑:bun run test、npm run test:node -- --reporter=dot')

    const clean = makeFakeDeps()
    await steps.approval(fakeState(), clean.deps)
    expect(clean.rec.asks[0]).not.toContain('测试抖动重跑')
  })

  it('每 20 秒问一次,pending 期间不动', async () => {
    const { deps, rec } = makeFakeDeps({ decisions: ['pending', 'pending', 'allow'] })
    expect(await steps.approval(fakeState(), deps)).toEqual({ ok: true, next: 'merge' })
    expect(rec.sleeps).toEqual([20_000, 20_000])
  })

  it('deny ⇒ declined', async () => {
    const { deps } = makeFakeDeps({ decisions: ['deny'] })
    expect(await steps.approval(fakeState(), deps)).toMatchObject({ ok: false, fail: 'declined' })
    // 没开过 PR 就没什么可关的。
  })

  it('deny 且开过 PR ⇒ 关掉 PR,分支留着', async () => {
    const { deps, rec } = makeFakeDeps({ decisions: ['deny'] })
    expect(await steps.approval(fakeState({ pr: { number: 77, url: 'u' } }), deps)).toMatchObject({ ok: false, fail: 'declined' })
    expect(rec.forge).toEqual([['close', '77']])
    expect(rec.git.some(a => a.includes('--delete'))).toBe(false)
  })

  it('daemon 侧 timeout / undelivered ⇒ approval_timeout', async () => {
    for (const d of ['timeout', 'undelivered'] as const) {
      const { deps } = makeFakeDeps({ decisions: [d] })
      expect(await steps.approval(fakeState(), deps)).toMatchObject({ ok: false, fail: 'approval_timeout' })
    }
  })

  it('unknown 先多问一轮(daemon 可能只是在重启),不急着重发卡', async () => {
    const { deps, rec } = makeFakeDeps({ decisions: ['unknown', 'allow'] })
    expect(await steps.approval(fakeState(), deps)).toEqual({ ok: true, next: 'merge' })
    expect(rec.asks.length).toBe(1)
    expect(rec.sleeps).toEqual([20_000])
  })

  it('连着两次 unknown(卡真丢了)⇒ 重发一次;之后还 unknown 才算超时', async () => {
    const once = makeFakeDeps({ decisions: ['unknown', 'unknown', 'allow'] })
    expect(await steps.approval(fakeState(), once.deps)).toEqual({ ok: true, next: 'merge' })
    expect(once.rec.asks.length).toBe(2)

    const never = makeFakeDeps({ decisions: ['unknown'] })
    expect(await steps.approval(fakeState(), never.deps)).toMatchObject({ ok: false, fail: 'approval_timeout' })
    expect(never.rec.asks.length).toBe(2)
  })

  // 2026-09-18 真机:hash 只在内存里,盘上还是上一轮的结局和旧 hash ——
  // `--approve` 的三道门一道都过不了,第二条拍板口成了哑弹。开卡之后**立刻**落盘。
  it('开卡之后立刻落盘:等人的这段时间里,盘上就能查到 hash', async () => {
    const store = memoryStore()
    const { deps } = makeFakeDeps({ state: store, decisions: ['pending', 'allow'] })
    const s = fakeState({ step: 'approval' })
    // 轮询到 allow 之前,盘上必须已经是一条「活的、停在 approval、hash 在」的记录。
    let seen: SelfChangeState | null = null
    const orig = deps.sleep
    deps.sleep = async ms => { seen ??= store.load(s.id); await orig(ms) }
    expect(await steps.approval(s, deps)).toEqual({ ok: true, next: 'merge' })
    expect(seen).toMatchObject({ step: 'approval', result: null, approval: { hash: 'h1', code: 'AB12', delivered: true } })
    expect(seen!.approval.askedAt).not.toBeNull()
  })

  it('重发卡换了 hash ⇒ 新 hash 也立刻落盘(旧的已经没人认了)', async () => {
    const store = memoryStore()
    const { deps } = makeFakeDeps({ state: store, decisions: ['unknown', 'unknown', 'allow'] })
    const s = fakeState({ step: 'approval' })
    const saved: Array<string | null> = []
    const orig = deps.sleep
    deps.sleep = async ms => { saved.push(store.load(s.id)?.approval.hash ?? null); await orig(ms) }
    expect(await steps.approval(s, deps)).toEqual({ ok: true, next: 'merge' })
    expect(saved).toEqual(['h1', 'h2'])
  })

  // 2026-09-18 真机:CI 全绿之后拍板卡撞上 errcode=-2,整条白等到 approval_timeout。
  // 现在条目留在 daemon 的登记处,只是人不知道 —— 所以要在终端和微信各说一句
  // 还有哪两条路能拍,然后照常轮询(决定仍旧是 pending,不提前收工)。
  it('delivered:false ⇒ 记进 state、说一句别的拍板口,照常等主人', async () => {
    const s = fakeState()
    const { deps, rec } = makeFakeDeps({
      ask: () => ({ hash: 'h1', code: 'AB12', delivered: false }),
      decisions: ['pending', 'allow'],
    })
    const logs: string[] = []
    deps.log = l => { logs.push(l) }
    expect(await steps.approval(s, deps)).toEqual({ ok: true, next: 'merge' })
    expect(s.approval.delivered).toBe(false)
    const line = `微信卡没送到(外发不通);桌面权限卡或终端 wechat-cc self change --approve ${s.id} 都能拍板`
    expect(logs).toContain(line)
    expect(rec.notices).toContain(line)
    expect(s.notices).toContain(line)
    // 照常轮询,没有提前收工。
    expect(rec.sleeps).toEqual([20_000])
  })

  it('delivered:true ⇒ 一句多余的话都不说', async () => {
    const { deps, rec } = makeFakeDeps({ decisions: ['allow'] })
    await steps.approval(fakeState(), deps)
    expect(rec.notices).toEqual([])
  })

  it('卡根本发不出去 ⇒ owner_chat_unknown(blocked)', async () => {
    const { deps } = makeFakeDeps({ ask: () => null })
    expect(await steps.approval(fakeState(), deps)).toMatchObject({ ok: false, fail: 'owner_chat_unknown' })
  })

  it('等过了点 ⇒ approval_timeout', async () => {
    let now = 1_700_000_000_000
    const { deps } = makeFakeDeps({ decisions: ['pending'], now: () => (now += 40_000) })
    expect(await steps.approval(fakeState(), deps)).toMatchObject({ ok: false, fail: 'approval_timeout' })
  })
})

describe('merge', () => {
  it('顺序:detach → ci land 合 PR → fetch → 树放到合入提交上 → 装依赖 → 删远端分支', async () => {
    const s = fakeState({ ci: { runId: 1, url: null, verdict: 'green', sha: HEAD_SHA }, pr: { number: 77, url: 'u' } })
    const { deps, rec } = makeFakeDeps({ git: gitReply({ 'rev-parse HEAD': HEAD_SHA }) })
    expect(await steps.merge(s, deps)).toEqual({ ok: true, next: 'deploy' })
    // ci land 要 detached 的树;它合完,树才放到 dev 上(deploy 断言 HEAD == merge.sha)。
    expect(rec.git.map(a => a.join(' '))).toEqual([
      'checkout -q --detach', 'fetch origin dev', `merge-base --is-ancestor ${HEAD_SHA} origin/dev`, `checkout -q --detach ${HEAD_SHA}`, 'rev-parse HEAD',
      `diff --quiet ${HEAD_SHA} ${HEAD_SHA}`, `push --force-with-lease=refs/heads/self/ab12cd34:${HEAD_SHA} origin --delete self/ab12cd34`,
    ])
    expect(rec.forge).toEqual([['land', '77', 'dev']])
    // 全在这条运行自己的工作树里跑。
    expect(new Set(rec.gitCwd.map(r => r.cwd))).toEqual(new Set([RUN_DIR]))
    expect(rec.exec).toContainEqual(['bun', 'install', '--frozen-lockfile'])
    expect(s.merge).toEqual({ sha: HEAD_SHA, rebased: false })
    expect(rec.notices[0]).toContain('已合入 dev(PR #77')
    // 不再自己往 dev 推。
    expect(rec.git.some(a => a.join(' ').includes('HEAD:refs/heads/dev'))).toBe(false)
  })

  it('经合并队列合的:树放到这个 PR 的合入提交上,不是 dev 顶端(队列同批可能多快进了别人的)', async () => {
    const MERGE = 'm'.repeat(40)
    const s = fakeState({ pr: { number: 77, url: 'u' } })
    const { deps, rec } = makeFakeDeps({ git: gitReply({ 'rev-parse HEAD': MERGE }), forge: { land: async () => ({ exitCode: 0, message: '合完 1 层(经合并队列)', mergeSha: MERGE }) } })
    expect(await steps.merge(s, deps)).toEqual({ ok: true, next: 'deploy' })
    const lines = rec.git.map(a => a.join(' '))
    expect(lines).toContain(`merge-base --is-ancestor ${MERGE} origin/dev`)
    expect(lines).toContain(`checkout -q --detach ${MERGE}`)
    expect(lines).not.toContain('checkout -q --detach origin/dev')
    expect(s.merge.sha).toBe(MERGE)
  })

  it('合了但拿不到合入提交(走不走队列都一样)⇒ merge_failed、不部署(不拿 dev 顶端顶替)', async () => {
    for (const viaQueue of [true, false]) {
      const { deps, rec } = makeFakeDeps({ forge: { land: async () => ({ exitCode: 0, message: 'x', viaQueue }) } })
      const out = await steps.merge(fakeState({ pr: { number: 77, url: 'u' } }), deps)
      expect(out).toMatchObject({ ok: false, fail: 'merge_failed' })
      expect(rec.git.map(a => a.join(' ')).some(l => l.startsWith('checkout -q --detach '))).toBe(false)
    }
  })

  it('经合并队列合的:合入的树跟 PR 那一轮不一样也不记 rebased(组合是队列那一轮测过的)', async () => {
    const MERGE = 'm'.repeat(40)
    const s = fakeState({ ci: { runId: 1, url: null, verdict: 'green', sha: 'd'.repeat(40) }, pr: { number: 77, url: 'u' } })
    const { deps } = makeFakeDeps({ git: gitReply({ 'rev-parse HEAD': MERGE, 'diff --quiet': { code: 1 } }), forge: { land: async () => ({ exitCode: 0, message: 'x', mergeSha: MERGE, viaQueue: true }) } })
    await steps.merge(s, deps)
    expect(s.merge.rebased).toBe(false)
  })

  it('合之前同步过 dev ⇒ 按同步后那条(CI 跑过的)比,不报「CI 没跑过」,告诉主人同步过', async () => {
    const MERGE = 'm'.repeat(40)
    const SYNCED = 'e'.repeat(40)
    const s = fakeState({ ci: { runId: 1, url: null, verdict: 'green', sha: HEAD_SHA }, pr: { number: 77, url: 'u' } })
    const { deps, rec } = makeFakeDeps({
      git: gitReply({ 'rev-parse HEAD': MERGE, [`diff --quiet ${HEAD_SHA}`]: { code: 1 } }),
      forge: { land: async () => ({ exitCode: 0, message: 'x', mergeSha: MERGE, testedHead: SYNCED }) },
    })
    expect(await steps.merge(s, deps)).toEqual({ ok: true, next: 'deploy' })
    expect(rec.git.map(a => a.join(' '))).toContain(`diff --quiet ${SYNCED} ${MERGE}`)
    expect(rec.git.map(a => a.join(' '))).toContain(`push --force-with-lease=refs/heads/self/ab12cd34:${SYNCED} origin --delete self/ab12cd34`)
    // 主人批准的是哪条照旧记着,不被同步出来的那条盖掉。
    expect(s.ci.sha).toBe(HEAD_SHA)
    expect(s.merge).toEqual({ sha: MERGE, rebased: false })
    expect(rec.notices[0]).toContain('已同步并重跑 CI')
  })

  it('合入提交核不到在 dev 上 ⇒ merge_failed、不部署,也不退回 dev 顶端', async () => {
    const MERGE = 'm'.repeat(40)
    const { deps, rec } = makeFakeDeps({ git: gitReply({ 'merge-base --is-ancestor': { code: 1 } }), forge: { land: async () => ({ exitCode: 0, message: 'x', mergeSha: MERGE }) } })
    const out = await steps.merge(fakeState({ pr: { number: 77, url: 'u' } }), deps)
    expect(out).toMatchObject({ ok: false, fail: 'merge_failed' })
    expect(out.detail).toContain('不部署')
    expect(rec.git.map(a => a.join(' ')).some(l => l.startsWith('checkout -q --detach origin/dev') || l.startsWith(`checkout -q --detach ${MERGE}`))).toBe(false)
  })

  it('老存盘没有 PR ⇒ 先补开一个再合', async () => {
    const s = fakeState()
    const { deps, rec } = makeFakeDeps()
    expect(await steps.merge(s, deps)).toMatchObject({ ok: true })
    expect(rec.forge.map(f => f[0])).toEqual(['ensurePr', 'land'])
    expect(s.pr).toEqual({ number: 77, url: 'https://github.com/x/y/pull/77' })
  })

  it('合不进去(冲突 / dev 被人动过)⇒ merge_conflict,不删分支', async () => {
    for (const exitCode of [3, 4]) {
      const { deps, rec } = makeFakeDeps({ forge: { land: async () => ({ exitCode, message: '#77 合不进去:not mergeable' }) } })
      const out = await steps.merge(fakeState({ pr: { number: 77, url: 'u' } }), deps)
      expect(out).toMatchObject({ ok: false, fail: 'merge_conflict' })
      expect(out.detail).toContain('not mergeable')
      // 合不进去的时候 self 分支是这条改动**唯一**还留着的地方,不能删。
      expect(rec.git.some(a => a.includes('--delete'))).toBe(false)
    }
  })

  it('CI 红 / 超时 / gh 出错 ⇒ merge_failed', async () => {
    for (const exitCode of [1, 2, 5]) {
      const { deps } = makeFakeDeps({ forge: { land: async () => ({ exitCode, message: 'x' }) } })
      expect(await steps.merge(fakeState({ pr: { number: 77, url: 'u' } }), deps)).toMatchObject({ ok: false, fail: 'merge_failed' })
    }
  })

  it('开不了 PR ⇒ merge_failed,不去合', async () => {
    const { deps, rec } = makeFakeDeps({ forge: { ensurePr: async () => { throw new Error('gh 没登录') } } })
    const out = await steps.merge(fakeState(), deps)
    expect(out).toMatchObject({ ok: false, fail: 'merge_failed' })
    expect(out.detail).toContain('gh 没登录')
    expect(rec.forge.some(f => f[0] === 'land')).toBe(false)
  })

  it('合入的树跟 CI 跑的不一样(等拍板期间 dev 动了)⇒ 记 rebased', async () => {
    const s = fakeState({ ci: { runId: 1, url: null, verdict: 'green', sha: 'd'.repeat(40) }, pr: { number: 77, url: 'u' } })
    const { deps } = makeFakeDeps({ git: gitReply({ 'rev-parse HEAD': HEAD_SHA, 'diff --quiet': { code: 1 } }) })
    expect(await steps.merge(s, deps)).toEqual({ ok: true, next: 'deploy' })
    expect(s.merge.rebased).toBe(true)
  })

  it('删远端分支失败只记一笔,不影响结果', async () => {
    const { deps } = makeFakeDeps({ git: gitReply({ '--delete': { code: 1, stderr: 'remote ref does not exist' } }) })
    expect(await steps.merge(fakeState(), deps)).toMatchObject({ ok: true, next: 'deploy' })
  })

  it('--no-deploy ⇒ 合完直接去写报告', async () => {
    const { deps, rec } = makeFakeDeps()
    expect(await steps.merge(fakeState({ noDeploy: true }), deps)).toEqual({ ok: true, next: 'report' })
    expect(rec.notices[0]).toContain('不部署')
  })
})

describe('deploy', () => {
  /** 部署前那条断言要问的两句话:工作树站在批准的那条提交上、干净。 */
  const ON_APPROVED = { 'rev-parse HEAD': `${HEAD_SHA}\n`, 'status --porcelain': '' }
  /** 合入过的一条(deploy 只从 merge 来,merge.sha 一定有)。 */
  const merged = (): SelfChangeState => fakeState({ merge: { sha: HEAD_SHA, rebased: false } })
  /** 工作树还在盘上(不走重建那条路)。 */
  const here = (over: FakeOpts = {}): ReturnType<typeof makeFakeDeps> =>
    makeFakeDeps({ exists: () => true, git: gitReply(ON_APPROVED), ...over })

  it('合出来的这一版 PR 上没测过 ⇒ 等它推进 dev 那一轮 CI;绿了才部署(--resume 直接从这一步起也一样)', async () => {
    const asked: unknown[] = []
    const { deps, rec } = here()
    deps.ciTriage = async o => { asked.push(o); return { report: greenTriage(o.sha), exitCode: 0 } }
    const s = fakeState({ merge: { sha: HEAD_SHA, rebased: true } })
    expect(await steps.deploy(s, deps)).toMatchObject({ ok: true })
    // pushBranch:同一个提交上 PR 的绿灯不算。
    expect(asked).toEqual([{ sha: HEAD_SHA, branch: 'dev', pushBranch: 'dev' }])
    expect(rec.deployed).toHaveLength(1)
  })

  it('合出来的这一版 CI 没绿 ⇒ 不构建、不部署、不推 fail_streak', async () => {
    const { deps, rec } = here({ ciTriage: o => greenTriage(o.sha, 'real') })
    const out = await steps.deploy(fakeState({ merge: { sha: HEAD_SHA, rebased: true } }), deps)
    expect(out).toMatchObject({ ok: false, fail: 'ci_unavailable' })
    expect(out.detail).toContain('--resume ab12cd34')
    expect(rec.exec).toEqual([])
    expect(rec.deployed).toEqual([])
    expect(rec.patches).toEqual([])
  })

  it('部署门:机器忙了一个小时 ⇒ machine_busy,不构建、不推 fail_streak', async () => {
    let t = 0
    const { deps, rec } = here({ now: () => t })
    deps.sleep = async ms => { t += ms }
    deps.machineLoad = () => ({ load1: 40, cpus: 18 })
    const out = await steps.deploy(merged(), deps)
    expect(out).toMatchObject({ ok: false, fail: 'machine_busy' })
    expect(out.detail).toContain('--resume ab12cd34')
    expect(t).toBe(60 * 60_000)
    expect(rec.exec).toEqual([])
    expect(rec.deployed).toEqual([])
    expect(rec.patches).toEqual([])
  })

  it('部署门:等着等着闲下来 ⇒ 照常构建部署', async () => {
    const loads = [40, 40, 2]
    const { deps, rec } = here()
    deps.machineLoad = () => ({ load1: loads.shift() ?? 2, cpus: 18 })
    expect(await steps.deploy(merged(), deps)).toMatchObject({ ok: true })
    expect(rec.deployed).toHaveLength(1)
  })

  it('部署门:网络守护不安全 / 读不到 ⇒ network_unprotected,不构建', async () => {
    for (const g of [null, { enabled: true, safe: false, detail: 'bx 断了' }]) {
      const { deps, rec } = here()
      deps.daemon.guard = async () => g
      expect(await steps.deploy(merged(), deps)).toMatchObject({ ok: false, fail: 'network_unprotected' })
      expect(rec.exec).toEqual([])
      expect(rec.patches).toEqual([])
    }
  })

  it('build-sidecar 红 ⇒ deploy_failed + fail_streak+1', async () => {
    const { deps, rec } = here({ exec: () => ({ code: 1, stderr: '编译错误' }) })
    expect(await steps.deploy(merged(), deps)).toMatchObject({ ok: false, fail: 'deploy_failed' })
    expect(rec.patches).toEqual([{ fail_streak: 1 }])
    expect(deps.config.failStreak).toBe(1)
  })

  it('部署失败 ⇒ deploy_failed + fail_streak+1', async () => {
    const { deps, rec } = here({ deploy: { ok: false, exitCode: 1, steps: [{ name: '健康门', ok: false, detail: '起不来' }], diagnostics: 'x' } })
    expect(await steps.deploy(merged(), deps)).toMatchObject({ ok: false, fail: 'deploy_failed' })
    expect(rec.patches).toEqual([{ fail_streak: 1 }])
  })

  it('部署注入件**抛异常**(launchagent 不对 / 非 darwin)⇒ 也是 deploy_failed + fail_streak+1', async () => {
    // 不接住的话异常跑到 run.ts 的兜底记成 crashed,而 crashed 既不加
    // fail_streak 也不停机 —— 停机护栏会在最该生效的那天整条失效。
    const s = merged()
    const { deps, rec } = here()
    deps.deploy = async () => { throw new Error('launchagent_not_found') }
    const out = await steps.deploy(s, deps)
    expect(out).toMatchObject({ ok: false, fail: 'deploy_failed' })
    expect(out.detail).toContain('launchagent_not_found')
    expect(rec.patches).toEqual([{ fail_streak: 1 }])
    expect(deps.config.failStreak).toBe(1)
    expect(s.deploy.ok).toBe(false)
  })

  it('成功 ⇒ 去自检,版本记进 state', async () => {
    const s = merged()
    const { deps, rec } = here()
    expect(await steps.deploy(s, deps)).toEqual({ ok: true, next: 'selftest' })
    expect(rec.exec[0]).toEqual(['bun', 'run', 'build-sidecar'])
    // 在**这条运行自己的工作树**的 apps/desktop 里跑,不是中枢克隆、也不是仓库根。
    expect(rec.execOpts[0]?.cwd).toBe(join(RUN_DIR, 'apps', 'desktop'))
    expect(rec.execOpts[0]?.timeoutMs).toBeGreaterThan(0)
    expect(rec.deployed).toEqual([RUN_DIR])
    // 断言那两条 git 也在工作树里问,不是在中枢里问。
    expect(whereGit(rec)).toEqual([['rev-parse HEAD', RUN_DIR], ['status --porcelain', RUN_DIR]])
    // 装的是哪条要写在盘上:`--resume` 时没有这一笔就没人说得清机器上是什么。
    expect(s.deploy).toEqual({ ok: true, version: '1.2.3', sha: HEAD_SHA, rolledBack: false })
  })

  // 2026-09-21:以前这里有一整套「部署前把共用克隆钉回批准的那条提交」
  // (fetch + merge-base --is-ancestor + checkout + reset --hard + clean -fd + 再验一遍)。
  // 那是给「所有自改共用一个目录」打的补丁。现在一次运行一个工作树,没有别人
  // 能动它 —— 补丁整条删掉,只留一条便宜的断言。
  describe('部署前那条断言', () => {
    const OTHER_SHA = 'c'.repeat(40)

    it('HEAD 不是批准的那条 ⇒ deploy_tree_mismatch,两个 sha 都写出来,不构建不部署', async () => {
      const s = merged()
      const { deps, rec } = here({ git: gitReply({ 'rev-parse HEAD': `${OTHER_SHA}\n`, 'status --porcelain': '' }) })
      const out = await steps.deploy(s, deps)
      expect(out).toMatchObject({ ok: false, fail: 'deploy_tree_mismatch' })
      expect(out.detail).toContain(HEAD_SHA)
      expect(out.detail).toContain(OTHER_SHA)
      // 那套补丁的三手一个都不该再出现。
      const lines = rec.git.map(a => a.join(' '))
      expect(lines.some(l => l.includes('--is-ancestor'))).toBe(false)
      expect(lines.some(l => l.startsWith('checkout'))).toBe(false)
      expect(lines.some(l => l.startsWith('reset --hard'))).toBe(false)
      expect(rec.exec).toEqual([])
      expect(rec.deployed).toEqual([])
      expect(s.deploy.sha).toBeNull()
      // 装错东西不算「机器坏了」:不加 fail_streak、不停机。
      expect(rec.patches).toEqual([])
    })

    it('工作树脏 ⇒ 也是 deploy_tree_mismatch(不洗、不猜,交给人)', async () => {
      const { deps, rec } = here({ git: gitReply({ 'rev-parse HEAD': `${HEAD_SHA}\n`, 'status --porcelain': ' M src/a.ts\n' }) })
      const out = await steps.deploy(merged(), deps)
      expect(out).toMatchObject({ ok: false, fail: 'deploy_tree_mismatch' })
      expect(out.detail).toContain('工作树脏')
      expect(rec.git.map(a => a.join(' '))).not.toContain('clean -fd')
      expect(rec.exec).toEqual([])
    })

    it('state 里压根没记合入的提交 ⇒ 也不构建(宁可要人来看一眼)', async () => {
      const { deps, rec } = here()
      const out = await steps.deploy(fakeState(), deps)
      expect(out).toMatchObject({ ok: false, fail: 'deploy_tree_mismatch' })
      expect(out.detail).toContain('merge.sha 为空')
      expect(rec.exec).toEqual([])
      expect(rec.git).toEqual([])
    })

    it('工作树整个不在了 ⇒ 按批准的那条重建一个 detached 的,装依赖,再断言再构建', async () => {
      const s = merged()
      const { deps, rec } = makeFakeDeps({ exists: () => false, git: gitReply(ON_APPROVED) })
      expect(await steps.deploy(s, deps)).toEqual({ ok: true, next: 'selftest' })
      const lines = rec.git.map(a => a.join(' '))
      // 目录被 rm 掉之后中枢里还登记着,不先 prune 的话 git 直接拒绝。
      expect(lines).toContain('worktree prune')
      expect(lines).toContain(`worktree add --detach ${RUN_DIR} ${HEAD_SHA}`)
      // 重建出来的树里没有 node_modules,不装一遍 build-sidecar 当场就红。
      expect(rec.exec).toEqual([['bun', 'install', '--frozen-lockfile'], ['bun', 'run', 'build-sidecar']])
      expect(rec.execOpts[0]?.cwd).toBe(RUN_DIR)
      // 重开工作树的两条打在中枢上,断言的两条打在重开出来的树里。
      expect(whereGit(rec)).toEqual([
        ['worktree prune', HUB_DIR],
        ['worktree add', HUB_DIR],
        ['rev-parse HEAD', RUN_DIR],
        ['status --porcelain', RUN_DIR],
      ])
      expect(s.deploy.sha).toBe(HEAD_SHA)
      expect(rec.deployed).toEqual([RUN_DIR])
    })

    it('重建工作树失败(批准的那条已经不在了)⇒ deploy_tree_mismatch,不构建', async () => {
      const { deps, rec } = makeFakeDeps({
        exists: () => false,
        git: args => (args[0] === 'worktree' && args[1] === 'add' ? { code: 128, stderr: 'fatal: invalid reference' } : undefined),
      })
      const out = await steps.deploy(merged(), deps)
      expect(out).toMatchObject({ ok: false, fail: 'deploy_tree_mismatch' })
      expect(out.detail).toContain('invalid reference')
      expect(rec.exec).toEqual([])
      expect(rec.deployed).toEqual([])
    })

    it('重建之后装依赖红了 ⇒ 也不构建(说不清要装什么,不是机器坏了)', async () => {
      const { deps, rec } = makeFakeDeps({ exists: () => false, git: gitReply(ON_APPROVED), exec: () => ({ code: 1, stderr: 'lockfile 对不上' }) })
      const out = await steps.deploy(merged(), deps)
      expect(out).toMatchObject({ ok: false, fail: 'deploy_tree_mismatch' })
      expect(out.detail).toContain('lockfile 对不上')
      expect(rec.exec).toEqual([['bun', 'install', '--frozen-lockfile']])
      expect(rec.patches).toEqual([])
    })

    it('git 自己失败 ⇒ 当对不上处理,不会一路抛成 crashed', async () => {
      const { deps, rec } = here({ git: args => (args[0] === 'rev-parse' ? { code: 128, stderr: 'not a git repository' } : undefined) })
      const out = await steps.deploy(merged(), deps)
      expect(out).toMatchObject({ ok: false, fail: 'deploy_tree_mismatch' })
      expect(out.detail).toContain('not a git repository')
      expect(rec.exec).toEqual([])
    })
  })
})

// 一次运行一个工作树的核心不变式:**哪条 git 跑在哪儿**。repo / deploy 那两步
// 各自在自己的用例里钉过(它们要碰中枢);剩下的步骤一条都不该碰中枢 —— 把
// `rebase` / `reset --hard` / `commit` 打到中枢上,是拿别人的树当自己的。
describe('git 的 cwd:中枢的归中枢,工作树的归工作树', () => {
  const REPLY = gitReply({
    'rev-parse HEAD': HEAD_SHA,
    'status --porcelain': ' M src/a.ts\n',
    'rev-list --count': '2\n',
    'diff --name-only': 'docs/x.md\n',
    'diff --stat': ' docs/x.md | 1 +\n',
  })

  const cases: Array<{ name: 'implement' | 'guard' | 'tests' | 'review' | 'approval' | 'merge'; over?: FakeOpts }> = [
    { name: 'implement' },
    { name: 'guard' },
    // tests 全绿时压根不问 git(改动文件列表只在红了才问),所以先弄红一条。
    { name: 'tests', over: { exec: (_cmd, args) => (args[1] === 'typecheck' ? { code: 1, stdout: 'tsc 报错' } : undefined) } },
    { name: 'review' },
    { name: 'approval' },
    { name: 'merge' },
  ]

  for (const { name, over } of cases) {
    it(`${name} 的每一条 git 都在这条运行的工作树里`, async () => {
      const { deps, rec } = makeFakeDeps({ git: REPLY, ...over })
      await steps[name](fakeState(), deps)
      // 一条都没问的话这条断言就是空转的 —— 先证明真问过。
      expect(rec.gitCwd.length).toBeGreaterThan(0)
      expect([...new Set(rec.gitCwd.map(r => r.cwd))]).toEqual([RUN_DIR])
    })
  }
})

describe('selftest', () => {
  it('一项红 ⇒ 回滚二进制 + fail_streak+1,并说清 dev 上的提交要人处理', async () => {
    const s = fakeState({ merge: { sha: HEAD_SHA, rebased: false } })
    const { deps, rec } = makeFakeDeps({ selftest: { workbench: true, chat: false } })
    const out = await steps.selftest(s, deps)
    expect(out).toMatchObject({ ok: false, fail: 'selftest_failed_rolled_back' })
    expect(out.detail).toContain('dev 上的提交 aaaaaaaa 还在,需要人处理')
    expect(rec.rolledBack).toEqual([RUN_DIR])
    expect(rec.patches).toEqual([{ fail_streak: 1 }])
    expect(s.selftest).toEqual({ workbench: true, chat: false })
  })

  it('自检注入件**抛异常** ⇒ 照样回滚 + fail_streak+1(跑不出结果 = 新二进制不可信)', async () => {
    const s = fakeState({ merge: { sha: HEAD_SHA, rebased: false } })
    const { deps, rec } = makeFakeDeps()
    deps.selftest = async () => { throw new Error('workbench 起不来') }
    const out = await steps.selftest(s, deps)
    expect(out).toMatchObject({ ok: false, fail: 'selftest_failed_rolled_back' })
    expect(out.detail).toContain('workbench 起不来')
    expect(out.detail).toContain('dev 上的提交 aaaaaaaa 还在,需要人处理')
    expect(rec.rolledBack).toEqual([RUN_DIR])
    expect(rec.patches).toEqual([{ fail_streak: 1 }])
  })

  it('回滚自己也抛 ⇒ deploy_failed + fail_streak+1,话说到「要人手工换回 .prev」', async () => {
    const s = fakeState({ merge: { sha: HEAD_SHA, rebased: false } })
    const { deps, rec } = makeFakeDeps({ selftest: { workbench: false, chat: true } })
    deps.rollback = async () => { throw new Error('launchagent_not_app_bundle') }
    const out = await steps.selftest(s, deps)
    expect(out).toMatchObject({ ok: false, fail: 'deploy_failed' })
    expect(out.detail).toContain('launchagent_not_app_bundle')
    expect(out.detail).toContain('.prev')
    expect(out.detail).toContain('dev 上的提交 aaaaaaaa 还在,需要人处理')
    expect(rec.patches).toEqual([{ fail_streak: 1 }])
  })

  it('全绿 ⇒ fail_streak 清零', async () => {
    const { deps, rec } = makeFakeDeps({ config: { failStreak: 1 } })
    expect(await steps.selftest(fakeState(), deps)).toEqual({ ok: true, next: 'report' })
    expect(rec.patches).toEqual([{ fail_streak: 0 }])
  })

  it('本来就是 0 就不写配置(别每条自改都去动 agent-config)', async () => {
    const { deps, rec } = makeFakeDeps()
    await steps.selftest(fakeState(), deps)
    expect(rec.patches).toEqual([])
  })
})

describe('report', () => {
  it('汇总一条:结果 / sha / 费用 / 自检两项', async () => {
    const s = fakeState({ merge: { sha: HEAD_SHA, rebased: false }, selftest: { workbench: true, chat: true } })
    s.implement.costUsd = 2
    s.review.costUsd = 1
    const { deps, rec } = makeFakeDeps()
    expect(await steps.report(s, deps)).toEqual({ ok: true, next: 'done' })
    expect(rec.notices[0]).toContain('自改 #ab12cd34 完成')
    expect(rec.notices[0]).toContain('$3.00')
    expect(rec.notices[0]).toContain('工作台 绿 · 对话 绿')
  })

  it('抖动重跑过的命令在收尾报告里也占一行', async () => {
    const s = fakeState({ merge: { sha: HEAD_SHA, rebased: false } })
    s.tests.flakes = ['bun run test']
    const { deps, rec } = makeFakeDeps()
    await steps.report(s, deps)
    expect(rec.notices[0]).toContain('测试抖动重跑:bun run test')
  })

  it('合入的那一版跟 PR 上测的不一样时要说出来', async () => {
    const s = fakeState({ ci: { runId: 1, url: null, verdict: 'green', sha: 'd'.repeat(40) }, merge: { sha: HEAD_SHA, rebased: true } })
    const { deps, rec } = makeFakeDeps()
    await steps.report(s, deps)
    expect(rec.notices[0]).toContain('跟 PR 上测的不一样')
  })
})
