import { posix } from 'node:path'
import { APP_BUNDLE_NAME, SIDECAR_NAMES } from '../lib/app-identity'
import type { SelfDeployDeps } from './self-deploy'
import type { BundleResult } from './adopt-staged'

const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'"
const sshOptions = ['BatchMode=yes', 'StrictHostKeyChecking=yes', 'ConnectTimeout=10',
  // 慢网里心跳排在数据后面，放宽到两分钟才算断
  'ServerAliveInterval=15', 'ServerAliveCountMax=8'].flatMap(value => ['-o', value])

/** 慢网上新建连接常常要试几次（2027-01-02 实测一半会失败）。 */
const TRIES = 4

// 老包仍可能沿用旧文件名，选择顺序与 planSelfDeploy 一致。
function selectCli(app: string) {
  const paths = SIDECAR_NAMES.map(name => quote(posix.join(app, 'Contents/MacOS', name)))
  return `for cli in ${paths.join(' ')}; do if [ -x "$cli" ]; then break; fi; done`
}

export function shipTransport(spawn: SelfDeployDeps['spawnSync'], host: string, app: string) {
  if (!/^[A-Za-z0-9._-]+$/.test(host) || host.startsWith('-')) throw Error('SSH 主机名不合法')
  if (!app.startsWith('/') || !app.endsWith('.app') || /[\r\n\0]/.test(app) || posix.normalize(app) !== app) throw Error('请指定 .app 的绝对路径')
  const parent = posix.dirname(app)
  const root = posix.join(parent, '.tendhearth-cc-ship')
  const latest = posix.join(root, 'latest.json')
  const args = [...sshOptions, '--', host]
  const ssh = (script: string, timeoutMs = 120_000) => spawn('ssh', [...args, script], { timeoutMs })
  /** 255 = 连接没建起来或中途断了。只给重做一遍也一样的命令用；真正动手换包的 start 不走这里。 */
  function again(script: string) {
    let r = ssh(script)
    for (let n = 1; r.status === 255 && n < TRIES; n++) r = ssh(script)
    return r
  }
  function read(script: string) {
    const r = again(script)
    if (r.status !== 0) throw Error(r.stderr || '远端命令失败')
    return r.stdout.trim()
  }
  function result(path = latest, timeoutMs = 15_000): BundleResult | null {
    const r = ssh('cat ' + quote(path), timeoutMs)
    if (r.status !== 0) return null
    const data = JSON.parse(r.stdout)
    if (typeof data?.ok !== 'boolean' || ![0,1,3].includes(data.exitCode) ||
        data.ok !== (data.exitCode === 0) || !Array.isArray(data.steps)) throw Error('结果文件格式错误')
    return data
  }
  function staging(version: string, hash: string) {
    if (!/^[\w.+() -]+$/.test(version) || !/^[0-9a-f]{64}$/.test(hash)) throw Error('版本或清单格式错误')
    const dir = posix.join(root, version + '-' + hash.slice(0,12))
    const staged = posix.join(dir, APP_BUNDLE_NAME)
    const flags = `--staged ${quote(staged)} --expect-version ${quote(version)} --manifest-sha ${quote(hash)}`
    return { dir, staged, flags, version }
  }
  type Stage = ReturnType<typeof staging>
  const common = `self adopt-staged --app ${quote(app)} --json`
  return {
    staging, result,
    arch: () => read('uname -m'),
    exists: () => read(`test -d ${quote(app)} && test ! -L ${quote(app)}`),
    program: () => read('plutil -extract ProgramArguments.0 raw -o - "$HOME/Library/LaunchAgents/com.wechat-cc.daemon.plist"'),
    team: () => read('codesign -dv ' + quote(app) + ' 2>&1').match(/^TeamIdentifier=(.+)$/m)?.[1],
    volumes: () => read(`d=${quote(root)}; test ! -L "$d" || exit 1; if [ ! -d "$d" ]; then d=${quote(parent)}; fi; stat -f %d ${quote(app)} "$d"`).split('\n'),
    free: () => Number(read(`df -kP ${quote(app)} | awk 'NR==2 {print $4}'`)),
    load() {
      const raw = read('sysctl -n vm.loadavg && sysctl -n hw.logicalcpu')
      const match = /^\{\s*([\d.]+)\s+[^}]+\}\s+(\d+)$/.exec(raw)
      if (!match || !Number(match[2]) || !Number.isFinite(Number(match[1]))) throw Error('读不到远端负载')
      return { load1: Number(match[1]), cpus: Number(match[2]) }
    },
    version: () => read(selectCli(app) + '; "$cli" --version'),
    send(local: string, stage: Stage) {
      const dir = quote(stage.dir)
      const staged = quote(stage.staged)
      // 先把那台装着的包克隆成底子，再只补不一样的：整包 240 MB，两版之间通常只差十来 MB。
      // 2026-12-29 回家的线只有约 60 KB/s，整包传十分钟传不完，更新就断在这一步。
      // 装着的要是个链接，克隆出来的也是链接，--delete 会顺着它改到正在用的那包：拒绝。
      // 旧包的扩展属性（隔离标记之类）和只读目录不能带进新包：清掉、放开，权限由 rsync -p 按新包写回。
      const base = again(`set -e; test ! -L ${quote(app)}; umask 077; mkdir -p ${quote(root)}; rm -rf ${dir}; mkdir ${dir}; cp -Rc ${quote(app)} ${staged} 2>/dev/null || { rm -rf ${staged}; cp -R ${quote(app)} ${staged}; }; chmod -R u+w ${staged}; xattr -crs ${staged}`)
      if (base.status !== 0) throw Error('备底包失败：' + base.stderr)
      // --checksum：不凭时间和大小猜一样不一样；--delete：旧包多出来的文件不能留下。传完照旧由远端逐个文件对清单。
      // 2027-01-02 只有约 40 KB/s，停顿一分钟就被判超时、整趟作废：放宽到五分钟；断了接着传，传完的文件不重来。
      const push = () => spawn('/usr/bin/rsync', ['-rlptz', '--checksum', '--delete', '--timeout=300', '--rsync-path=/usr/bin/rsync',
        '-e', ['ssh', ...sshOptions].join(' '), posix.join(local, APP_BUNDLE_NAME) + '/', `${host}:${quote(stage.staged + '/')}`], { timeoutMs: 1_800_000 })
      let r = push()
      for (let n = 1; r.status !== 0 && n < TRIES; n++) r = push()
      if (r.status !== 0) throw Error('传包失败：' + r.stderr)
    },
    clean: (stage: Stage) => read('rm -rf ' + quote(stage.dir)),
    verify(stage: Stage) {
      const r = ssh(`${selectCli(stage.staged)}; "$cli" ${common} ${stage.flags} --verify-only`)
      if (r.status !== 0) throw Error(r.stdout || r.stderr || '远端验包失败')
      const verified: BundleResult = JSON.parse(r.stdout)
      if (!verified.ok || verified.exitCode !== 0 || verified.newVersion !== stage.version) throw Error(r.stdout)
      return verified.steps
    },
    start(id: string, stage?: Stage) {
      // 最近一次指针可供人查询；轮询只认本次唯一文件，不能误读并发部署的成功。
      const path = posix.join(root, id + '.json')
      const cmd = `nohup "$cli" ${common} ${stage?.flags ?? '--rollback'} --result ${quote(path)} </dev/null >${quote(path + '.log')} 2>&1 &`
      const script = `set -e; umask 077; mkdir -p ${quote(root)}; ${selectCli(stage?.staged ?? app)}; ln -sfn ${quote(path)} ${quote(latest)}; ${cmd}`
      const r = ssh(script)
      // 会话中断可能发生在 nohup 之后，仍要按本次路径轮询。
      if (r.status !== 0 && r.status !== 255 && r.status !== null) throw Error(r.stderr || '远端未能启动换包')
      return path
    },
  }
}
