/**
 * 跨电脑认同一个项目(设计稿 2026-12-17-one-cc-many-computers-design.md §10 第 1 步)。
 * 有远端仓库的按 host/owner/repo 认;没有的只在那一台里认。
 * 别的电脑上的项目在家里用一个虚拟路径表示:只当名字用,磁盘上不存在,谁拿去打开都只会得到「没有」。
 */
export interface ProjectRef {
  /** normalizeRemote 的结果。 */
  repo?: string | undefined
  folder: string
  /** 没有远端仓库时,在那一台里区分两个同名文件夹。 */
  folderId?: string | undefined
}

const ROOT = '/.cc-computers'
// 进路径的每一段:不许有分隔符、控制字符,也不许是 . 和 ..
const segment = (s: string) => s.length > 0 && s.length <= 200 && s !== '.' && s !== '..' && !/[\\/\u0000-\u001f\u007f]/.test(s)

/** Git 远端地址 → `host/owner/repo`(小写);本机路径、认不出的 ⇒ null。账号、密码、端口都不留。 */
export function normalizeRemote(url: string): string | null {
  const raw = url.trim()
  let host: string, path: string
  const full = /^(?:ssh|git|https?|git\+ssh):\/\/(?:[^@/]*@)?(\[[^\]]+\]|[^:/]+)(?::\d*)?\/(.+)$/i.exec(raw)
  if (full) [host, path] = [full[1]!, full[2]!]
  else {
    if (raw.includes('://')) return null
    const scp = /^(?:[^@/\\:]+@)?([^:/\\]+):(?!\/\/)(.+)$/.exec(raw)
    // 一个字母的「主机」是 Windows 盘符
    if (!scp || scp[1]!.length < 2) return null
    ;[host, path] = [scp[1]!, scp[2]!]
  }
  const parts = path.replace(/[?#].*$/, '').split('/').filter(Boolean)
  if (!parts.length) return null
  parts.push(parts.pop()!.replace(/\.git$/i, ''))
  const all = [host, ...parts].map(s => s.toLowerCase())
  return all.length <= 8 && all.every(segment) ? all.join('/') : null
}

const clean = (s: string, fallback: string) => {
  const t = s.replace(/[\\/\u0000-\u001f\u007f]/g, '').trim().slice(0, 100)
  return segment(t) ? t : fallback
}

export function virtualProjectPath(ref: ProjectRef, handId: string): string {
  // 报文里的 repo 不可信:只有原样就是规范写法的才认
  const repo = ref.repo && ref.repo.split('/').length >= 2 && normalizeRemote(`https://${ref.repo}`) === ref.repo ? ref.repo : null
  if (repo) return `${ROOT}/repo/${repo}`
  return `${ROOT}/at/${clean(handId, 'computer')}/${clean(ref.folderId ?? '', '-')}/${clean(ref.folder, 'project')}`
}

export function parseVirtualProject(path: string): { repo?: string; name: string } | null {
  if (!path.startsWith(`${ROOT}/`)) return null
  const [kind, ...rest] = path.slice(ROOT.length + 1).split('/')
  const name = rest.at(-1)
  if (!name) return null
  if (kind === 'repo' && rest.length >= 2) return { repo: rest.join('/'), name }
  return kind === 'at' && rest.length === 3 ? { name } : null
}

/** 虚拟路径当成一个项目身份(给按名字 / 仓库认话题用,形状同 project-memory 的 ProjectIdentity);不是虚拟路径 ⇒ null。 */
export function virtualIdentity(root: string): { key: string; roots: string[]; names: string[]; repo?: string } | null {
  const parsed = parseVirtualProject(root)
  if (!parsed) return null
  return { key: `virtual:${root}`, roots: [root], names: [parsed.name], ...(parsed.repo ? { repo: parsed.repo } : {}) }
}

/** .git/config 的内容 → origin 的地址。 */
export function originUrl(config: string): string | null {
  const section = config.match(/^\s*\[remote\s+"origin"\]\s*$([\s\S]*?)(?=^\s*\[|$(?![\s\S]))/m)?.[1]
  return section?.match(/^\s*url\s*=\s*(.+?)\s*$/m)?.[1]?.replace(/^"|"$/g, '') ?? null
}
