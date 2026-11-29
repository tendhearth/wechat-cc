/**
 * 「导入记忆 Claude」的素材:只读主人本机 Claude Code 的记忆文件(`~/.claude/projects/<项目>/memory/*.md`),
 * 挑出关于主人本人(type: user 的要点)和主人自己的偏好(type: feedback 里说到主人、又不是代码 / 仓库 / 流水线规矩的),
 * 拆成候选给主人挑。
 * 设计:docs/superpowers/specs/2026-11-12-one-butler-direction.md「翻园丁的笔记本」——只读不改;主人说出来源才读(按来源授权);
 * 第一次就列清单,点头的才进总账。project / reference 两类是干活的上下文,不收。
 *
 * 列过的(不管主人选没选)记一笔,下次只列新的;一轮最多 IMPORT_MAX_ITEMS 条,先列 user,再按文件新旧列 feedback。
 */
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { IMPORT_MAX_ITEMS, screenImportLine, type ImportCandidate } from '../../domain/memory-import'
import { readJsonObject, writeJsonAtomic } from '../../lib/json-file'

export interface ClaudeMemoryBatch {
  items: ImportCandidate[]
  /** 和 items 一一对应:列过就记下的键。 */
  keys: string[]
  /** 像在下指令 / 带链接的,不收(只报条数:原文常带账号、路径这类,不往微信里贴)。 */
  held: string[]
  heldKeys: string[]
  /** 这一轮没列完、下次接着列的条数。 */
  remaining: number
  /** 一共读到几份 user / feedback 记忆文件。 */
  files: number
}

type Kind = 'user' | 'feedback'
interface Front { kind: Kind | null; description: string; body: string }

/** 认两种写法:顶层 `type:` 和 `metadata:` 下缩进的 `type:`。 */
export function parseClaudeMemoryFile(text: string): Front {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text)
  if (!m) return { kind: null, description: '', body: text }
  const head = m[1]!
  const type = /^\s*type:\s*["']?([a-z]+)["']?\s*$/m.exec(head)?.[1]
  let description = /^description:\s*(.*)$/m.exec(head)?.[1]?.trim() ?? ''
  if (/^["'].*["']$/.test(description)) description = description.slice(1, -1).replace(/\\"/g, '"')
  return { kind: type === 'user' || type === 'feedback' ? type : null, description, body: m[2] ?? '' }
}

/** 按内容记(不按文件):同一句话在几个项目里各存了一份,列一次就够。 */
const keyOf = (text: string) => `t:${createHash('sha1').update(text).digest('hex').slice(0, 16)}`
/** feedback 只收说到主人本人的。 */
const ABOUT_OWNER = /(主人|用户|负责人|所有者|\bowner\b|\buser\b)/i
/** 带代码、路径、仓库和流水线细节的是干活的规矩,归项目经验,不进主人记忆(它每轮都进提示词,总共才几千字)。 */
const WORKSHOP = /(`|#\d|\/[\w.-]+\/|\.(ts|js|json|md|sh|xcconfig)\b|\b(CI|PR|git|verify|worktree|daemon|codex exec|launchctl|sandbox|guard|lint|deploy|soak|e2e|repo|commit|merge|xcode|testflight)\b|守卫|沙盒|测试|部署|合入|分支|仓库|整合者|子任务|子代理|报错|超时)/i
export function isPersonalFeedback(description: string): boolean {
  return ABOUT_OWNER.test(description) && !WORKSHOP.test(description)
}
/** 正文里那几行要点(user 类的事实在正文里,description 只是个标题)。去掉 [[链接]] 和 **Why / How to apply** 这类说明行。 */
const bullets = (body: string) => body.split('\n').map(l => l.trim()).filter(l => /^[-*•]\s+/.test(l)).map(l => l.replace(/^[-*•]\s+/, '').replace(/\[\[[^\]]*\]\]/g, '').replace(/[(（]\s*[)）]/g, '').trim())
  .filter(l => l && !/^\*{0,2}(why|how to apply)\b/i.test(l))

export function makeClaudeMemorySource(o: { projectsRoot: string; stateFile: string }) {
  const seen = (): Set<string> => {
    const v = readJsonObject(o.stateFile).offered
    return new Set(Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [])
  }
  return {
    /** limit:这一轮最多拿几条(交给模型挑时拿得多,模型再压到 IMPORT_MAX_ITEMS 以内)。 */
    next(limit: number = IMPORT_MAX_ITEMS): ClaudeMemoryBatch | null {
      if (!existsSync(o.projectsRoot)) return null
      const files: Array<{ kind: Kind; mtime: number; f: Front }> = []
      for (const proj of safeDirs(o.projectsRoot)) {
        const dir = join(o.projectsRoot, proj, 'memory')
        if (!existsSync(dir)) continue
        for (const name of safeFiles(dir)) {
          if (!name.endsWith('.md') || name === 'MEMORY.md') continue
          try {
            const abs = join(dir, name)
            const f = parseClaudeMemoryFile(readFileSync(abs, 'utf8'))
            if (f.kind) files.push({ kind: f.kind, mtime: statSync(abs).mtimeMs, f })
          } catch { /* 读不了的跳过 */ }
        }
      }
      files.sort((a, b) => (a.kind === b.kind ? b.mtime - a.mtime : a.kind === 'user' ? -1 : 1))
      const done = seen()
      const items: ImportCandidate[] = [], keys: string[] = [], held: string[] = [], heldKeys: string[] = []
      const texts = new Set<string>()
      let remaining = 0
      for (const file of files) {
        const lines = file.kind === 'user' ? bullets(file.f.body).filter(l => !WORKSHOP.test(l)) : isPersonalFeedback(file.f.description) ? [file.f.description] : []
        for (const line of lines) {
          const r = screenImportLine(line, file.kind === 'feedback' ? '偏好' : undefined)
          if (!r || texts.has(r.text)) continue
          const key = keyOf(r.text)
          if (done.has(key)) continue
          texts.add(r.text)
          if (r.held) { if (held.length < IMPORT_MAX_ITEMS) { held.push(r.text); heldKeys.push(key) } continue }
          if (items.length >= limit) { remaining++; continue }
          items.push({ section: r.section, text: r.text }); keys.push(key)
        }
      }
      return { items, keys, held, heldKeys, remaining, files: files.length }
    },
    /** 主人回过了(选了、全要或不要):这些下次不再列。 */
    markOffered(keys: readonly string[]) {
      if (!keys.length) return
      const all = seen()
      for (const k of keys) all.add(k)
      writeJsonAtomic(o.stateFile, { offered: [...all] })
    },
  }
}
export type ClaudeMemorySource = ReturnType<typeof makeClaudeMemorySource>

function safeDirs(root: string): string[] {
  try { return readdirSync(root, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name).sort() } catch { return [] }
}
function safeFiles(dir: string): string[] {
  try { return readdirSync(dir, { withFileTypes: true }).filter(e => e.isFile()).map(e => e.name).sort() } catch { return [] }
}
