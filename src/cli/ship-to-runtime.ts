import { randomUUID } from 'node:crypto'
import { lstatSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { writeJsonAtomic } from '../lib/json-file'
import type { AdoptDeps, BundleDeps } from './adopt-staged'
import { acquireDeploymentLockAt, deploymentLockPath, deploymentTransactions } from './deployment-transaction'
import { defaultSelfDeployDeps } from './self-deploy'
import { makeGit, nodeGitSpawnSync } from './self-change/git'
import { buildShipSidecar, readShipTree } from './self-ship-runtime'
import { checkCommitCiRuns, type CiRunRow, type ShipToDeps } from './self-ship-to'
import { readManifest } from './ship-manifest'

function bundleDeps(stateDir: string, repoRoot: string): BundleDeps {
  const homeDir = homedir()
  return {
    ...defaultSelfDeployDeps({ nonInteractive: true }),
    input: {
      stateDir, repoRoot, homeDir, uid: process.getuid?.() ?? 501, platform: process.platform, arch: process.arch,
      get plistXml() {
        try { return readFileSync(join(homeDir, 'Library/LaunchAgents/com.wechat-cc.daemon.plist'), 'utf8') }
        catch { return null }
      },
    },
    manifest: readManifest,
    remove: path => rmSync(path, { recursive: true, force: true }),
  }
}

export function adoptDeps(stateDir: string): AdoptDeps {
  const deps = bundleDeps(stateDir, '')
  return {
    ...deps, lock: acquireDeploymentLockAt, taskGate: deps.taskGate!,
    journal: deploymentTransactions(deploymentLockPath(deps.input.homeDir), stateDir),
    writeAtomic: (path, value) => writeJsonAtomic(path, value, { mode: 0o600 }),
  }
}

// 底包可以含链接，但写入路径的父目录必须在副本内，不能经链接写回已装包。
export function checkBundleCopy(app: string, directory: (path: string) => boolean) {
  for (const path of [app, join(app, 'Contents'), join(app, 'Contents/MacOS')]) {
    if (!directory(path)) throw Error('底包目录异常：' + path)
  }
}

export function shipToDeps(stateDir: string, repoRoot: string): ShipToDeps {
  const deps = bundleDeps(stateDir, repoRoot)
  const git = makeGit(nodeGitSpawnSync, repoRoot)
  return {
    ...deps, id: randomUUID,
    fs: {
      ...deps.fs,
      copyFile(from, to) {
        // 副本可能带着上次未清的 .new，不能沿符号链接覆盖外面的文件。
        rmSync(to, { force: true })
        deps.fs.copyFile(from, to)
      },
    },
    tree() {
      const tree = readShipTree(git, undefined, true)
      // 与 build-sidecar 取同一个 Git 缩写长度，不能假定永远是八位。
      const short = git.run(['rev-parse', '--short', tree.head])
      return { ...tree, short: short.code === 0 ? short.stdout.trim() : '' }
    },
    build: () => buildShipSidecar(repoRoot),
    ciGreen(sha: string) {
      const r = deps.spawnSync('gh', ['run', 'list', '--workflow', 'ci.yml', '--commit', sha, '--limit', '10', '--json', 'status,conclusion,displayTitle'], { timeoutMs: 20_000 })
      if (r.status !== 0) return { ok: false, detail: r.stderr.trim() || 'gh 查询失败' }
      try {
        const rows = JSON.parse(r.stdout || '[]') as CiRunRow[]
        return checkCommitCiRuns(Array.isArray(rows) ? rows : [])
      } catch {
        return { ok: false, detail: 'gh 返回的不是有效 JSON' }
      }
    },
    temporary: () => mkdtempSync(join(tmpdir(), 'cc-ship-')),
    copy(source, destination) {
      const r = deps.spawnSync('/bin/cp', ['-RpP', resolve(source), destination], { timeoutMs: 120_000 })
      if (r.status !== 0) throw Error('复制整包失败：' + r.stderr)
      checkBundleCopy(destination, path => lstatSync(path).isDirectory())
    },
  }
}
