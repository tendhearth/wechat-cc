import type { MatterHelperT } from '@wechat-cc/protocol'
import type { CliHelperT } from '@wechat-cc/protocol/desktop-api'
import type { Lang } from '../i18n'

/** 画得出来的一行:终端会话的,或 CC 自己任务里的(那边还分得出没做成)。 */
export type HelperRow = Omit<CliHelperT, 'state'> & { state: MatterHelperT['state'] }
export const matterHelperRows = (helpers: readonly MatterHelperT[] | undefined): HelperRow[] =>
  (helpers ?? []).map(({ said: _said, now, ...h }) => ({ ...h, kind: null, parent: null, now: now ? { text: now } : null }))

/** 一行总说:几个小助手、几个还在做。 */
export function helpersLine(rows: readonly HelperRow[], lang: Lang): string {
  const busy = rows.filter(r => r.state === 'running').length
  if (lang === 'zh-Hans') return `${rows.length} 个小助手 · ${busy ? `${busy} 个在做` : '都停下了'}`
  return `${rows.length} helper${rows.length === 1 ? '' : 's'} · ${busy ? `${busy} working` : 'none working'}`
}

/** 还在做的在前,其余新的在前。 */
export const helpersInOrder = (rows: readonly HelperRow[]): HelperRow[] =>
  [...rows].sort((a, b) => Number(b.state === 'running') - Number(a.state === 'running') || (b.startedAt ?? 0) - (a.startedAt ?? 0))

/** claude-opus-5-6 ⇒ Opus 5.6;认不出的照原样。 */
export function modelName(id: string | null): string | null {
  const m = id && /^(?:claude-)?(opus|sonnet|haiku|fable)(?:-(\d+)(?:-(\d{1,2}))?)?(?:-\d{8})?$/.exec(id)
  return m ? `${m[1]![0]!.toUpperCase()}${m[1]!.slice(1)}${m[2] ? ` ${m[2]}${m[3] ? `.${m[3]}` : ''}` : ''}` : id
}

/** 名字下面那一行:模型 · 此刻在做什么 / 做完了 / 停了。 */
export function helperStatus(h: HelperRow, lang: Lang): string {
  const zh = lang === 'zh-Hans'
  const state = h.state === 'done' ? (zh ? '做完了' : 'Done') : h.state === 'failed' ? (zh ? '没做成' : 'Failed') : h.state === 'stopped' ? (zh ? '停了，没说做完' : 'Stopped before finishing')
    : zh ? h.now?.text ?? '正在做' : h.now?.target ? `Working on ${h.now.target}` : 'Working'
  return [modelName(h.model), state].filter(Boolean).join(' · ')
}
export const helperJob = (h: HelperRow, lang: Lang) => h.job || (lang === 'zh-Hans' ? '没写是什么活' : 'No description')
