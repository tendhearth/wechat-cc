import { createHash } from 'node:crypto'
import { constants, closeSync, fstatSync, fsyncSync, ftruncateSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, writeFileSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'
import { Preparation } from '../../adapters/git/worktree-preparation'
import { repoRootOrFailAsync } from '../../adapters/git/worktree-workspaces'
import { matchRule } from '../../adapters/permission-rules/rules-file'
import type { RulesFile } from '../../domain/permission-rules/types'

export const MAX_FILE = 64 * 1024
const privateName = /^(?:\.git.*|\.env.*|\.ssh|\.npmrc|\.netrc|\.aws|\.claude|\.codex|.*(?:secret|credential|token|password).*|.*\.(?:pem|key|p12|pfx))$/i
const inside = (root: string, candidate: string) => {
  const rel = relative(root, candidate)
  return rel !== '..' && !rel.startsWith('../') && !rel.startsWith('..\\') && resolve(root, rel) === candidate
}

export class GoalBlocked extends Error {
  constructor(readonly outcome: 'decision' | 'failure' | 'stopped', line: string) { super(line) }
}

export interface GoalToolRequest {
  tool: string
  path?: string
  content?: string
}

export type GoalTool = (request: GoalToolRequest, mode?: 'preflight') => string | undefined

export type GoalFileDecision = {
  tool: string; path?: string; phase: 'preflight' | 'access' | 'snapshot'; rules: string[]; decision: 'allow' | 'deny'
}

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
  const diffArgs = ['diff','--binary','--no-ext-diff','--no-textconv','--no-renames','--submodule=short']
  function inspect() {
    const snapshot = new Preparation({signal:o.signal})
    return (args: string[]) => snapshot.git(root,args,undefined,{GIT_ALLOW_PROTOCOL:'',GIT_NO_LAZY_FETCH:'1'})
  }
  return {
    root, base, projectRoot,
    async fingerprint() {
      const git = inspect()
      const tracked = await git([...diffArgs,base,'--'])
      const extra = await git(['ls-files','-z','--others'])
      return {stamp:createHash('sha256').update(tracked).update('\0').update(extra).digest('hex'), extra:Boolean(extra)}
    },
    async evidence(read: (path: string) => string | undefined) {
      const git = inspect()
      const modified = await git([...diffArgs,'--name-only','--diff-filter=M','-z',base,'--'])
      const files: {path: string; content: string; diff: string}[] = []
      let size = 0
      for (const repoPath of modified.split('\0').filter(Boolean)) {
        const full = resolve(root,repoPath)
        if (!inside(projectRoot,full)) continue
        const path = relative(projectRoot,full).split(sep).join('/')
        const content = read(path)
        if (content === undefined) continue
        const entry = await git(['--literal-pathspecs','ls-tree','-z',base,'--',repoPath])
        const blob = /^100(?:644|755) blob ([0-9a-f]{40,64})\t/.exec(entry)?.[1]
        if (!blob || Number(await git(['cat-file','-s',blob])) > MAX_FILE) continue
        const original = await git(['cat-file','blob',blob])
        if (/[\0\ufffd]/.test(original) || original === content) continue
        const diff = textDiff(path,original,content)
        size += Buffer.byteLength(diff)
        if (size > MAX_FILE) break
        files.push({path,content,diff})
      }
      // Build the diff from the verified bytes, then recheck their contents
      // and authorization when the caller is about to disclose them.
      return () => files.filter(file => read(file.path) === file.content).map(file => file.diff).join('')
    },
  }
}

function textDiff(path: string, oldText: string, newText: string): string {
  const lines = (text: string) => text.match(/[^\n]*\n|[^\n]+$/g) ?? []
  const old = lines(oldText), next = lines(newText)
  let start = 0, oldEnd = old.length, nextEnd = next.length
  while (start < oldEnd && start < nextEnd && old[start] === next[start]) start++
  while (oldEnd > start && nextEnd > start && old[oldEnd - 1] === next[nextEnd - 1]) { oldEnd--; nextEnd-- }
  const changed = (items: string[], prefix: string) => items.map(line =>
    prefix + (line.endsWith('\n') ? line : line + '\n\\ No newline at end of file\n')).join('')
  const range = (end: number) => `${end === start ? start : start + 1},${end - start}`
  return `--- a/${path}\n+++ b/${path}\n@@ -${range(oldEnd)} +${range(nextEnd)} @@\n`
    + changed(old.slice(start,oldEnd),'-') + changed(next.slice(start,nextEnd),'+')
}

