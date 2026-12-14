import { expect, it, vi } from 'vitest'
import { adoptStaged, type AdoptDeps } from './adopt-staged'

const app = '/装/CC.app', prev = app + '.prev', staged = '/暂存/CC.app'
const opts = { app, staged, expectVersion: '2 (abcdef12)', manifestSha: 'a'.repeat(64), result: '/结果' }
function fixture() {
  const files = new Map([[app, '1'], [prev, '0'], [staged, opts.expectVersion]])
  const events: string[] = []
  const begin = vi.fn(() => { events.push('事务') }), finish = vi.fn(), release = vi.fn(), writeAtomic = vi.fn()
  const health = ['2', '1']
  const deps: AdoptDeps = {
    input: { homeDir: '/家', uid: 501, platform: 'darwin', arch: 'arm64', repoRoot: '/', stateDir: '/状态', plistXml: null },
    manifest: () => opts.manifestSha, writeAtomic, remove: p => { files.delete(p) },
    journal: { pending: () => null, begin, finish },
    lock: () => { events.push('锁'); return { holds: () => true, release } },
    taskGate: async () => { events.push('交办'); return null },
    now: () => 1000, sleep: async () => { throw Error('不该等待') }, log: vi.fn(),
    fs: {
      exists: p => files.has(p), copyFile: vi.fn(), chmod: vi.fn(), unlink: vi.fn(),
      mtimeMs: () => 2000, readTail: () => '日志尾巴',
      rename(a,b) {
        events.push(a)
        if (!files.has(a) || files.has(b)) throw Error(a)
        files.set(b, files.get(a)!)
        files.delete(a)
      },
    },
    spawnSync(cmd, args) {
      events.push(args[0]!)
      return { status: 0, stdout: files.get(cmd.split('/Contents/')[0]!) ?? '', stderr: '' }
    },
    markPlannedRestart: () => { events.push('纸条') },
    readFileToken: () => ({ baseUrl: '假', token: '假' }),
    fetch: vi.fn(async () => {
      const cli = health.shift()
      return Response.json({ version: { cli, head: cli === '2' ? 'abcdef12' : null },
        plugins: { expected_missing: [] }, polling: { eligible: 1, started: 1 } })
    }) as unknown as typeof fetch,
  }
  return { files, deps, events, begin, finish, release, writeAtomic, health }
}
it.each(['清单','版本','签名'])('%s 不符在锁前就停', async bad => {
  const { deps, events } = fixture()
  if (bad === '清单') deps.manifest = () => '错'
  if (bad === '签名') deps.spawnSync = () => ({ status: 1, stdout: '', stderr: '错' })
  expect((await adoptStaged(deps, { ...opts, expectVersion: bad === '版本' ? '错' : opts.expectVersion })).ok).toBe(false)
  expect(events).not.toContain('锁')
})
it('只验不换', async () => {
  const { deps, events } = fixture()
  expect((await adoptStaged(deps, { ...opts, verifyOnly: true })).ok).toBe(true)
  expect(events).toEqual(['--verify','--version'])
})
it.each(['锁','事务','交办'])('%s 拦住时不改名', async gate => {
  const { deps, begin } = fixture()
  if (gate === '锁') deps.lock = () => ({ busy: true })
  if (gate === '事务') deps.journal.pending = () => ({ message: '遗留' })
  if (gate === '交办') deps.taskGate = async () => '忙'
  expect((await adoptStaged(deps, opts)).exitCode).toBe(gate === '事务' ? 1 : 3)
  expect(begin).not.toHaveBeenCalled()
})
it('事务先于改名，健康后只留上一包，结果走原子写', async () => {
  const { deps, files, events, begin, finish, release, writeAtomic } = fixture()
  const result = await adoptStaged(deps, opts)
  expect(result.ok).toBe(true)
  expect(events).toEqual(['--verify','--version','锁','交办','--version','事务',prev,app,staged,'纸条','kickstart'])
  expect(begin).toHaveBeenCalledWith(expect.objectContaining({ previousVersion: '1', targetVersion: opts.expectVersion, backupPath: prev }))
  expect(files).toEqual(new Map([[app, opts.expectVersion], [prev, '1']]))
  expect(finish).toHaveBeenCalledOnce()
  expect(release).toHaveBeenCalledOnce()
  expect(writeAtomic).toHaveBeenCalledWith(opts.result, result)
})
it('新包健康后删不掉更早的备份,仍算换包成功并记一笔', async () => {
  const { deps, files, finish } = fixture()
  deps.remove = () => { throw Error('删不掉') }
  const result = await adoptStaged(deps, opts)
  expect(result).toMatchObject({ ok: true, exitCode: 0, rolledBack: false })
  expect(result.steps.at(-1)).toMatchObject({ name: '清更早的备份', ok: true })
  expect(result.steps.at(-1)?.detail).toContain('删不掉')
  expect(files.get(app)).toBe(opts.expectVersion)
  expect(finish).toHaveBeenCalledOnce()
})
it('暂存包改名失败恢复两份原包', async () => {
  const { deps, files, events } = fixture()
  files.delete(staged)
  deps.spawnSync = cmd => ({ status: 0, stdout: cmd.startsWith(staged) ? opts.expectVersion : '1', stderr: '' })
  expect((await adoptStaged(deps, opts)).ok).toBe(false)
  expect(events).toContain(staged)
  expect(files).toEqual(new Map([[app,'1'],[prev,'0']]))
})
it.each([true,false])('版本不符自动换回，旧包健康为 %s', async healthy => {
  const { deps, files, health, finish } = fixture()
  health.splice(0,2,'错', healthy ? '1' : '错')
  const result = await adoptStaged(deps, opts)
  expect(result).toMatchObject({ ok: false, rolledBack: true, exitCode: 1 })
  expect(result.steps.filter(s => s.name.endsWith('health')).map(s => s.ok)).toEqual([false,healthy])
  expect(result.diagnostics).toContain('日志尾巴')
  expect(files).toEqual(new Map([[app,'1'],[prev,'0'],[app+'.failed-1000',opts.expectVersion]]))
  expect(finish).toHaveBeenCalledTimes(healthy ? 1 : 0)
})
it.each(['plugins','polling'])('%s 红也换回', async gate => {
  const { deps } = fixture()
  deps.fetch = vi.fn(async () => Response.json({ version: { cli: '2', head: 'abcdef12' },
    plugins: { expected_missing: gate === 'plugins' ? ['x'] : [] }, polling: { started: 0, eligible: 1 } })) as unknown as typeof fetch
  const result = await adoptStaged(deps, opts)
  expect(result.rolledBack).toBe(true)
  expect(result.steps).toContainEqual(expect.objectContaining({ name: gate, ok: false }))
})
it.each([true,false])('手动回滚，备份存在为 %s', async exists => {
  const { deps, files, health } = fixture()
  if (!exists) files.delete(prev)
  health[0] = '0'
  const result = await adoptStaged(deps, { app, rollback: true, result: opts.result })
  expect(result.ok).toBe(exists)
  expect(files.get(app)).toBe(exists ? '0' : '1')
  expect(files.has(prev)).toBe(false)
  expect(files.has(app+'.failed-1000')).toBe(exists)
})

it('正常换包没有旧备份时也会保留当前包', async () => {
  const { deps, files } = fixture()
  files.delete(prev)
  expect((await adoptStaged(deps, opts)).ok).toBe(true)
  expect(files.get(prev)).toBe('1')
})
it('重启命令失败也要换回并再次写纸条', async () => {
  const { deps, files, health, events } = fixture()
  health.shift()
  const spawn = deps.spawnSync
  deps.spawnSync = (cmd,args) => args[0] === 'kickstart' && files.get(app) === opts.expectVersion
    ? { status: 1, stderr: '失败', stdout: '' } : spawn(cmd,args)
  const r = await adoptStaged(deps,opts)
  expect(r.rolledBack).toBe(true)
  expect(events.filter(e => e === '纸条')).toHaveLength(2)
  expect(r.steps).toContainEqual(expect.objectContaining({ name: 'rollback_health', ok: true }))
})
it('原子结果写入失败也要打印明确的失败原因', async () => {
  const { deps } = fixture()
  deps.writeAtomic = () => { throw Error('无法改名') }
  const r = await adoptStaged(deps,opts)
  expect(r.ok).toBe(false)
  expect(r.steps.at(-1)?.detail).toContain('无法改名')
})
