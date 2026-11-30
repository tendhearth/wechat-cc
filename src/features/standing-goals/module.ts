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
import { STANDING_GOALS_CONFIG, standingGoalsEnabled } from './config'
import { WECHAT_PORTS as W, type WechatSend } from '../../ports/wechat'
import { standingGoalsFeature } from './index'
import type { GuardRuntime } from '../../daemon/guard/runtime'
import { parseRulesFile, RULES_FILE } from '../../adapters/permission-rules/rules-file'
import { makeDriver } from './driver'
import { GoalError } from './store'

export function standingGoalsModule(f: Foundation) {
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
          // Settlement is durable before this attempt. An ambiguous send is never retried here.
          void speech.say({kind,chatId:goal.owner,ref},async turn => {
            if (ownerChatIdOf(f.stateDir) === goal.owner) await turn.sendText(goal.owner,`目标 ${goal.id} · ${goal.reason}`)
          }).catch(() => {})
        },
        async idle() {
          const seconds = await (f.machineIdle ? f.machineIdle() : machineIdleSeconds())
          const load = loadavg()[0], cores = cpus().length
          return seconds !== null && seconds >= PRESENT_IDLE_S && load !== undefined && Number.isFinite(load)
            && cores > 0 && process.platform !== 'win32' && load < cores * 1.5
            && !boot.sessionManager.anyInFlight() && !boot.busyLabels().length
        },
        // The ordinary workbench adapters can execute tools internally. Only a driver
        // whose tool boundary and process exit are verified can opt into this port.
        driver(goal, store) {
          const transport = f.standingGoalTransport
          if (!transport || (goal.executor && goal.executor !== transport.provider)) return undefined
          return makeDriver({
            stateDir:f.stateDir, store, transport, now:f.standingGoalsNow ?? Date.now,
            allowed(g) {
              const signal = guard.health()
              return enabled() && ownerChatIdOf(f.stateDir) === g.owner
                && signal.enabled && signal.safe && signal.checked_at != null && !service.providerQuota()[transport.provider]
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
