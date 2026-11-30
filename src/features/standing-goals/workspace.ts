import { createHash } from 'node:crypto'
import { constants, closeSync, fstatSync, ftruncateSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { Preparation } from '../../adapters/git/worktree-preparation'
import { repoRootOrFailAsync } from '../../adapters/git/worktree-workspaces'
import { matchRule } from '../../adapters/permission-rules/rules-file'
import type { RulesFile } from '../../domain/permission-rules/types'

const MAX_FILE = 64 * 1024
const privateName = /^(?:\.git.*|\.env.*|\.ssh|\.npmrc|\.netrc|\.aws|\.claude|\.codex|.*(?:secret|credential|token|password).*|.*\.(?:pem|key|p12|pfx))$/i
const inside = (root: string, candidate: string) => {
  const rel = relative(root, candidate)
  return rel !== '..' && !rel.startsWith('../') && !rel.startsWith('..\\') && resolve(root, rel) === candidate
}

export class GoalBlocked extends Error {
  constructor(readonly outcome: 'decision' | 'failure', line: string) { super(line) }
}

export interface GoalToolRequest {
  tool: string
  path?: string
  content?: string
}

export type GoalTool = (request: GoalToolRequest) => string | undefined

export async function prepareGoalWorkspace(o: {stateDir: string; projectPath: string; matterId: string; previous: {root: string; base: string} | null; signal: AbortSignal}) {
  const budget = new Preparation({signal:o.signal})
  const git = (cwd: string, args: string[]) => budget.git(cwd, args, undefined, { GIT_ALLOW_PROTOCOL: '', GIT_NO_LAZY_FETCH: '1' })
  const repo = await repoRootOrFailAsync(o.projectPath, {signal:o.signal})
  if (!repo) throw new GoalBlocked('failure', '项目的 Git 基线读不到。')
  const target = join(realpathSync(o.stateDir), 'standing-goal-worktrees')
  mkdirSync(target, {mode: 0o700, recursive:true})
  if (realpathSync(target) !== target) throw new GoalBlocked('decision', '目标工作区位置变了。请先核对目录。')
  if (!/^[a-f0-9]{8}$/.test(o.matterId)) throw Error('invalid_goal_matter_id')
  const root = join(target,o.matterId)
  const base = o.previous?.base ?? (await git(repo,['rev-parse','--verify','HEAD^{commit}'])).trim()
  if (!/^[0-9a-f]{40,64}$/.test(base)) throw new GoalBlocked('failure','找不到有效的 Git 基线。')
  if (!o.previous) {
    // Fixed daemon Git commands. No setup/run/archive hook, dependency copy, fetch, or prewarm.
    await git(repo,['worktree','add','--detach',root,base])
  }
  if ((o.previous && o.previous.root !== root) || realpathSync(root) !== root
    || (await git(root,['rev-parse','--show-toplevel'])).trim() !== root
    || (await git(root,['rev-parse','--verify','HEAD^{commit}'])).trim() !== base
    || (await git(root,['rev-parse','--path-format=absolute','--git-common-dir'])).trim() !== (await git(repo,['rev-parse','--path-format=absolute','--git-common-dir'])).trim()) {
    throw new GoalBlocked('decision','目标工作区或基线变了。请先核对改动。')
  }
  const projectRoot = resolve(root,relative(repo,realpathSync(o.projectPath)))
  if (!inside(root,projectRoot) || realpathSync(projectRoot) !== projectRoot) throw new GoalBlocked('decision','项目目录越出了目标工作区。')
  return {
    root, base, projectRoot,
    async snapshot() {
      const snapshot = new Preparation({signal:o.signal})
      const git = (args: string[]) => snapshot.git(root,args,undefined,{ GIT_ALLOW_PROTOCOL: '', GIT_NO_LAZY_FETCH: '1' })
      const tracked = await git(['diff','--binary','--no-ext-diff','--no-textconv',base,'--'])
      const extra = await git(['ls-files','-z','--others'])
      return {diff: tracked.slice(0, MAX_FILE), stamp: createHash('sha256').update(tracked).update('\0').update(extra).digest('hex'), extra: Boolean(extra)}
    },
  }
}

export function makeGoalTool(o: {root: string; scope: string; provider: string; registeredProject: string; requestId: string; rules(): RulesFile | null; live(): boolean}): GoalTool {
  function confined(path: string) {
    const parts = path.split('/')
    if (parts.some(part => !part || part === '.' || part === '..' || /[\\:\x00-\x1f]/.test(part) || privateName.test(part))) {
      throw new GoalBlocked('decision','这个文件路径需要你核对。')
    }
    const full = join(o.root, ...parts)
    const scoped = resolve(o.root, o.scope)
    if (!inside(scoped, full) || realpathSync(o.root) !== o.root) throw new GoalBlocked('decision','这次操作超出了约定范围。')
    try {
      if (realpathSync(full) !== full || !lstatSync(full).isFile()) throw Error('unsafe')
    } catch {
      throw new GoalBlocked('decision','这个文件无法安全打开。请核对链接和文件位置。')
    }
    return full
  }
  return request => {
    if (!o.live()) throw new GoalBlocked('failure','开工条件变了。这一步已停。')
    const {tool, path, content} = request
    if ((tool !== 'Read' && tool !== 'Write') || typeof path !== 'string') {
      throw new GoalBlocked('decision', `等你定。请在前台处理这个动作：${typeof tool === 'string' ? tool.slice(0, 80) : '未知操作'}。`)
    }
    const full = confined(path)
    const rules = o.rules()
    const matched = rules?.enabled && matchRule(rules.rules, {surface:'workbench',provider:o.provider,tool, paths:[full],
      cwd:o.root,project:o.registeredProject, isolatedWorktree:true, tier:'admin', scope:o.requestId})
    if (matched && matched.then === 'deny') throw new GoalBlocked('decision',`规则拦下了 ${tool} ${path}。请核对这一步。`)
    if (!matched || matched.then !== 'allow') throw new GoalBlocked('decision',`等你定。请核对 ${tool} ${path} 的放行规则。`)
    if (tool === 'Write' && (typeof content !== 'string' || !content.length || Buffer.byteLength(content) > MAX_FILE)) throw new GoalBlocked('decision','这次写入需要你在前台处理。')
    // Open without truncation and inspect the descriptor before any I/O.
    const fd = openSync(full, (tool === 'Read' ? constants.O_RDONLY : constants.O_WRONLY) | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const stat = fstatSync(fd)
      const current = lstatSync(full)
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_FILE || stat.ino !== current.ino || stat.dev !== current.dev || confined(path) !== full || !o.live()) {
        throw new GoalBlocked('decision','文件或放行条件变了。请先核对。')
      }
      if (tool === 'Read') return readFileSync(fd,'utf8')
      // Truncate only after the verified descriptor has been written.
      writeFileSync(fd, content!)
      ftruncateSync(fd, Buffer.byteLength(content!))
    } finally { closeSync(fd) }
  }
}
