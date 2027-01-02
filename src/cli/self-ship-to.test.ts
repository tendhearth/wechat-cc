import { expect, it, vi } from 'vitest'
import { checkCommitCiRuns, runShipTo, type ShipToDeps } from './self-ship-to'
import { selfCmd } from './commands/self'

const host = 'mini', app = "/远 端/CC's.app", opts = { host, remoteApp: app }
const version = '2.0 (abcdef123)', head = 'abcdef123'.padEnd(40, '0')
const ok = (stdout = '') => ({ status: 0, stdout, stderr: '' })
const bad = { status: 1, stdout: '', stderr: '失败' }
const result = { ok: true, exitCode: 0, rolledBack: false, oldVersion: '1', newVersion: version, steps: [] }
function fixture() {
  const calls: string[] = [], commands: string[][] = []
  let time = 0
  const replies: Record<string, ReturnType<typeof ok>> = {
    'cp -Rc': ok(), 'uname': ok('arm64'), 'test -d': ok(), 'plutil': ok(app + '/Contents/MacOS/CC'),
    'codesign -dv': ok('TeamIdentifier=TEAM123456'), 'stat -f': ok('1\n1'), 'df -k': ok('1048576'),
    'sysctl': ok('{ 2.00 1.00 0.00 }\n2'), '--version': ok('1'), '--verify-only': ok(JSON.stringify(result)),
    'nohup': ok(), 'cat ': ok(JSON.stringify(result)), 'rm -rf': ok(),
  }
  const deps: ShipToDeps = {
    input: { homeDir: '/家', uid: 501, platform: 'darwin', arch: 'arm64', repoRoot: '/仓库', stateDir: '/状态', plistXml: null },
    tree: () => ({ dirty: '', head, devHead: head, short: 'abcdef123' }),
    build: async () => { calls.push('构建'); return { ok: true, detail: '' } },
    temporary: () => '/临时', copy: (a,b) => { calls.push('复制'); expect(b).toBe('/临时/Tendhearth CC.app') },
    remove: vi.fn(), manifest: () => { calls.push('清单'); return 'a'.repeat(64) }, id: () => '唯一',
    fs: { exists: () => true, rename: vi.fn(), copyFile: vi.fn(), chmod: vi.fn(), unlink: vi.fn(), mtimeMs: () => null, readTail: () => '' },
    now: () => time, sleep: async ms => { time += ms }, log: vi.fn(), fetch: vi.fn() as unknown as typeof fetch, readFileToken: () => null,
    spawnSync(cmd,args) {
      if (cmd === 'security') {
        calls.push('证书')
        return ok('1) ' + 'A'.repeat(40) + ' "Developer ID Application: CC (TEAM123456)"')
      }
      if (cmd === 'codesign') {
        calls.push(args.includes('--verify') ? '验签' : args.includes('--identifier') ? '签名' : args.includes('--timestamp') ? '库' : '封包')
        return ok()
      }
      if (cmd === '/usr/bin/rsync') { calls.push('传'); commands.push(args.flatMap(a => a.split(' '))); return ok() }
      if (cmd !== 'ssh') { calls.push('探测'); return ok(version) }
      commands.push(args)
      const script = args.at(-1)!
      const key = Object.keys(replies).find(k => script.includes(k))
      if (!key) throw Error(script)
      calls.push(key)
      return replies[key]!
    },
  }
  return { deps, replies, calls, commands }
}
it('注册两条命令，内部入口隐藏', async () => {
  const commands = selfCmd.subCommands as {
    'ship-to': unknown
    'adopt-staged': () => Promise<{ meta: { hidden: boolean } }>
  }
  expect(commands['ship-to']).toBeDefined()
  expect((await commands['adopt-staged']()).meta.hidden).toBe(true)
})
it.each(['x y','x;id','user@x','-oProxyCommand',''])('拒绝主机 %s', async host => {
  const { deps, calls } = fixture()
  expect((await runShipTo(deps, { host })).ok).toBe(false)
  expect(calls).toEqual([])
})
it.each([true,false])('脏树为 %s，离开 dev 不动', async dirty => {
  const { deps, calls } = fixture()
  deps.tree = () => ({ dirty: dirty ? '有改动' : '', head, devHead: null, short: 'abcdef123' })
  expect((await runShipTo(deps, { host, allowOffDev: dirty })).exitCode).toBe(6)
  expect(calls).toEqual([])
})
it.each(['证书','授权'])('缺%s不连远端', async item => {
  const { deps, commands } = fixture()
  if (item === '证书') deps.spawnSync = () => bad
  else deps.fs.exists = () => false
  expect((await runShipTo(deps, opts)).ok).toBe(false)
  expect(commands).toEqual([])
})
it.each([
  ['uname',ok('x86_64')], ['test -d',bad], ['plutil',ok('/实际/CC')], ['codesign -dv',ok('TeamIdentifier=OTHER')],
  ['stat -f',ok('1\n2')], ['df -k',ok('1048575')], ['sysctl',ok('{ 2.1 1 0 }\n2')], ['--version',bad],
] as const)('摸底 %s 失败不构建不传', async (key, reply) => {
  const { deps, replies, calls } = fixture()
  replies[key] = reply
  const r = await runShipTo(deps,opts)
  expect(r.exitCode).toBe(key === 'sysctl' ? 3 : 7)
  if (key === 'plutil') expect(JSON.stringify(r)).toContain('/实际/CC')
  expect(calls.at(-1)).toBe(key)
  expect(calls).not.toContain('传')
})
it.each(['构建','签名','探测','提交','封包','验签','库'])('%s 失败不传', async phase => {
  const { deps, calls } = fixture()
  const spawn = deps.spawnSync
  if (phase === '构建') deps.build = async () => ({ ok: false, detail: '红' })
  deps.spawnSync = (cmd,args) => {
    const r = spawn(cmd,args)
    if (calls.at(-1) === phase) return bad
    if (calls.at(-1) === '探测' && phase === '提交') return ok('2.0 (错)')
    return r
  }
  expect((await runShipTo(deps, opts)).exitCode).toBe(phase === '构建' ? 4 : 1)
  expect(calls).not.toContain('传')
})
it.each([true,false])('演练为 %s，演练成功或清单失败都清暂存', async dryRun => {
  const { deps, replies, calls } = fixture()
  if (!dryRun) replies['--verify-only'] = { ...bad, stdout: JSON.stringify({ ...result, ok: false, exitCode: 1, steps: [{ name: '清单', ok: false, detail: '不符' }] }) }
  const r = await runShipTo(deps, { ...opts, dryRun, skipBuild: true })
  expect(r.ok).toBe(dryRun)
  expect(JSON.stringify(r)).toContain(dryRun ? '没有换包' : '不符')
  expect(calls.slice(-2)).toEqual(['--verify-only','rm -rf'])
  expect(calls).not.toContain('构建')
  expect(calls).not.toContain('nohup')
})
it('那头备不出底包就不传，也清暂存', async () => {
  const { deps, replies, calls } = fixture()
  replies['cp -Rc'] = bad
  expect((await runShipTo(deps, opts)).ok).toBe(false)
  expect(calls).not.toContain('传')
  expect(calls.slice(-2)).toEqual(['cp -Rc','rm -rf'])
})
// 2026-12-15:底包换成公证过的发行版以后,包里钉着的票据说的是改动前的代码。
it.each([true,false])('重封之前摘掉钉在底包上的公证票据(底包有票据=%s)', async stapled => {
  const { deps, calls } = fixture()
  const ticket = '/临时/Tendhearth CC.app/Contents/CodeResources'
  deps.fs.exists = p => p !== ticket || stapled
  deps.fs.unlink = p => { if (p === ticket) calls.push('摘票据') }
  expect((await runShipTo(deps, { ...opts, dryRun: true, skipBuild: true })).ok).toBe(true)
  const seal = calls.indexOf('封包')
  expect(seal).toBeGreaterThan(-1)
  if (stapled) expect(calls.slice(seal - 1, seal + 1)).toEqual(['摘票据','封包'])
  else expect(calls).not.toContain('摘票据')
})
it('顺序、严格 SSH、引用路径、脱离会话、断线重读', async () => {
  const { deps, calls, commands, replies } = fixture()
  replies['cat '] = bad
  deps.sleep = async ms => {
    expect(ms).toBe(2000)
    if (calls.filter(c => c === 'cat ').length === 2) replies['cat '] = ok(JSON.stringify(result))
  }
  const r = await runShipTo(deps,opts)
  expect(r).toMatchObject({ ok: true, oldVersion: '1', newVersion: version })
  expect(calls.slice(9)).toEqual(['构建','复制','库','库','签名','探测','封包','验签','清单','cp -Rc','传','--verify-only','nohup','cat ','cat ','cat ','rm -rf'])
  for (const command of commands) expect(command).toEqual(expect.arrayContaining(['BatchMode=yes','StrictHostKeyChecking=yes','ConnectTimeout=10','ServerAliveInterval=15','ServerAliveCountMax=3']))
  const scripts = commands.flat().join(' ')
  expect(scripts).toContain(String.raw`'/远 端/CC'\''s.app'`)
  expect(scripts).toContain('--checksum --delete')
  expect(scripts).toContain('2.0 (abcdef123)-aaaaaaaaaaaa/Tendhearth CC.app')
  expect(scripts).toContain('</dev/null')
  expect(deps.remove).toHaveBeenCalledWith('/临时')
})
it('五分钟无结果只报未知，也不清暂存（换包可能还在进行）', async () => {
  const { deps, replies, calls } = fixture()
  replies['cat '] = bad
  const r = await runShipTo(deps,opts)
  expect(r.exitCode).toBe(8)
  expect(calls).not.toContain('rm -rf')
  expect(JSON.stringify(r)).toContain('--status')
  expect(deps.now()).toBe(300000)
})
it.each([true,false])('状态为 %s，查询和回滚跳过构建与传输', async status => {
  const { deps, calls, commands } = fixture()
  expect((await runShipTo(deps,{ ...opts, status, rollback: !status })).ok).toBe(true)
  expect(calls).toEqual(status ? ['cat '] : ['nohup','cat '])
  if (!status) expect(commands[0]!.at(-1)).toContain('--rollback')
})

