import { defineCommand } from 'citty'
import { STATE_DIR } from '../../lib/config'
import { adoptStaged, type BundleResult } from '../adopt-staged'
import { SOURCE_REPO_ROOT } from '../repo-root'
import { runShipTo } from '../self-ship-to'
import { adoptDeps, shipToDeps } from '../ship-to-runtime'

const common = {
  rollback: { type: 'boolean', description: '换回已装包旁边的 .prev' },
  json: { type: 'boolean', description: '输出 JSON 结果' },
} as const

function print(result: BundleResult, json: boolean) {
  const steps = result.steps.map(s => ({ detail: '', ...s }))
  if (json) console.log(JSON.stringify({ ...result, steps }))
  else {
    for (const s of steps) console.log(`${s.ok ? '✓' : '✗'} ${s.name} ${s.detail}`)
    if (result.diagnostics) console.error(result.diagnostics)
    if (result.rolledBack) console.log('已换回备份包，请核对回滚健康检查。')
  }
  process.exitCode = result.exitCode
}

export const shipToCmd = defineCommand({
  meta: { name: 'ship-to', description: '在本机签好整包，经 SSH 更新远端主脑（macOS）' },
  args: {
    'ssh-host': { type: 'positional', required: true, description: 'SSH 主机名' },
    'dry-run': { type: 'boolean', description: '传包并验证后清理，不换包' },
    status: { type: 'boolean', description: '读取远端最近一次换包结果' },
    'remote-app': { type: 'string', description: '远端已装 .app 的绝对路径' },
    'base-app': { type: 'string', description: '本机底包路径，默认从 LaunchAgent 推导' },
    'skip-build': { type: 'boolean', description: '用已构建的 sidecar' },
    'skip-ci': { type: 'boolean', description: '跳过后台 CI 绿灯核对（仅紧急抢修）' },
    'allow-off-dev': { type: 'boolean', description: '允许 HEAD 偏离 origin/dev，仍拒绝脏树' },
    'max-load': { type: 'string', description: '远端一分钟负载除以核数的上限（默认 1.0）' },
    ...common,
  },
  async run({ args }) {
    print(await runShipTo(shipToDeps(STATE_DIR, SOURCE_REPO_ROOT), {
      host: args['ssh-host'], remoteApp: args['remote-app'], baseApp: args['base-app'],
      dryRun: args['dry-run'], status: args.status, rollback: args.rollback,
      skipBuild: args['skip-build'], skipCi: args['skip-ci'], allowOffDev: args['allow-off-dev'],
      maxLoad: args['max-load'] === undefined ? undefined : Number(args['max-load']),
    }), !!args.json)
  },
})

export const adoptStagedCmd = defineCommand({
  meta: { name: 'adopt-staged', hidden: true, description: '仅供 self ship-to 在远端调用，请勿手动执行' },
  args: {
    app: { type: 'string', required: true, description: '已装包路径' },
    staged: { type: 'string', description: '暂存包路径' },
    'expect-version': { type: 'string', description: '期望版本' },
    'manifest-sha': { type: 'string', description: '整包清单哈希' },
    result: { type: 'string', description: '结果文件' },
    'verify-only': { type: 'boolean', description: '只验暂存包' },
    ...common,
  },
  async run({ args }) {
    print(await adoptStaged(adoptDeps(STATE_DIR), {
      app: args.app, staged: args.staged, expectVersion: args['expect-version'], manifestSha: args['manifest-sha'],
      result: args.result, verifyOnly: args['verify-only'], rollback: args.rollback,
    }), !!args.json)
  },
})
