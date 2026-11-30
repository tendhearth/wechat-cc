// vitest globalSetup:每次测试运行一个专用临时根目录,跑完整个删掉。
//
// 2026-11-30 主人的 Mac 上 $TMPDIR 四天堆了 11 万个目录(Finder 常驻占一个核):仓库里 500 多个测试文件
// 用 mkdtemp(tmpdir()) 建临时目录,只有一部分删;vitest.setup.ts 每个测试文件还建一个空 CODEX_HOME。
// 与其逐处补 rm,在运行开始时把 TMPDIR / TEMP / TMP 指到本次运行的根目录——之后建的 worker 继承这个环境,
// os.tmpdir() 在调用时读环境变量(Node 与 Bun 都是),所以以后新写的测试也自动落在里面;运行结束整棵删掉。
// 上一次崩溃 / 被杀留下的根目录(名字里的 pid 已不在)在下一次运行开始时清掉。
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export const TEST_TMP_PREFIX = 'wcc-vitest-run-'
const VARS = ['TMPDIR', 'TEMP', 'TMP'] as const

const alive = (pid: number) => {
  try { process.kill(pid, 0); return true } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM' }
}

/** 删掉 base 下属于已经不在的进程的运行根目录。返回删掉的个数。 */
export function removeStaleRoots(base: string, isAlive: (pid: number) => boolean = alive): number {
  let removed = 0
  let names: string[] = []
  try { names = readdirSync(base) } catch { return 0 }
  for (const name of names) {
    if (!name.startsWith(TEST_TMP_PREFIX)) continue
    const pid = Number(name.slice(TEST_TMP_PREFIX.length).split('-')[0])
    if (!Number.isInteger(pid) || pid <= 0 || isAlive(pid)) continue
    try { rmSync(join(base, name), { recursive: true, force: true, maxRetries: 3 }); removed++ } catch { /* 下次再清 */ }
  }
  return removed
}

export default function setup() {
  const base = tmpdir()
  removeStaleRoots(base)
  const root = mkdtempSync(join(base, `${TEST_TMP_PREFIX}${process.pid}-`))
  const saved = Object.fromEntries(VARS.map(name => [name, process.env[name]]))
  for (const name of VARS) process.env[name] = root
  return () => {
    for (const name of VARS) {
      const value = saved[name]
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    // Windows 上偶有文件还被占着:删不掉不让整轮测试失败,下一次运行开始时会按 pid 清掉。
    try { rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }) } catch { /* 下次运行清 */ }
  }
}
