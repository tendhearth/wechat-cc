import { createHash } from 'node:crypto'
import { constants, closeSync, fstatSync, fsyncSync, ftruncateSync, lstatSync, mkdirSync, openSync, realpathSync, writeSync, type BigIntStats } from 'node:fs'
import { join, parse, relative, resolve, sep } from 'node:path'
import { performance } from 'node:perf_hooks'
import { Preparation } from '../../adapters/git/worktree-preparation'
import { repoRootOrFailAsync } from '../../adapters/git/worktree-workspaces'
import { matchRule } from '../../adapters/permission-rules/rules-file'
import type { RulesFile } from '../../domain/permission-rules/types'
import { readBounded, sameFile, type FileIdentity } from '../../adapters/workbench/anchored-fs'
import { credentialKind } from '../../domain/cli-transcript'
import { lockDirectoryWriter, openDirectoryChild } from '../../lib/runtime/directory-fd'

export const MAX_FILE = 64 * 1024
const unsupportedText = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\ufffd\ud800-\udfff]/u
const privateName = /^(?:\.git.*|\.env.*|\.ssh|\.npmrc|\.netrc|\.aws|\.claude|\.codex|.*(?:secret|credential|token|password).*|.*\.(?:pem|key|p12|pfx))$/i
const inside = (root: string, candidate: string) => {
  const rel = relative(root, candidate)
  return rel !== '..' && !rel.startsWith('../') && !rel.startsWith('..\\') && resolve(root, rel) === candidate
}

export class GoalBlocked extends Error {
  constructor(readonly outcome: 'decision' | 'failure' | 'stopped', line: string) { super(line) }
}

export class GoalCredentialBlocked extends GoalBlocked {
  constructor(kind: string) { super('decision',`文件证据含有${kind}。请先核对，这一轮已停。`) }
}

export interface GoalToolRequest {
  tool: string
  path?: string
  content?: string
}

export type GoalTool = (request: GoalToolRequest, mode?: 'preflight') => string | undefined
export type BoundGoalRead = { readonly path: string; readonly identity: string; readonly content: string; recheck(): void }

export function rejectFileCredential(content: string) {
  const kind = credentialKind(content)
  if (kind) throw new GoalCredentialBlocked(kind)
}

export type GoalFileDecision = {
  tool: string; path?: string; phase: 'preflight' | 'access' | 'snapshot'; rules: string[]; decision: 'allow' | 'deny'
}

