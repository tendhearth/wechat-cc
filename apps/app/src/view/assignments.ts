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

/** 最下面两行:上面的「自动」先想到谁,和各家平时用哪个模型。 */
export const baseWords = (lang: Lang, here = false) => lang === 'zh-Hans' ? {
  defaultTitle: '默认的 AI', defaultHint: `${here ? '家里派到这台、没点名的活交给它' : '上面选「自动」的活先想到它'}。换了以后，CC 空下来会重启一下。`,
  waiting: (now: string) => `CC 空下来会重启一下，在那之前还是 ${now}`,
  modelsTitle: '各家用的模型', modelsHint: '没单独挑模型的活都用这里的。', own: '跟随它自己的默认', typed: '列不出模型，写下模型名，按回车保存',
} : {
  defaultTitle: 'Default AI', defaultHint: `${here ? 'Work sent here from home goes to this one unless it names another' : 'Jobs set to Automatic try this one first'}. CC restarts once it’s idle to switch.`,
  waiting: (now: string) => `CC restarts once it’s idle. Until then it’s still ${now}`,
  modelsTitle: 'Model for each AI', modelsHint: 'Used by every job that doesn’t pick its own model.', own: 'Its own default', typed: 'Can’t list models. Type a model name and press return',
}

/** 「Codex · gpt-6.3」;没有模型名就只写是谁。 */
export const whoLine = (w: { name: string; model: string | null }) => w.model ? `${w.name} · ${w.model}` : w.name

/** 那一行下面的一两句:为什么是它、有什么不对劲。 */
export function whyLines(row: AssignmentRowT, lang: Lang): string[] {
  const zh = lang === 'zh-Hans', gone = row.missing
  const lost = gone && (zh ? `${gone.name} ${{ off: '停用了', missing: '没接上', unavailable: '现在用不了', answering: '正在和你聊天' }[gone.reason]}` : `${gone.name} is ${{ off: 'turned off', missing: 'not connected', unavailable: 'unavailable right now', answering: 'the one chatting with you' }[gone.reason]}`)
  const why = row.why === 'chosen' ? (zh ? '你选的' : 'Your choice')
    : row.why === 'default' ? (zh ? '自动：默认的 AI' : 'Automatic: your default AI')
    : row.why === 'first' ? (zh ? '自动选的' : 'Chosen automatically')
    : row.why === 'multi' ? (zh ? '现在是几个 AI 一起答' : 'Several AIs are answering together')
    : row.why === 'instead' ? (zh ? `${lost}，所以由 ${row.now!.name} 来做` : `${lost}, so ${row.now!.name} does this`)
    : lost && row.options.length ? (zh ? `${lost}，换一家就能做` : `${lost}. Pick another one`)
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

/** 能选哪几家。聊天的「自动」就是默认的那家,不再把它单列一遍(点了也只会回到「自动」)。 */
export const choices = (row: AssignmentRowT) => row.id === 'chat' ? row.options.filter(o => o.id !== row.automatic?.id) : row.options
