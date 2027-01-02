/** PR 接进 daemon 的那一份(模块清单在 index.ts)。只有 daemon-modules.ts import 这个文件。 */
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import type { Foundation } from '../../daemon/foundation'
import type { DaemonModule } from '../../daemon/modules/container'
import type { WiredDeps } from '../../daemon/wiring'
import { redactSecrets } from '../../domain/cli-transcript'
import { writeJsonAtomic } from '../../lib/json-file'
import { log } from '../../lib/log'
import { readJsonFile } from '../../lib/read-json-file'
import type { TerminalFeature } from '../terminal'
import { GhError, makeGithub, makeTrace, PULL_PUSH_PREFIX, pullsFeature } from './index'

export function pullsModule(f: Foundation): DaemonModule<void> {
  return pullsFeature({
    needs: ['terminal', 'wired'],
    // 当手的那台没有自己的手机推送,PR 由家里那台看
    quiet: f.handOnly,
    deps(ctx) {
      const { phoneActions, routes } = ctx.get<TerminalFeature>('terminal'), wired = ctx.get<WiredDeps>('wired')
      const toldPath = join(f.stateDir, 'pulls-told.json')
      return {
        github: makeGithub(f.gh ?? (async () => { throw new GhError('gh_missing') })),
        trace: makeTrace(f.db),
        session(id) {
          const s = routes.phoneSessions?.(id)[0] as { project?: string; source?: string } | undefined
          return s?.project && s.source ? { project: s.project, source: s.source } : null
        },
        say: async (id, text) => phoneActions.say(id, text),
        push: p => { wired.appPush({ kind: 'task_failed', title: p.title, body: p.body, taskId: `${PULL_PUSH_PREFIX}${p.id.split('#')[1]}.${createHash('sha256').update(p.id).digest('hex').slice(0, 8)}` }) },
        told: {
          load() { try { return readJsonFile<Record<string, string>>(toldPath) } catch { return null } },
          save: v => writeJsonAtomic(toldPath, v),
        },
        redact: redactSecrets,
        log: line => log('PULLS', line),
      }
    },
  })
}
