import { createHash } from 'node:crypto'
import { constants, closeSync, fsyncSync, ftruncateSync, lstatSync, mkdirSync, realpathSync, writeSync, type BigIntStats } from 'node:fs'
import { join, parse, relative, resolve, sep } from 'node:path'
import { performance } from 'node:perf_hooks'
import { Preparation } from '../../adapters/git/worktree-preparation'
import { repoRootOrFailAsync } from '../../adapters/git/worktree-workspaces'
import { matchRule } from '../../adapters/permission-rules/rules-file'
import type { RulesFile } from '../../domain/permission-rules/types'
import { readBounded } from '../../adapters/workbench/anchored-fs'
import { isPlainPart, openAnchored, O_NONBLOCK, sameFile, verifyChain, verifyFromFilesystemRoot, verifyOpened, type FileIdentity } from '../../lib/runtime/anchored-path'
import { credentialKind } from '../../domain/cli-transcript'
import { lockDirectoryWriter } from '../../lib/runtime/directory-fd'
import type { GoalRead } from './store'

export const MAX_FILE = 64 * 1024
const unsupportedText = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\ufffd\ud800-\udfff]/u
export const goalPrivateName = /^(?:\.git.*|\.env.*|\.ssh|\.npmrc|\.netrc|\.aws|\.claude|\.codex|.*(?:secret|credential|token|password).*|.*\.(?:pem|key|p12|pfx))$/i
const inside = (root: string, candidate: string) => {
  const rel = relative(root, candidate)
  return rel !== '..' && !rel.startsWith('../') && !rel.startsWith('..\\') && resolve(root, rel) === candidate
}