it('fetch 失败不能拿缓存的 dev 冒充新结果', async () => {
  const { readShipTree } = await import('./self-ship-runtime')
  const git = { run: (args: string[]) => ({ code: args[0] === 'fetch' ? 1 : 0, stdout: args[0] === 'status' ? '' : head, stderr: '' }) }
  expect(readShipTree(git, undefined, true).devHead).toBeNull()
  // `self ship` 原来就不看 fetch 的结果,这次不改它。
  expect(readShipTree(git).devHead).toBe(head)
})
it('离开 dev 明确放行，负载上限取远端，沿用 plist 里的本机包', async () => {
  const { deps, replies } = fixture()
  deps.input.plistXml = '<plist><dict><key>ProgramArguments</key><array><string>/自选/CC.app/Contents/MacOS/CC</string></array></dict></plist>'
  deps.tree = () => ({ dirty: '', head, devHead: '其他', short: 'abcdef123' })
  deps.copy = vi.fn()
  replies.sysctl = ok('{ 3 1 0 }\n2')
  expect((await runShipTo(deps,{ ...opts, allowOffDev: true, maxLoad: 1.5 })).ok).toBe(true)
  expect(deps.copy).toHaveBeenCalledWith('/自选/CC.app', '/临时/Tendhearth CC.app')
})