export function makeGoalFileAccess(o: {root: string; scope: string; provider: string; registeredProject: string; requestId: string; rules(): RulesFile | null; live(): boolean; audit?(decision: GoalFileDecision): void}) {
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
  function checked(request: GoalToolRequest, phase: GoalFileDecision['phase'], matchedIds: string[]) {
    if (!o.live()) throw new GoalBlocked('failure','开工条件变了。这一步已停。')
    const {tool, path, content} = request
    if ((tool !== 'Read' && tool !== 'Write') || typeof path !== 'string') {
      throw new GoalBlocked('decision', `等你定。请在前台处理这个动作：${typeof tool === 'string' ? tool.slice(0, 80) : '未知操作'}。`)
    }
    const full = confined(path)
    const rules = o.rules()
    const match = (name: string) => rules?.enabled && matchRule(rules.rules, {surface:'workbench',provider:o.provider,tool:name,paths:[full],
      cwd:o.root,project:o.registeredProject,isolatedWorktree:true,tier:'admin',scope:o.requestId})
    if (phase === 'snapshot') {
      const snapshot = match('Snapshot')
      if (snapshot) matchedIds.push(snapshot.id)
      if (!snapshot || snapshot.then !== 'allow') throw new GoalBlocked('decision','请核对文件快照的放行规则。')
    }
    const matched = match(tool)
    if (matched) matchedIds.push(matched.id)
    if (matched && matched.then === 'deny') throw new GoalBlocked('decision',`规则拦下了 ${tool} ${path}。请核对这一步。`)
    if (!matched || matched.then !== 'allow') throw new GoalBlocked('decision',`等你定。请核对 ${tool} ${path} 的放行规则。`)
    if (tool === 'Write' && (typeof content !== 'string' || !content.length || /[\0\ufffd]/.test(content) || Buffer.byteLength(content) > MAX_FILE)) throw new GoalBlocked('decision','这次写入需要你在前台处理。')
    // Open without truncation and inspect the descriptor before any I/O.
    const fd = openSync(full, (tool === 'Read' ? constants.O_RDONLY : constants.O_WRONLY) | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    let allowed = false
    try {
      const stat = fstatSync(fd)
      const current = lstatSync(full)
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_FILE || stat.ino !== current.ino || stat.dev !== current.dev || confined(path) !== full || !o.live()) {
        throw new GoalBlocked('decision','文件或放行条件变了。请先核对。')
      }
      o.audit?.({tool,path,phase,rules:matchedIds,decision:'allow'})
      allowed = true
      if (phase === 'preflight') return undefined
      if (tool === 'Read') {
        const bytes = Buffer.alloc(MAX_FILE + 1)
        let length = 0
        while (length < bytes.length) {
          const count = readSync(fd,bytes,length,bytes.length-length,length)
          if (!count) break
          length += count
        }
        const text = bytes.toString('utf8',0,length)
        if (length > MAX_FILE || length !== stat.size || /[\0\ufffd]/.test(text)) throw new GoalBlocked('decision','这个文件超出可读取的文本范围或已变化。请先核对。')
        return text
      }
      // Truncate only after the verified descriptor has been written.
      writeFileSync(fd, content!)
      ftruncateSync(fd, Buffer.byteLength(content!))
      fsyncSync(fd)
    } catch (error) {
      if (allowed && !(error instanceof GoalBlocked)) throw new GoalBlocked('decision','文件操作未能完成。请核对工作区。')
      throw error
    } finally { closeSync(fd) }
  }
  function access(request: GoalToolRequest, phase: GoalFileDecision['phase']) {
    const matchedIds: string[] = []
    try { return checked(request,phase,matchedIds) }
    catch (error) {
      o.audit?.({tool:request.tool,path:request.path,phase,rules:matchedIds,decision:'deny'})
      throw error
    }
  }
  return {
    tool: (request: GoalToolRequest, mode?: 'preflight') => access(request,mode ?? 'access'),
    authorizeSnapshot(path: string) {
      try { return access({tool:'Read',path}, 'snapshot') }
      catch { return undefined }
    },
  }
}

export function makeGoalTool(o: Parameters<typeof makeGoalFileAccess>[0]): GoalTool {
  return makeGoalFileAccess(o).tool
}
