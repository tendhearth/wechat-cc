/**
 * 日志里反复出现的失败:按「标签 + 去掉 id 和数字后的那句话」分组(原来在 cli/self-discover.ts,2026-12-25 搬来)。
 * 两处用:`wechat-cc self discover` 给人 / 规划者找活;daemon 的自查(daemon/health-watch)看有没有连着几天都在出的。
 * 纯函数:不读文件、不联网、不调模型。
 */

export interface DiscoverInput {
  /** channel.log 的内容(老的在前)。 */
  log: string
  now: number
  /** 看最近多少小时(缺省 48)。 */
  hours: number
  /** 至少出现几次才算候选(缺省 3)。 */
  minCount: number
  /** 最后一次部署的时刻(self-soak.ts lastDeployAt)。给了就数「部署后还有几次」。 */
  deployedAt?: number | null
}

export interface Candidate {
  tag: string
  /** 去掉 id / 数字以后的那句话(分组用的键)。 */
  signature: string
  count: number
  firstSeen: string
  lastSeen: string
  /** 最后一次部署之后出现的次数;没给 deployedAt ⇒ 没有这一格。0 = 多半已经修好了(或者那条路这一版还没走到)。 */
  sinceDeploy?: number
  /** 一条例子(截断),给规划者和人看。**抹掉了人**(聊天 id、wxid、十六进制 id、`text=` 后面的正文),数字留着 ——
   *  第 5 步会把候选交给模型(Claude / Codex)当提示词,原样的日志行里有主人和联系人的 id,偶尔还有消息原文。 */
  example: string
}

const TS = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z) \[([^\]]+)\] (.*)$/
// 「失败」的说法。宁可多收几类(排序会把偶发的压下去),别漏掉一类一直在发生的。
// 「returned no answer」「没有新内容」:2026-12-25 补 —— 主脑 17 天 334 次「想满了一个字没答」,原来的词表一次都没认出来。
// 只认「发生了超时」(timed out / 等超时 / 超时了),不认裸的 timeout / 超时:开机时打印配置的那行
// 「披露闸门超时 30000ms」会被当成失败(10-23 真机第一次跑就误报了 20 次)。
const FAILURE = /\b(fail(?:ed|ure)?|error|refused|timed out|denied|gave up|not delivered|unavailable|unreachable|rejected|crash(?:ed)?|no answer|no response)\b|失败|没有新内容|没有拿到响应|被拒|超时了|等超时|已超时/i

/** 抹掉一行里指向人的部分(给模型看之前必须过这一道);数字和措辞留着,不然例子就没用了。 */
export function redact(message: string): string {
  return message
    .replace(/\b[\w.+-]+@im\.wechat\b/g, '<chat>')
    .replace(/\bwxid_\w+/g, '<wxid>')
    .replace(/\b[0-9a-f]{8,}\b/gi, '<id>')
    // 字母和数字混在一起、8 位以上的(联系人 / 群的编号,如 YWW100110221102):10-23 第一次真跑漏过一回。
    .replace(/\b(?=[A-Za-z0-9_]*[A-Za-z])(?=[A-Za-z0-9_]*\d)[A-Za-z0-9_]{8,}\b/g, '<id>')
    .replace(/\b(text|body|content|msg)=.*$/i, '$1=<略>')
}

/**
 * 把一句话里会变的部分抹掉:时间、十六进制 id、wxid、聊天 id、路径里的数字、所有数字。
 * **先过 redact**:签名也会打印出来、也会进模型,别让两套正则各漏各的(整合者评审 #640:`YWW_abc123` 这种带下划线的
 * 编号,下面那条数字正则跨不过 `_`)。
 */
export function signatureOf(message: string): string {
  return redact(message)
    .replace(/\d{4}-\d{2}-\d{2}T[\d:.]+Z/g, '<time>')
    .replace(/\b[\w.+-]+@im\.wechat\b/g, '<chat>')
    .replace(/\bwxid_\w+/g, '<wxid>')
    .replace(/\b[0-9a-f]{8,}\b/gi, '<id>')
    .replace(/\b[A-Za-z]*\d[\w-]*\b/g, m => (/^[A-Za-z]+$/.test(m) ? m : '<n>'))
    .replace(/\{[^{}]*\}/g, '{…}')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 160)
}

export function discover(input: DiscoverInput): Candidate[] {
  const since = input.now - input.hours * 3_600_000
  const groups = new Map<string, Candidate>()
  for (const line of input.log.split('\n')) {
    const m = TS.exec(line)
    if (!m) continue
    const t = Date.parse(m[1]!)
    if (!(t >= since)) continue
    const [, ts, tag, msg] = m as unknown as [string, string, string, string]
    if (!FAILURE.test(msg)) continue
    const signature = signatureOf(msg)
    const key = `${tag}\u0000${signature}`
    const g = groups.get(key)
    const after = input.deployedAt != null && t >= input.deployedAt ? 1 : 0
    if (g) { g.count++; g.lastSeen = ts; if (g.sinceDeploy !== undefined) g.sinceDeploy += after }
    else groups.set(key, { tag, signature, count: 1, firstSeen: ts, lastSeen: ts, example: redact(msg).slice(0, 240), ...(input.deployedAt != null ? { sinceDeploy: after } : {}) })
  }
  return [...groups.values()].filter(c => c.count >= input.minCount).sort((a, b) => b.count - a.count || b.lastSeen.localeCompare(a.lastSeen))
}


const DAY_MS = 86_400_000
export interface RepeatedFailure { tag: string; signature: string; perDay: number[]; lastAt: number }

/** 最近 `days` 个 24 小时里**每一个**都至少出现 minPerDay 次的失败(perDay[0] = 最近一天)。 */
export function repeatedDaily(o: { lines: Iterable<string>; now: number; days: number; minPerDay: number; ignoreTags?: ReadonlySet<string> }): RepeatedFailure[] {
  const groups = new Map<string, RepeatedFailure>()
  for (const line of o.lines) {
    const m = TS.exec(line)
    if (!m) continue
    const [, ts, tag, msg] = m as unknown as [string, string, string, string]
    if (o.ignoreTags?.has(tag) || !FAILURE.test(msg)) continue
    const at = Date.parse(ts)
    const day = Math.floor((o.now - at) / DAY_MS)
    if (!(day >= 0 && day < o.days)) continue
    const signature = signatureOf(msg)
    const key = `${tag}\u0000${signature}`
    let g = groups.get(key)
    if (!g) groups.set(key, g = { tag, signature, perDay: Array.from({ length: o.days }, () => 0), lastAt: 0 })
    g.perDay[day]!++
    g.lastAt = Math.max(g.lastAt, at)
  }
  const total = (g: RepeatedFailure) => g.perDay.reduce((a, b) => a + b, 0)
  return [...groups.values()].filter(g => g.perDay.every(n => n >= o.minPerDay)).sort((a, b) => total(b) - total(a))
}
