/**
 * self-discover.ts —— `wechat-cc self discover`:从真机日志里找「反复出现的失败」,排成候选任务。
 *
 * CC 自己跑开发设计稿 §4.8「发掘任务」的第一个来源(真机信号)。主人 10-23:「不能按照预算来,而是发掘高价值任务」。
 * 这两天两路会话找活,大半就是读日志看哪类失败一直在发生(agy 两天几百次地区被拒、微信 errcode=-2 一百多次)。
 * 这里把这件事做成确定的代码:按「标签 + 去掉 id 和数字后的那句话」分组、数次数、记首次 / 最近,次数多的排前面。
 * 判断「这条值不值得修、怎么修」是规划者(模型)的事;这一层只负责把证据摆出来,不猜原因。
 *
 * 只读:只读本机日志,不联网、不调模型。
 */

import type { Candidate } from '../domain/repeated-failures'
export { discover, redact, signatureOf, type Candidate, type DiscoverInput } from '../domain/repeated-failures'

export function formatDiscover(cands: Candidate[], hours: number): string {
  if (!cands.length) return `最近 ${hours} 小时日志里没有反复出现的失败。`
  const out = [`最近 ${hours} 小时反复出现的失败(${cands.length} 类,次数多的在前):`]
  for (const c of cands.slice(0, 20)) {
    const after = c.sinceDeploy === undefined ? '' : `(部署后 ${c.sinceDeploy})`
    out.push(`  ${String(c.count).padStart(4)} 次${after}  [${c.tag}] ${c.signature}`)
    out.push(`         ${c.firstSeen.slice(5, 16)} → ${c.lastSeen.slice(5, 16)}  例:${c.example.slice(0, 120)}`)
  }
  return out.join('\n')
}