it('拒绝本机底包里的目录链接把写入引到临时目录外', async () => {
  const { checkBundleCopy } = await import('./ship-to-runtime')
  expect(() => checkBundleCopy('/临时/CC.app', p => !p.endsWith('Contents'))).toThrow('目录')
})
it('丢失随包原生库也不能把底包旧库当成本次构建结果', async () => {
  const { deps, calls } = fixture()
  deps.fs.exists = p => !p.includes('/frameworks/')
  expect((await runShipTo(deps,opts)).ok).toBe(false)
  expect(calls).not.toContain('传')
})
it.each([true,false])('那头拒绝换包时清掉留在暂存目录的整包；清得掉为 %s，结论都不变', async cleanable => {
  const { deps, replies, calls, commands } = fixture()
  const refused = { ok: false, exitCode: 3, rolledBack: false, steps: [{ name: '交办', ok: false, detail: '有 1 件在跑' }] }
  replies['cat '] = ok(JSON.stringify(refused))
  if (!cleanable) replies['rm -rf'] = bad
  const r = await runShipTo(deps, opts)
  expect(r).toMatchObject({ ok: false, exitCode: 3, rolledBack: false })
  expect(calls.slice(-2)).toEqual(['cat ','rm -rf'])
  expect(commands.at(-1)!.at(-1)).toContain(String.raw`rm -rf '/远 端/.tendhearth-cc-ship/2.0 (abcdef123)-aaaaaaaaaaaa'`)
  expect(r.steps.some(s => s.name === '清暂存')).toBe(!cleanable)
  expect(r.steps.at(-1)).toMatchObject({ name: '交办', ok: false })
})
it('远端返回自动回滚时保留结论、退出码和日志', async () => {
  const { deps, replies } = fixture()
  const rolled = { ...result, ok: false, rolledBack: true, exitCode: 1, diagnostics: '日志' }
  replies['cat '] = ok(JSON.stringify(rolled))
  expect(await runShipTo(deps, opts)).toMatchObject({ ...rolled, steps: expect.any(Array) })
})
it('脱离会话以后清理本机临时目录失败仍轮询', async () => {
  const { deps, calls } = fixture()
  deps.remove = () => { throw Error('删除失败') }
  const r = await runShipTo(deps,opts)
  expect(calls.slice(-2)).toEqual(['cat ','rm -rf'])
  expect(r.ok).toBe(true)
  expect(JSON.stringify(r)).toContain('删除失败')
})

