// 「谁来做」每一行怎么说(设计稿 docs/superpowers/specs/2026-12-28-who-does-what-design.md)。谁在做、为什么都由后台说,这里只把它写成话。
import type { AssignmentRowT } from '@wechat-cc/protocol/desktop-api'
import type { Lang } from '../i18n'

type Job = AssignmentRowT['id']
type Words = { title: string; hint: string }
const ZH: Record<Job, Words> = {
  chat: { title: '和你聊天', hint: '从下一句开始换，微信和手机里也一样。' },
  tasks: { title: '做新任务', hint: '你没点名时交给它，每件任务还能单独选。' },
  scheduled: { title: '定时任务', hint: '只有 Claude 和 Codex 能做：它们能保证只看不改。' },
  opinion: { title: '问问别的 AI', hint: 'CC 拿不准时，请另一个 AI 说说看法。' },
  background: { title: '后台整理', hint: '整理记忆、写摘要这类小事。' },
}
const EN: Record<Job, Words> = {
  chat: { title: 'Chatting with you', hint: 'Changes from your next message, on WeChat and phone too.' },
  tasks: { title: 'New tasks', hint: 'Used unless you name one. Each task can still pick its own.' },
  scheduled: { title: 'Scheduled jobs', hint: 'Only Claude and Codex can do these: they can be held to read-only.' },
  opinion: { title: 'Asking another AI', hint: 'When CC isn’t sure, it asks another AI what it thinks.' },
  background: { title: 'Background work', hint: 'Small things like tidying memory and writing summaries.' },
}

export const assignmentWords = (job: Job, lang: Lang): Words => (lang === 'zh-Hans' ? ZH : EN)[job]

/** 「Codex · gpt-6.3」;没有模型名就只写是谁。 */
export const whoLine = (w: { name: string; model: string | null }) => w.model ? `${w.name} · ${w.model}` : w.name

/** 那一行下面的一两句:为什么是它、有什么不对劲。 */
export function whyLines(row: AssignmentRowT, lang: Lang): string[] {
  const zh = lang === 'zh-Hans', gone = row.missing
  const lost = gone && (zh ? `${gone.name} ${gone.reason === 'off' ? '停用了' : '没接上'}` : `${gone.name} is ${gone.reason === 'off' ? 'turned off' : 'not connected'}`)
  const why = row.why === 'chosen' ? (zh ? '你选的' : 'Your choice')
    : row.why === 'default' ? (zh ? '自动：默认的 AI' : 'Automatic: your default AI')
    : row.why === 'first' ? (zh ? '自动选的' : 'Chosen automatically')
    : row.why === 'multi' ? (zh ? '现在是几个 AI 一起答' : 'Several AIs are answering together')
    : row.why === 'instead' ? (zh ? `${lost}，所以由 ${row.now!.name} 来做` : `${lost}, so ${row.now!.name} does this`)
    : lost ? (zh ? `${lost}，也没有别家能做` : `${lost}, and nothing else can do this`)
    : row.id === 'opinion' ? (zh ? '没有别的 AI 可问' : 'There is no other AI to ask')
    : zh ? '没有能做的 AI' : 'No AI can do this'
  return [
    why,
    ...(row.private ? [zh ? `私密的内容只交给 ${whoLine(row.private)}` : `Private material only goes to ${whoLine(row.private)}`] : []),
    ...(row.next === undefined ? [] : [row.next
      ? (zh ? `CC 空下来会重启一下，之后换成 ${row.next.name}` : `Switches to ${row.next.name} after CC restarts, once it’s idle`)
      : (zh ? 'CC 空下来会重启一下，之后就没有别的 AI 可问了' : 'After CC restarts there will be no other AI to ask')]),
  ]
}

/** 展开后哪个打着勾:没选过就是「自动」(null);选的那家用不了时,勾还在它身上(选项里没有它就一个都不勾)。 */
export const pickedId = (row: AssignmentRowT): string | null | undefined =>
  row.why === 'multi' ? undefined : row.auto ? null : row.next ? row.next.id : row.why === 'instead' ? row.missing?.id : row.now?.id
