import { readFileSync, watch } from 'node:fs'
import { join } from 'node:path'
import { cpus, loadavg } from 'node:os'
import { ownerChatIdOf } from '../../daemon/owner-chat'
import type { Foundation } from '../../daemon/foundation'
import type { WiredDeps } from '../../daemon/wiring'
import type { WorkbenchService } from '../workbench'
import { askRef, turnRef } from '../../domain/speech/event-ref'
import type { Bootstrap } from '../../daemon/bootstrap'
import { makeWorkbenchStore } from '../../adapters/store/workbench/store'
import { repoRootOrFail } from '../../adapters/git/worktree-workspaces'
import { PRESENT_IDLE_S } from '../../lib/owner-presence'
import { machineIdleSeconds } from '../../lib/machine-idle'
import { STANDING_GOALS_CONFIG, goalCheckBun, goalClaudeModel, goalExecutorEnabled, standingGoalsEnabled } from './config'
import { WECHAT_PORTS as W, type WechatSend } from '../../ports/wechat'
import { standingGoalsFeature } from './index'
import type { GuardRuntime } from '../../daemon/guard/runtime'
import { parseRulesFile, RULES_FILE } from '../../adapters/permission-rules/rules-file'
import { makeDriver } from './driver'
import { GoalError } from './store'
import { makeClaudeGoalTransport } from './claude'
import { directoryFdSupported } from '../../lib/runtime/directory-fd'
import { readGoalClaudeKey } from './credentials'

export function standingGoalsModule(f: Foundation, pairedDevice: NonNullable<import('./service').GoalServiceOptions['pairedDevice']>) {
  return standingGoalsFeature({
    needs: ['internal-api', 'bootstrap', 'network-gate', 'workbench', W.send],
    lazy: ['wired'],
    intervalMs: f.standingGoalsIntervalMs,
    watchConfig(changed) {
      // Watch the directory so an atomic config replacement is observed as well.
      const watcher = watch(f.stateDir, {persistent:false}, (event, name) => {
        if (event === 'rename' || name === null || name === STANDING_GOALS_CONFIG) changed()
      })
      watcher.on('error', () => watcher.close())
      return () => watcher.close()
    },
    reply(ctx) {
      const wechat = ctx.get<WechatSend>(W.send)
      return (id, text) => wechat.sendMessage(id, text)
    },
    options(ctx) {
      const boot = ctx.get<Bootstrap>('bootstrap')
      const workbench = makeWorkbenchStore(f.db)
      const projects = () => {
        const current = f.projects.list().find(p => p.current)?.path
        return workbench.projects().map(p => ({...p, current: p.path === current}))
      }
      const guard = ctx.get<GuardRuntime>('network-gate')
      const wired = ctx.late<WiredDeps>('wired')
      const service = ctx.get<WorkbenchService>('workbench')
      const enabled = () => standingGoalsEnabled(f.stateDir)
      return {
        executorReady: () => !!f.standingGoalTransport?.admit(),
        pairedDevice,
        now: f.standingGoalsNow,
        db: f.db, matters: f.matters, owner: () => ownerChatIdOf(f.stateDir), projects,
        resolveProject(id) {
          const project = projects().find(p => p.id === id)
          try { if (project && repoRootOrFail(project.path)) return project.path } catch { /* invalid project */ }
          throw new GoalError('invalid_goal')
        },
        enabled,
        notify(goal, round) {
          const speech = wired()?.speech
          if (!speech || ownerChatIdOf(f.stateDir) !== goal.owner) return
          const ref = goal.state === 'decision' ? askRef(goal.matter_id,round.request_id) : turnRef(goal.matter_id,round.sequence)
          const kind = goal.state === 'decision' ? 'permission_ask' : 'matter_report'
          const reason = goal.reason ?? ''
          const line = goal.state === 'decision' && !reason.startsWith('等你定') ? `等你定。${reason}` : reason
          // Settlement is durable before this attempt. An ambiguous send is never retried here.
          void speech.say({kind,chatId:goal.owner,ref},async turn => {
            if (ownerChatIdOf(f.stateDir) === goal.owner) await turn.sendText(goal.owner,`目标 ${goal.id} · ${line}`)
          }).catch(() => {})
        },
        checkReady: goal => !!goalCheckBun(f.stateDir) && goalExecutorEnabled(f.stateDir, goal.executor === 'codex' ? 'codex' : f.standingGoalTransport?.provider ?? 'claude'),
        async idle(manual) {
          const seconds = manual ? PRESENT_IDLE_S : await (f.machineIdle ? f.machineIdle() : machineIdleSeconds())
          const { load, cores } = f.standingGoalsSampleLoad?.() ?? { load: loadavg()[0], cores: cpus().length }
          return seconds !== null && seconds >= PRESENT_IDLE_S && load !== undefined && Number.isFinite(load)
            && cores > 0 && process.platform !== 'win32' && load < cores * 1.5
            && !boot.sessionManager.anyInFlight() && !boot.busyLabels().length
        },
        driver(goal, store) {
          const model = goalClaudeModel(f.stateDir)
          const apiKey = model && directoryFdSupported && readGoalClaudeKey(f.stateDir)
          const transport = f.standingGoalTransport ?? (model && apiKey ? makeClaudeGoalTransport({
            model,apiKey,admitted:()=>goalClaudeModel(f.stateDir) === model,
            check:async target=>guard.cachedSafe()
              && guard.gate.classify(target).host === 'api.anthropic.com',
          }) : undefined)
          if (!transport || !goalExecutorEnabled(f.stateDir,transport.provider) || !transport.admit()
            || (goal.executor && goal.executor !== transport.provider)) return undefined
          return makeDriver({
            stateDir:f.stateDir, store, transport, checkBun:()=>goalCheckBun(f.stateDir), now:f.standingGoalsNow ?? Date.now,
            allowed(g) {
              return goalExecutorEnabled(f.stateDir,transport.provider) && ownerChatIdOf(f.stateDir) === g.owner
                && guard.cachedSafe() && !service.providerQuota()[transport.provider]
                && projects().some(p => p.id === g.project_id && p.path === g.project_path)
            },
            rules() {
              try {
                const rules = parseRulesFile(readFileSync(join(f.stateDir,RULES_FILE),'utf8'))
                return rules.errors.length ? null : rules.file
              } catch { return null }
            },
          })
        },
      }
    },
  })
}