export async function prepareGoalWorkspace(o: {stateDir: string; projectPath: string; matterId: string; previous: {root: string; base: string} | null; signal: AbortSignal}) {
  const budget = new Preparation({signal:o.signal})
  const git = (cwd: string, args: string[]) => budget.git(cwd, args, undefined, { GIT_ALLOW_PROTOCOL: '', GIT_NO_LAZY_FETCH: '1' })
  const repo = await repoRootOrFailAsync(o.projectPath, {signal:o.signal})
  if (!repo) throw new GoalBlocked('failure', '项目的 Git 基线读不到。')
  const target = join(realpathSync.native(o.stateDir), 'standing-goal-worktrees')
  mkdirSync(target, {mode: 0o700, recursive:true})
  const container = lstatSync(target)
  if (realpathSync.native(target) !== target || !container.isDirectory() ||
    (process.platform !== 'win32' && (container.uid !== process.getuid?.() || (container.mode & 0o077) !== 0))) {
    throw new GoalBlocked('decision', '目标工作区位置或目录权限变了。请先核对目录。')
  }
  if (!/^[a-f0-9]{8}$/.test(o.matterId)) throw Error('invalid_goal_matter_id')
  const root = join(target,o.matterId)
  const base = o.previous?.base ?? (await git(repo,['rev-parse','--verify','HEAD^{commit}'])).trim()
  if (!/^[0-9a-f]{40,64}$/.test(base)) throw new GoalBlocked('failure','找不到有效的 Git 基线。')
  if (!o.previous) {
    // Fixed daemon Git commands. No setup/run/archive hook, dependency copy, fetch, or prewarm.
    await git(repo,['worktree','add','--detach',root,base])
  }
  if ((o.previous && o.previous.root !== root) || realpathSync.native(root) !== root
    || (await git(root,['rev-parse','--show-toplevel'])).trim() !== root
    || (await git(root,['rev-parse','--verify','HEAD^{commit}'])).trim() !== base
    || (await git(root,['rev-parse','--path-format=absolute','--git-common-dir'])).trim() !== (await git(repo,['rev-parse','--path-format=absolute','--git-common-dir'])).trim()) {
    throw new GoalBlocked('decision','目标工作区或基线变了。请先核对改动。')
  }
  const projectRoot = resolve(root,relative(realpathSync.native(repo),realpathSync.native(o.projectPath)))
  if (!inside(root,projectRoot) || realpathSync.native(projectRoot) !== projectRoot) throw new GoalBlocked('decision','项目目录越出了目标工作区。')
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
    async evidence(bind: (path: string) => BoundGoalRead | undefined) {
      const git = inspect()
      const modified = await git([...diffArgs,'--name-only','--diff-filter=M','-z',base,'--'])
      const files: {read: BoundGoalRead; original: string; diff: string}[] = []
      let size = 0
      for (const repoPath of modified.split('\0').filter(Boolean)) {
        const full = resolve(root,repoPath)
        if (!inside(projectRoot,full)) continue
        const path = relative(projectRoot,full).split(sep).join('/')
        const read = bind(path)
        if (!read) continue
        const {content} = read
        const entry = await git(['--literal-pathspecs','ls-tree','-z',base,'--',repoPath])
        const blob = /^100(?:644|755) blob ([0-9a-f]{40,64})\t/.exec(entry)?.[1]
        if (!blob || Number(await git(['cat-file','-s',blob])) > MAX_FILE) continue
        const original = await git(['cat-file','blob',blob])
        if (unsupportedText.test(original) || original === content) continue
        const diff = textDiff(read.path,original,content)
        size += Buffer.byteLength(diff)
        if (size > MAX_FILE) break
        files.push({read,original,diff})
      }
      // Build the diff from the verified bytes, then recheck their contents
      // and authorization when the caller is about to disclose them.
      return (forModel = false) => files.filter(({read}) => {
        try { read.recheck(); return true } catch { return false }
      }).map(({read,original,diff}) => {
        if (forModel) {
          rejectFileCredential(original)
          rejectFileCredential(read.content)
        }
        return diff
      }).join('')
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

const unsafePath = () => new GoalBlocked('decision','这个文件无法安全打开。请核对链接和文件位置。')
const changed = () => new GoalBlocked('decision','文件或放行条件变了。请先核对。')
const plain = (part: string) => part && part !== '.' && part !== '..' && !/[\\:\x00-\x1f]/.test(part) && !privateName.test(part)
const openDirectory = constants.O_RDONLY | constants.O_DIRECTORY
const windows = process.platform === 'win32'
const identity = (stat: FileIdentity) => `${stat.dev}:${stat.ino}`
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

interface OpenFile {
  fd: number
  full: string
  chain: FileIdentity[]
  stat: BigIntStats
}

export function makeGoalFileAccess(o: {root: string; scope: string; provider: string; registeredProject: string; requestId: string; rules(): RulesFile | null; live(): boolean; audit?(decision: GoalFileDecision): void}) {
  const root = realpathSync.native(o.root)
  const rootStat = lstatSync(root,{bigint:true})
  if (!rootStat.isDirectory() || root !== o.root) throw unsafePath()

  function directory(from: number, parent: string, name: string) {
    const path = join(parent,name)
    const fd = openDirectoryChild(from,name,openDirectory,path)
    const stat = fstatSync(fd,{bigint:true})
    if (!stat.isDirectory()) { closeSync(fd); throw unsafePath() }
    return {fd,stat,path}
  }

  function openRoot(): number {
    if (windows) {
      if (!sameFile(rootStat,lstatSync(root,{bigint:true}))) throw changed()
      return -1
    }
    let path = parse(root).root
    let fd = openSync(path,openDirectory)
    try {
      for (const name of root.slice(path.length).split(sep).filter(Boolean)) {
        const child = directory(fd,path,name)
        closeSync(fd)
        fd = child.fd
        path = child.path
      }
      if (!sameFile(rootStat,fstatSync(fd,{bigint:true}))) throw changed()
      return fd
    } catch (error) { closeSync(fd); throw error }
  }

  function openFile(path: string, write: boolean): OpenFile {
    const parts = path.split('/')
    if (!parts.every(plain)) throw new GoalBlocked('decision','这个文件路径需要你核对。')
    let parent = -1, fd = -1
    try {
      parent = openRoot()
      const chain: FileIdentity[] = [rootStat]
      let diskParent = root
      for (const name of parts.slice(0,-1)) {
        const path = join(diskParent,name)
        if (windows) {
          const stat = lstatSync(path,{bigint:true})
          if (!stat.isDirectory()) throw unsafePath()
          chain.push(stat)
        } else {
          const child = directory(parent,diskParent,name)
          closeSync(parent)
          parent = child.fd
          chain.push(child.stat)
        }
        diskParent = path
      }
      const leaf = parts.at(-1)!
      const spelling = join(diskParent,leaf)
      const named = lstatSync(spelling,{bigint:true})
      if (!named.isFile()) throw unsafePath()
      fd = openDirectoryChild(parent,leaf,write ? constants.O_RDWR : constants.O_RDONLY,spelling)
      const stat = fstatSync(fd,{bigint:true})
      const full = realpathSync.native(spelling)
      if (!inside(root,full) || !stat.isFile() || stat.nlink !== 1n || !sameFile(stat,named) ||
        !sameFile(stat,lstatSync(full,{bigint:true}))) throw unsafePath()
      // Compare every directory descriptor with the actual path used for rules.
      const canonical = relative(root,full).split(sep)
      let cursor = root
      if (canonical.length !== parts.length || !canonical.every(plain)) throw unsafePath()
      for (const [i, ancestor] of chain.entries()) {
        const onDisk = lstatSync(cursor,{bigint:true})
        if (!onDisk.isDirectory() || !sameFile(ancestor,onDisk)) throw unsafePath()
        cursor = join(cursor,canonical[i]!)
      }
      const requestedScope = resolve(root,o.scope)
      // An alias may change spelling but cannot expand scope via a symlink.
      const scopeParts = relative(root,requestedScope).split(sep).filter(Boolean)
      if (!inside(root,requestedScope) || !scopeParts.every(plain)) {
        throw new GoalBlocked('decision','这次操作超出了约定范围。')
      }
      const scoped = realpathSync.native(requestedScope)
      if (!inside(root,scoped) || !inside(scoped,full)) {
        throw new GoalBlocked('decision','这次操作超出了约定范围。')
      }
      cursor = root
      for (const [i,part] of scopeParts.entries()) {
        cursor = join(cursor,part)
        const stat = lstatSync(cursor,{bigint:true})
        if (!stat.isDirectory() || !chain[i+1] || !sameFile(chain[i+1]!,stat)) throw unsafePath()
      }
      const opened = {fd,full,chain,stat}
      fd = -1
      return opened
    } catch (error) {
      if (error instanceof GoalBlocked) throw error
      throw unsafePath()
    } finally {
      if (parent >= 0) closeSync(parent)
      if (fd >= 0) closeSync(fd)
    }
  }

  function authorize(request: GoalToolRequest, phase: GoalFileDecision['phase'], full: string, ids: string[]) {
    const {tool,path} = request
    const rules = o.rules()
    const match = (name: string) => rules?.enabled ? matchRule(rules.rules, {surface:'workbench',provider:o.provider,tool:name,paths:[full],
      cwd:root,project:o.registeredProject,isolatedWorktree:true,tier:'admin',scope:o.requestId}) : undefined
    if (phase === 'snapshot') {
      const snapshot = match('Snapshot')
      if (snapshot) ids.push(snapshot.id)
      if (snapshot?.then !== 'allow') throw new GoalBlocked('decision','请核对文件快照的放行规则。')
    }
    const matched = match(tool)
    if (matched) ids.push(matched.id)
    if (matched?.then === 'deny') throw new GoalBlocked('decision',`规则拦下了 ${tool} ${path}。请核对这一步。`)
    if (matched?.then !== 'allow') throw new GoalBlocked('decision',`等你定。请核对 ${tool} ${path} 的放行规则。`)
  }

  function fileText(fd: number) {
    const reason = '这个文件超出可读取的文本范围或已变化。请先核对。'
    try {
      const {bytes,before} = readBounded(fd,MAX_FILE,reason,reason)
      const content = bytes.toString('utf8')
      if (before.nlink !== 1n || unsupportedText.test(content)) throw changed()
      return {content,hash:digest(bytes)}
    } catch { throw new GoalBlocked('decision',reason) }
  }

  function checked<T>(request: GoalToolRequest, phase: GoalFileDecision['phase'], run: (file: OpenFile, allow: () => void) => T, retain = false): T {
    const ids: string[] = []
    const audit = (decision: GoalFileDecision['decision']) => o.audit?.({tool:request.tool,path:request.path,phase,rules:ids,decision})
    try {
      if (!o.live()) throw new GoalBlocked('stopped','开工条件变了。这一步已停。')
      const {tool,path,content} = request
      if ((tool !== 'Read' && tool !== 'Write') || typeof path !== 'string') {
        throw new GoalBlocked('decision',`等你定。请在前台处理这个动作：${tool.slice(0,80)}。`)
      }
      if (tool === 'Write' && (typeof content !== 'string' || !content.length || unsupportedText.test(content) || Buffer.byteLength(content) > MAX_FILE)) {
        throw new GoalBlocked('decision','这次写入需要你在前台处理。')
      }
      const file = openFile(path,tool === 'Write')
      let retained = false
      try {
        authorize(request,phase,file.full,ids)
        const result = run(file,()=>audit('allow'))
        retained = retain
        return result
      } finally { if (!retained) closeSync(file.fd) }
    } catch (error) {
      audit('deny')
      throw error instanceof GoalBlocked ? error : changed()
    }
  }

  function verify(expected: OpenFile, fresh: OpenFile, hash: string) {
    if (expected.full !== fresh.full || !sameFile(expected.stat,fresh.stat) || fresh.chain.length !== expected.chain.length ||
      fresh.chain.some((parent,i)=>!sameFile(expected.chain[i]!,parent)) || fileText(fresh.fd).hash !== hash) throw changed()
  }

  function bindRead(request: GoalToolRequest, phase: 'preflight' | 'access' | 'snapshot' = 'preflight'): BoundGoalRead {
    const access = phase === 'snapshot' ? 'snapshot' : 'access'
    return checked(request,phase,(file,allow) => {
      const {content,hash} = fileText(file.fd)
      allow()
      return {
        path:relative(root,file.full).split(sep).join('/'),identity:identity(file.stat),content,
        recheck() {
          checked(request,access,(fresh,audited) => {
            verify(file,fresh,hash)
            audited()
          })
          // Re-open after audit. Disclose only the bytes bound by the first read.
          recheck(request,access,file,hash)
          if (!o.live()) throw changed()
        },
      }
    })
  }

  function recheck(request: GoalToolRequest, phase: 'access' | 'snapshot', file: OpenFile, hash: string) {
    const current = openFile(request.path!,request.tool === 'Write')
    try { authorize(request,phase,current.full,[]); verify(file,current,hash) }
    finally { closeSync(current.fd) }
  }

  function commit(requests: GoalToolRequest[], expires: number, live: () => void) {
    if (!requests.length) return
    const rootFd = openRoot()
    let unlock: (()=>void) | undefined
    const pending: {request: GoalToolRequest; file: OpenFile; hash: string; bytes: Buffer}[] = []
    try {
      try { unlock = lockDirectoryWriter(rootFd,root) }
      catch { throw new GoalBlocked('decision','目标工作区正在写入。请先核对。') }
      const seen = new Set<string>()
      // Hold the original descriptors until every audit and verification has completed.
      for (const request of requests) {
        checked(request,'preflight',(file,allow) => {
          const id = identity(file.stat)
          if (request.tool !== 'Write' || seen.has(id)) throw changed()
          const {hash} = fileText(file.fd)
          const bytes = Buffer.from(request.content!)
          seen.add(id)
          allow()
          pending.push({request,file,hash,bytes})
        },true)
      }
      for (const {request,file,hash} of pending) {
        checked(request,'access',(fresh,allow) => { verify(file,fresh,hash); allow() })
      }
      for (const {request,file,hash} of pending) recheck(request,'access',file,hash)
      live()
      if (!o.live()) throw new GoalBlocked('stopped','开工条件变了。这一步已停。')
      if (performance.now() >= expires) throw new GoalBlocked('stopped','Claude 文件轮到时或已取消。')
      for (const {file,bytes} of pending) {
        for (let offset = 0; offset < bytes.length;) {
          const count = writeSync(file.fd,bytes,offset,bytes.length-offset,offset)
          if (!count) throw changed()
          offset += count
        }
        ftruncateSync(file.fd,bytes.length)
        fsyncSync(file.fd)
      }
    } finally {
      try { for (const {file} of pending) closeSync(file.fd) }
      finally {
        try { unlock?.() } finally { if (rootFd >= 0) closeSync(rootFd) }
      }
    }
  }

  function bindSnapshot(path: string): BoundGoalRead | undefined {
    try { return bindRead({tool:'Read',path},'snapshot') } catch { return undefined }
  }
  return {
    tool(request: GoalToolRequest, mode?: 'preflight') {
      if (request.tool === 'Write' && !mode) { commit([request],Infinity,()=>{}); return undefined }
      if (request.tool === 'Read') {
        const read = bindRead(request,mode ?? 'access')
        return mode ? undefined : read.content
      }
      return checked(request,'preflight',(file,allow) => { fileText(file.fd); allow(); return undefined })
    },
    bindRead,
    bindSnapshot,
    authorizeSnapshot: (path: string) => bindSnapshot(path)?.content,
    commit,
  }
}

export function makeGoalTool(o: Parameters<typeof makeGoalFileAccess>[0]): GoalTool {
  return makeGoalFileAccess(o).tool
}
