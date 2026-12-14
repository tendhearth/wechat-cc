import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { goalCheckProfile, runGoalCheck } from './check'
import { parseGoalCheck } from './check-command'
import { goalCheckBun } from './config'

it('admits only direct Bun arguments and relative check targets', () => {
  expect(parseGoalCheck('bun test web/')?.paths).toEqual(['web'])
  expect(parseGoalCheck('bun scripts/check.ts')?.paths).toEqual(['scripts/check.ts'])
  for (const command of ['bun test', 'bun test ../web','bun test /etc', 'bun test --preload evil.ts',
    'bun test web; curl localhost', 'bun run test', 'bun test web\n', 'bun -e ok']) {
    expect(parseGoalCheck(command), command).toBeNull()
  }
})

describe.skipIf(process.platform !== 'darwin')('standing check Seatbelt', () => {
  let area: string, root: string, bun: string
  beforeEach(() => {
    area = realpathSync.native(mkdtempSync(join(tmpdir(), 'standing-check-test-')))
    root = join(area, 'input')
    mkdirSync(root)
    // Bun is already the package manager in both test jobs.
    bun = execFileSync('/usr/bin/which', ['bun'], {encoding:'utf8'}).trim()
    writeFileSync(join(area, 'outside.txt'), 'outside-fixture')
    writeFileSync(join(root, 'input.txt'), 'original')
  })
  afterEach(() => rmSync(area, {recursive:true, force:true}))

  function run(approved?: string, budget = 4000, command = 'bun check.js') {
    return runGoalCheck({command, approved, bun, root, binding:'fixture', live:()=>true,
      expires:performance.now()+budget, signal:new AbortController().signal, verifyWorktree:async()=>{}})
  }
  async function check(script: string, budget?: number) {
    writeFileSync(join(root, 'check.js'), script)
    const { proposal } = await run()
    return run(proposal.fingerprint, budget)
  }

  it('runs a real Bun test in the frozen working directory', async () => {
    mkdirSync(join(root,'web'))
    const childTestModule = 'bun:test'
    writeFileSync(join(root,'web','one.test.js'), `import {test,expect} from ${JSON.stringify(childTestModule)}; test('fixture',()=>expect(2).toBe(2));`)
    const command = 'bun test web/'
    const {proposal,result} = await run(undefined, undefined, command)
    expect(result).toBeUndefined()
    expect((await run(proposal.fingerprint, undefined, command)).result).toMatchObject({code:0,summary:expect.stringContaining('1 pass')})
  })

  it('blocks workspace writes, links, outside file reads and host environment', async () => {
    const {result} = await check(`
      import fs from 'node:fs'
      const denied = (name, action) => { try { action(); throw Error('allowed '+name) } catch (e) { if (!['EACCES','EPERM'].includes(e.code)) throw e; console.log(name) } }
      if (fs.readFileSync('input.txt','utf8') !== 'original') process.exit(2)
      fs.writeFileSync(process.env.TMPDIR+'/ok','allowed')
      denied('chmod',()=>fs.chmodSync('input.txt',0o600))
      denied('write',()=>fs.writeFileSync('input.txt','changed'))
      denied('link',()=>fs.linkSync('input.txt',process.env.TMPDIR+'/link'))
      denied('worktree',()=>fs.readFileSync(${JSON.stringify(join(root,'input.txt'))}))
      denied('read',()=>fs.readFileSync(${JSON.stringify(join(area,'outside.txt'))}))
      if (process.env.PATH !== '' || process.env.HOME !== process.env.TMPDIR) process.exit(3)
    `)
    expect(result).toMatchObject({code:0,summary:expect.stringMatching(/write[\s\S]*link[\s\S]*read/)})
    expect(readFileSync(join(root,'input.txt'),'utf8')).toBe('original')
  })

  it('blocks curl and TCP to a live loopback listener, including attempted subprocesses', async () => {
    let hits = 0
    const server = createServer((_req, res) => { hits++; res.end('ok') })
    await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve))
    try {
      const address = server.address()
      if (!address || typeof address === 'string') throw Error('fixture address')
      const url = 'http://127.0.0.1:' + address.port
      expect(await (await fetch(url)).text()).toBe('ok')
      const curl = '/usr/bin/curl'
      const args = ['--disable','--noproxy','*','--max-time','1',url]
      // Apple's curl requires its system TLS config even for HTTP. Only this probe gets that file.
      const profile = goalCheckProfile(curl, root, root) + '\n(allow file-read* (literal "/private/etc/ssl/openssl.cnf"))'
      const curlProbe = spawnSync('/usr/bin/sandbox-exec', ['-p',profile,curl,...args],
        {cwd:root, env:{HOME:root}, encoding:'utf8', timeout:2000})
      expect(curlProbe.status, curlProbe.stderr).toBe(7)
      const {result} = await check(`
        try { await fetch(${JSON.stringify(url)}); process.exit(1) } catch { console.log('TCP blocked') }
        try { const child=Bun.spawn(['/usr/bin/curl', ...${JSON.stringify(args)}]); await child.exited; process.exit(2) }
        catch (e) { if (e.code !== 'EPERM' && e.code !== 'EACCES') throw e; console.log('curl blocked') }
      `)
      expect(result).toMatchObject({code:0,summary:expect.stringContaining('curl blocked')})
      expect(hits).toBe(1)
    } finally {
      server.closeAllConnections()
      await new Promise<void>(resolve=>server.close(()=>resolve()))
    }
  })

  it('denies a detached background child, including the approved executable', async () => {
    const {result} = await check(`
      import {spawn} from 'node:child_process'
      const denied = e=>{ if (e.code === 'EPERM' || e.code === 'EACCES') console.log('fork denied'); else throw e }
      try {
        const child=spawn(process.execPath, ['-e','setInterval(()=>{},100)'], {detached:true,stdio:'ignore'})
        child.once('error', denied)
        child.once('spawn', ()=>{ child.kill('SIGKILL'); process.exit(2) })
      } catch (e) { denied(e) }
    `)
    expect(result).toMatchObject({code:0,summary:expect.stringContaining('fork denied')})
  })

  it('kills a timed-out check and waits for its exit', async () => {
    const { result } = await check("setTimeout(()=>process.exit(9),2500)", 1200)
    expect(result).toMatchObject({code:null,timedOut:true,summary:'检查超时，进程已退出。'})
  })

  it('invalidates approval when the named script or any imported file changes', async () => {
    writeFileSync(join(root,'check.js'),"import './dependency.js'; throw Error('should not execute')")
    writeFileSync(join(root,'dependency.js'),'export const value=1')
    const first = (await run()).proposal
    writeFileSync(join(root,'dependency.js'),'export const value=2')
    const next = await run(first.fingerprint)
    expect(next.result).toBeUndefined()
    expect(next.proposal.fingerprint).not.toBe(first.fingerprint)
    writeFileSync(join(root,'check.js'),'throw Error("new script")')
    const changed = await run(next.proposal.fingerprint)
    expect(changed.result).toBeUndefined()
    expect(changed.proposal.files).not.toEqual(next.proposal.files)
  })

  it('rejects snapshots with symlinks pointing outside the scope', async () => {
    writeFileSync(join(root,'check.js'),'process.exit(0)')
    symlinkSync(join(area,'outside.txt'),join(root,'link'))
    await expect(run()).rejects.toMatchObject({outcome:'decision'})
  })

  it('rejects a private scope before freezing any input', async () => {
    writeFileSync(join(root, 'check.js'), 'process.exit(0)')
    mkdirSync(join(root, '.env', 'nested'), { recursive: true })
    writeFileSync(join(root, '.env', 'nested', 'check.js'), 'process.exit(0)')
    await expect(runGoalCheck({command:'bun check.js', bun, root, scope:['.env','nested'], binding:'fixture',
      expires:performance.now()+4000, signal:new AbortController().signal, live:()=>true, verifyWorktree:async()=>{},
    })).rejects.toMatchObject({outcome:'decision'})
  })

  it('stops preparing a check when an input file is denied by the live rules', async () => {
    writeFileSync(join(root, 'check.js'), 'process.exit(0)')
    await expect(runGoalCheck({command:'bun check.js', bun, root, binding:'fixture',
      allowPath: path => path !== join(root, 'input.txt'),
      expires:performance.now()+4000, signal:new AbortController().signal, live:()=>true, verifyWorktree:async()=>{},
    })).rejects.toMatchObject({outcome:'decision'})
  })

  it('honors an exact denial for the explicitly chosen scope directory', async () => {
    const scoped = join(root, 'web')
    mkdirSync(scoped)
    writeFileSync(join(scoped, 'check.js'), 'process.exit(0)')
    await expect(runGoalCheck({command:'bun check.js', bun, root, scope:['web'], binding:'fixture',
      allowPath: path => path !== scoped,
      expires:performance.now()+4000, signal:new AbortController().signal, live:()=>true, verifyWorktree:async()=>{},
    })).rejects.toMatchObject({outcome:'decision'})
  })

  it('removes credential output before keeping a failure summary', async () => {
    const {result} = await check('console.log("fixture API_KEY=" + "syntheticfixturevalue"); process.exit(1)')
    expect(result).toMatchObject({code:1,summary:'检查输出含有口令或访问凭据，已省略。'})
  })

  it('requires the total and platform check gates', () => {
    const config=join(area,'standing-goals.json')
    expect(goalCheckBun(area)).toBeUndefined()
    writeFileSync(config,JSON.stringify({checks:{darwin:{enabled:true,bun}}}))
    expect(goalCheckBun(area)).toBeUndefined()
    writeFileSync(config,JSON.stringify({enabled:true,checks:{darwin:{enabled:true,bun}}}))
    expect(goalCheckBun(area)).toBe(bun)
  })
})