it('plist 的 MacOS 目录不在应用包下就用默认底包', async () => {
  const { deps } = fixture()
  deps.input.plistXml = '<key>ProgramArguments</key><array><string>/源码/Contents/MacOS/CC</string></array>'
  deps.copy = vi.fn()
  await runShipTo(deps, opts)
  expect(deps.copy).toHaveBeenCalledWith('/Applications/Tendhearth CC.app', '/临时/Tendhearth CC.app')
})
it('底包参数不能把普通目录整棵拷走', async () => {
  const { deps, calls } = fixture()
  const r = await runShipTo(deps, { ...opts, baseApp: '/' })
  expect(r.ok).toBe(false)
  expect(calls).not.toContain('复制')
})
it('验包进程退出零但确认了另一个版本也不能换包', async () => {
  const { deps, replies, calls } = fixture()
  replies['--verify-only'] = ok(JSON.stringify({ ...result, newVersion: '旧版' }))
  expect((await runShipTo(deps,opts)).ok).toBe(false)
  expect(calls.at(-1)).toBe('rm -rf')
  expect(calls).not.toContain('nohup')
})

it('主脑出口 CI 门:后台 CI 未绿拒装,--skip-ci / --dry-run 放行', async () => {
  expect(checkCommitCiRuns([]).ok).toBe(false)
  expect(checkCommitCiRuns([{ status: 'completed', conclusion: 'success', displayTitle: '[desktop] dev' }]).ok).toBe(false)
  expect(checkCommitCiRuns([{ status: 'in_progress', conclusion: null, displayTitle: 'dev' }]).ok).toBe(false)
  expect(checkCommitCiRuns([{ status: 'completed', conclusion: 'failure', displayTitle: 'dev' }]).ok).toBe(false)
  expect(checkCommitCiRuns([{ status: 'completed', conclusion: 'success', displayTitle: 'dev' }])).toEqual({ ok: true, detail: 'green' })

  const f1 = fixture()
  f1.deps.ciGreen = () => ({ ok: false, detail: '后台 CI 还在跑(in_progress)' })
  const blocked = await runShipTo(f1.deps, opts)
  expect(blocked.ok).toBe(false)
  expect(blocked.exitCode).toBe(6)
  expect(f1.calls).toEqual([])

  const f2 = fixture()
  f2.deps.ciGreen = () => ({ ok: false, detail: '红了' })
  expect((await runShipTo(f2.deps, { ...opts, skipCi: true })).ok).toBe(true)

  const f3 = fixture()
  f3.deps.ciGreen = () => ({ ok: true, detail: 'green' })
  expect((await runShipTo(f3.deps, opts)).ok).toBe(true)
})
