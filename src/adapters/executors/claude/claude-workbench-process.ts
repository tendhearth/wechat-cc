import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import type { Options, SpawnOptions } from '@anthropic-ai/claude-agent-sdk'
import { workbenchSubprocessEnv } from '../subprocess-env'
import { makeProcessTreeFreezer, readProcessTable } from '../../../lib/process-tree-freeze'

const remaining = (deadline: number) => {
  const value = deadline - Date.now()
  if (value <= 0) throw new Error('claude_runtime_close_deadline')
  return value
}
const alive = (target: number): boolean => {
  try { process.kill(target, 0); return true }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false; throw error }
}
const signal = (group: number, value: NodeJS.Signals) => {
  try { process.kill(-group, value) }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error }
}

/** Claude's Bash children can own separate groups. Capture only descendants of
 * the public spawn-hook process, then verify every captured group has exited.
 * Freezing each owned group bounds new descendants while taking the snapshot.
 * Missing ancestry or an already-lost process cannot prove cleanup and rejects. */
export function ownClaudeWorkbenchProcess(stderr: Options['stderr'], env?: Options['env']) {
  let child: ChildProcessWithoutNullStreams | undefined, exited = false, closing = false, terminated = false
  // 扫描做完了才算知道全部进程组(2026-10-10):根进程先没了、冻住后被停、扫描中途报错 ⇒ 不完整。
  let scanned = false, freezeIncomplete = false
  let termination: Promise<void> | undefined
  const groups = new Set<number>(), pids = new Set<number>()
  // 网络守护「暂停在跑的任务」(2026-10-03):冻住 / 放开整棵树。冻住期间要停 ⇒ terminate 直接
  // SIGKILL 冻住的那些组(绝不先放开),close 不再要求进程还活着。
  const freezer = makeProcessTreeFreezer(() => (child && !exited && !closing ? child.pid : undefined))
  function terminate() {
    if (termination || !freezer.frozen) return termination
    terminated = true
    termination = freezer.kill().then(complete => { freezeIncomplete = !complete })
    return termination
  }
  return {
    async freeze(): Promise<boolean> { return !closing && !terminated && !!child?.pid && !exited && freezer.freeze() },
    thaw(): void { if (!terminated) freezer.thaw() },
    /**
     * 起过的全部进程组(含子进程自己 setsid 出去的,见 prepareClose 的扫描)。这是「没确认退出」的退出证据:
     * 「组全没了」会放开文件夹,所以扫描没做完时一个都不交(= 没有证据,等主人确认),不交半份。
     */
    groups(): number[] { return scanned ? [...groups] : [] },
    terminate,
    spawn(options: SpawnOptions) {
      if (closing || child) throw new Error('claude_runtime_closed_or_duplicate_spawn')
      child = spawn(options.command, options.args, { cwd: options.cwd, env: workbenchSubprocessEnv(options.env ?? {},env), stdio: ['pipe', 'pipe', 'pipe'], detached: true, windowsHide: true, signal: options.signal })
      if (child.pid) { groups.add(child.pid); pids.add(child.pid) }
      child.on('exit', () => { exited = true })
      child.on('error', () => { if (!child?.pid) exited = true })
      child.stderr.on('data', chunk => stderr?.(String(chunk)))
      return child
    },
    async prepareClose(deadline: number) {
      closing = true
      if (!child) return
      // 冻住时已经整棵杀掉:没有什么要再冻、也不再要求它活着(close 下面照样等它们全退)。
      await terminate()
      if (freezeIncomplete) throw new Error('claude_runtime_process_table_unavailable')
      if (terminated) return
      const pid = child.pid
      if (!pid || exited || !alive(pid)) throw new Error('claude_runtime_process_ownership_lost')
      signal(pid, 'SIGSTOP')
      for (let pass = 0; pass < 10; pass++) {
        const rows = await readProcessTable(remaining(deadline))
        if (!rows) throw new Error('claude_runtime_process_table_unavailable')
        remaining(deadline)
        const owned = new Set<number>([pid])
        if (!rows.some(row => row.pid === pid && row.group === pid)) throw new Error('claude_runtime_process_ownership_lost')
        let changed = true
        while (changed) {
          remaining(deadline)
          changed = false
          for (const row of rows) if (owned.has(row.parent) && !owned.has(row.pid)) { owned.add(row.pid); changed = true }
          if (owned.size > 1024) throw new Error('claude_runtime_descendant_limit')
        }
        let added = false
        for (const row of rows) if (owned.has(row.pid)) {
          if (!groups.has(row.group)) {
            if (!owned.has(row.group)) throw new Error('claude_runtime_descendant_group_unowned')
            groups.add(row.group); signal(row.group, 'SIGSTOP'); added = true
          }
          if (!pids.has(row.pid)) { pids.add(row.pid); added = true }
        }
        if (!added) { scanned = true; return }
      }
      throw new Error('claude_runtime_descendants_not_frozen')
    },
    async close(deadline: number) {
      closing = true
      if (!child) return
      child.stdin.end()
      // Never resume a frozen descendant: a TERM handler could fork a fresh
      // detached group after the ownership snapshot and escape verification.
      if (terminated) {
        // 冻住时已经整棵 SIGKILL 过(登记在 freezer 里,含根组);这里只等它们全退。
        // 不走下面那条:僵尸组上 kill(-组) 在 macOS 报 EPERM,严格版 signal / alive 会把它当成错误。
        await termination
        while (!exited || freezer.alive()) {
          if (Date.now() >= deadline) throw new Error('claude_runtime_process_not_exited')
          await new Promise<void>(resolve => setTimeout(resolve, 15))
        }
        return
      }
      for (const group of groups) signal(group, 'SIGKILL')
      while (!exited || [...groups].some(group => alive(-group)) || [...pids].some(pid => alive(pid))) {
        if (Date.now() >= deadline) {
          for (const group of groups) signal(group, 'SIGKILL')
          throw new Error('claude_runtime_process_not_exited')
        }
        await new Promise<void>(resolve => setTimeout(resolve, 15))
      }
    },
  }
}