export class GoalBlocked extends Error {
  constructor(readonly outcome: 'decision' | 'failure' | 'stopped', line: string, readonly read?: GoalRead) { super(line) }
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
export type BoundGoalRead = { readonly path: string; readonly identity: string; readonly content: string; readonly once?: boolean; recheck(): void }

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
    root, base, projectRoot, writerDirectory: target,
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
export const goalPathPart = (part: string) => isPlainPart(part) && !/[:\x00-\x1f]/.test(part) && !goalPrivateName.test(part)
const pathError = 'goal_unsafe_path'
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

export function makeGoalFileAccess(o: {root: string; scope: string; provider: string; registeredProject: string; requestId: string; writerDirectory?: string; rules(): RulesFile | null; live(): boolean; audit?(decision: GoalFileDecision): void; consumeRead?(read: GoalRead): boolean}) {
  const root = realpathSync.native(o.root)
  if (root !== o.root) throw unsafePath()
  const rootStat = verifyFromFilesystemRoot(root,pathError).stat
  const fsRoot = parse(root).root
  const rootParts = relative(fsRoot,root).split(sep).filter(Boolean)

  function verifyRoot() {
    if (!sameFile(rootStat,verifyFromFilesystemRoot(root,pathError).stat)) throw changed()
  }

  function openFile(path: string, write: boolean): OpenFile {
    const parts = path.split('/')
    if (!parts.every(goalPathPart)) throw new GoalBlocked('decision','这个文件路径需要你核对。')
    const directories: number[] = []
    let fd = -1
    try {
      verifyRoot()
      if (!windows && rootParts.length) {
        const anchor = openAnchored(fsRoot,rootParts,openDirectory,0,pathError)
        directories.push(anchor)
        if (!sameFile(rootStat,verifyOpened(anchor,fsRoot,rootParts,pathError))) throw unsafePath()
      }
      const chain: FileIdentity[] = [rootStat]
      for (let depth = 1; depth < parts.length; depth++) {
        const names = parts.slice(0,depth)
        const {stat} = verifyChain(root,names,pathError,{leafDirectory:true,directories:chain})
        if (windows) { chain.push(stat); continue }
        const directory = openAnchored(root,names,openDirectory,0,pathError)
        directories.push(directory)
        const opened = verifyOpened(directory,root,names,pathError,chain)
        if (!opened.isDirectory() || !sameFile(stat,opened)) throw unsafePath()
        chain.push(opened)
      }
      const {path:spelling,stat:named} = verifyChain(root,parts,pathError,{directories:chain})
      if (!named.isFile()) throw unsafePath()
      fd = openAnchored(root,parts,(write ? constants.O_RDWR : constants.O_RDONLY) | O_NONBLOCK,0,pathError)
      const full = realpathSync.native(spelling)
      if (!inside(root,full)) throw unsafePath()
      // Check both spellings against the opened identities. Rules see the disk name.
      const canonical = relative(root,full).split(sep)
      if (canonical.length !== parts.length || !canonical.every(goalPathPart)) throw unsafePath()
      verifyRoot()
      verifyOpened(fd,root,parts,pathError,chain)
      const stat = verifyOpened(fd,root,canonical,pathError,chain)
      if (!stat.isFile() || stat.nlink !== 1n || !sameFile(stat,named)) throw unsafePath()

      const requestedScope = resolve(root,o.scope)
      const scopeParts = relative(root,requestedScope).split(sep).filter(Boolean)
      if (!inside(root,requestedScope) || !scopeParts.every(goalPathPart) || scopeParts.length >= parts.length) {
        throw new GoalBlocked('decision','这次操作超出了约定范围。')
      }
      const scoped = realpathSync.native(requestedScope)
      if (!inside(root,scoped) || !inside(scoped,full)) {
        throw new GoalBlocked('decision','这次操作超出了约定范围。')
      }
      verifyChain(root,scopeParts,pathError,{leafDirectory:true,directories:chain})
      const opened = {fd,full,chain,stat}
      fd = -1
      return opened
    } catch (error) {
      if (error instanceof GoalBlocked) throw error
      throw unsafePath()
    } finally {
      try { if (fd >= 0) closeSync(fd) }
      finally { for (const directory of directories) closeSync(directory) }
    }
  }

  const match = (rules: RulesFile | null, tool: string, full: string) => rules?.enabled ? matchRule(rules.rules, {
    surface:'workbench',provider:o.provider,tool,paths:[full],cwd:root,project:o.registeredProject,
    isolatedWorktree:true,tier:'admin',scope:o.requestId,
  }) : undefined
  const checkPathAllowed = (full: string, rules: RulesFile | null) =>
    match(rules, 'Read', full)?.then !== 'deny' && match(rules, 'Snapshot', full)?.then !== 'deny'

  function authorize(request: GoalToolRequest, phase: GoalFileDecision['phase'], full: string, ids: string[], allowOnce = false) {
    const {tool,path} = request
    const rules = o.rules()
    if (phase === 'snapshot') {
      const snapshot = match(rules, 'Snapshot', full)
      if (snapshot) ids.push(snapshot.id)
      if (snapshot?.then !== 'allow') throw new GoalBlocked('decision','请核对文件快照的放行规则。')
    }
    const matched = match(rules, tool, full)
    if (matched) ids.push(matched.id)
    if (matched?.then === 'deny') throw new GoalBlocked('decision',`规则拦下了 ${tool} ${path}。请核对这一步。`)
    if (matched?.then === 'allow') return false
    if (allowOnce && rules?.enabled && tool === 'Read' && phase !== 'snapshot') return true
    throw new GoalBlocked('decision',`等你定。请核对 ${tool} ${path} 的放行规则。`)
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

  function checked<T>(request: GoalToolRequest, phase: GoalFileDecision['phase'], run: (file: OpenFile, allow: () => void, once: boolean) => T,
    options: {retain?: boolean; allowOnce?: boolean; readOnly?: boolean} = {}): T {
    const ids: string[] = []
    const audit = (decision: GoalFileDecision['decision']) => o.audit?.({tool:request.tool,path:request.path,phase,rules:ids,decision})
    try {
      if (!o.live()) throw new GoalBlocked('stopped','开工条件变了。这一步已停。')
      const {tool,path,content} = request
      if ((tool !== 'Read' && (tool !== 'Write' || options.readOnly)) || typeof path !== 'string') {
        throw new GoalBlocked('decision',`等你定。请在前台处理这个动作：${tool.slice(0,80)}。`)
      }
      if (tool === 'Write' && (typeof content !== 'string' || !content.length || unsupportedText.test(content) || Buffer.byteLength(content) > MAX_FILE)) {
        throw new GoalBlocked('decision','这次写入需要你在前台处理。')
      }
      const file = openFile(path,tool === 'Write')
      let retained = false
      try {
        const once = authorize(request,phase,file.full,ids,options.allowOnce)
        const result = run(file,()=>audit('allow'),once)
        retained = options.retain ?? false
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

  function bindRead(request: GoalToolRequest, phase: 'preflight' | 'access' | 'snapshot', allowOnce = false): BoundGoalRead {
    const access = phase === 'snapshot' ? 'snapshot' : 'access'
    return checked(request,phase,(file,allow,once) => {
      const {content,hash} = fileText(file.fd)
      const path = relative(root,file.full).split(sep).join('/')
      if (once) {
        recheck(request,access,file,hash,true)
        rejectFileCredential(content)
        if (!o.live()) throw changed()
        const read = {path,identity:JSON.stringify([...file.chain.map(identity),identity(file.stat),
          String(file.stat.mtimeNs),String(file.stat.ctimeNs),hash])}
        if (!o.consumeRead?.(read)) throw new GoalBlocked('decision',`可以只读一次 ${path} 吗？`,read)
      }
      allow()
      let disclosed = false
      return {
        path,identity:identity(file.stat),content,once,
        recheck() {
          if (once && disclosed) throw changed()
          checked(request,access,(fresh,audited) => {
            verify(file,fresh,hash)
            audited()
          },{allowOnce:once})
          // Re-open after audit. Disclose only the bytes bound by the first read.
          recheck(request,access,file,hash,once)
          if (!o.live()) throw changed()
          disclosed = true
        },
      }
    },{allowOnce,readOnly:true})
  }

  function recheck(request: GoalToolRequest, phase: 'access' | 'snapshot', file: OpenFile, hash: string, allowOnce = false) {
    const current = openFile(request.path!,request.tool === 'Write')
    try { authorize(request,phase,current.full,[],allowOnce); verify(file,current,hash) }
    finally { closeSync(current.fd) }
  }

  function commit(requests: GoalToolRequest[], expires: number, live: () => void) {
    if (!requests.length) return
    let writer: ReturnType<typeof lockDirectoryWriter> | undefined
    const pending: {request: GoalToolRequest; file: OpenFile; hash: string; bytes: Buffer}[] = []
    try {
      try {
        verifyRoot()
        writer = lockDirectoryWriter(o.writerDirectory ?? root,rootStat)
      }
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
        },{retain:true})
      }
      for (const {request,file,hash} of pending) {
        checked(request,'access',(fresh,allow) => { verify(file,fresh,hash); allow() })
      }
      for (const {request,file,hash} of pending) recheck(request,'access',file,hash)
      live()
      writer.check()
      verifyRoot()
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
      finally { writer?.release() }
    }
  }

  function bindSnapshot(path: string): BoundGoalRead | undefined {
    try { return bindRead({tool:'Read',path},'snapshot') } catch { return undefined }
  }
  return {
    tool(request: GoalToolRequest, mode?: 'preflight') {
      if (request.tool === 'Write' && !mode) { commit([request],Infinity,()=>{}); return undefined }
      if (request.tool === 'Read') {
        const read = bindRead(request,mode ?? 'access',!mode && !!o.consumeRead)
        if (read.once) read.recheck()
        return mode ? undefined : read.content
      }
      return checked(request,'preflight',(file,allow) => { fileText(file.fd); allow(); return undefined })
    },
    bindRead: (request: GoalToolRequest) => bindRead(request,'preflight',!!o.consumeRead),
    verify: (request: GoalToolRequest) => bindRead(request,'access').content,
    bindSnapshot,
    checkPathAllowed,
    authorizeSnapshot: (path: string) => bindSnapshot(path)?.content,
    commit,
  }
}

export function makeGoalTool(o: Parameters<typeof makeGoalFileAccess>[0]): GoalTool {
  return makeGoalFileAccess(o).tool
}
