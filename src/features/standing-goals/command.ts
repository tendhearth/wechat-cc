import { createHash, randomUUID } from 'node:crypto'
import type { StandingGoal, StandingGoalDefinition } from '@wechat-cc/protocol'
import type { WechatCommand } from '../../daemon/commands/registry'
import type { GoalService } from './service'
import { GoalError, goalDefinition } from './store'

const actions = {停: 'pause', 继续: 'resume', 结束: 'end'} as const
const words: Record<StandingGoal['state'], string> = {queued:'排队中',running:'在做',paused:'已暂停',decision:'等你定',review:'可以看了',achieved:'已达成',ended:'已结束'}

export function makeGoalCommand(service: GoalService, reply: (chatId: string, text: string) => Promise<unknown>): WechatCommand {
  type Draft = {code: string; original: string; projectId: string; project: string; definition: StandingGoalDefinition; expires: number; goal?: StandingGoal}
  let pending: {owner: string; draft: Draft} | undefined
  const draft = (owner: string, data: Omit<Draft, 'code'|'expires'>) => {
    const next = { ...data, code: randomUUID().slice(0, 8), expires: service.now() + 30 * 60_000 }
    pending = {owner, draft: next}
    return next
  }
  const show = (d: Draft) => [
    d.goal ? `修改目标 ${d.goal.id}` : '请确认要交给 CC 的目标。',
    `标题　${d.definition.title}`, `我理解的是　${d.definition.understanding}`,
    `完成条件　${d.definition.conditions.join('；') || (d.definition.checkCommand ? '检查通过' : '请填一条能判断是否做完的条件')}`,
    ...(d.definition.checkCommand ? [`检查命令　${d.definition.checkCommand}`] : []),
    `截止　${d.definition.deadline ? new Date(d.definition.deadline).toLocaleString('zh-CN') : '不限'}`,
    `预算　每天 ${d.definition.roundsPerDay} 轮，每轮最多 5 分钟`, `范围　${d.project} / ${d.definition.scope}`,
    `可回「目标 改草稿 理解 <内容>」。也可改标题、条件、截止、预算、范围、检查。`,
    `确认时回「目标 确认 ${d.code}」。`,
  ].join('\n')
  async function handle(owner: string, text: string, requestId: string) {
    const arg = text.trim().slice('目标'.length).trim()
    if (!arg || arg === '历史') {
      const {goals, nextCursor} = service.list(owner)
      return goals.length ? goals.map(g => `${g.id}　${g.definition.title} · ${g.reason ?? words[g.state]}`).join('\n') + (nextCursor ? `\n更多：目标 历史 ${nextCursor}` : '') : (service.enabled() ? '还没有目标。可以发「目标 <一句话>」。' : '还没有目标记录。')
    }
    const page = /^(?:列表|历史) (\d+)$/.exec(arg)
    if (page) {
      const {goals, nextCursor} = service.list(owner, {after: Number(page[1])})
      return goals.map(g => `${g.id}　${g.definition.title} · ${g.reason ?? words[g.state]}`).join('\n') + (nextCursor ? `\n更多：目标 历史 ${nextCursor}` : '') || '没有更多目标了。'
    }
    const view = /^查看 (\d+)$/.exec(arg)
    if (view) {
      const g = service.present(service.store.get(owner, Number(view[1])))
      const check = g.checkProposal
      return [
        `目标 ${g.id} · ${g.definition.title}`, g.reason ?? words[g.state],
        ...(g.definition.checkCommand ? [`检查命令　${g.definition.checkCommand}`] : []),
        ...(check && service.enabled() ? [
          ...check.files.map(file => `${file.path}　${file.sha256}`), `输入 SHA-256　${check.inputSha256}`, `Bun SHA-256　${check.runtimeSha256}`,
          `同意后回「目标 确认检查 ${g.id} ${check.fingerprint}」。检查没过时，后续轮次会收到退出状态。`,
        ] : []),
      ].join('\n')
    }
    const check = /^(检查|确认检查) (\d+)(?: ([a-f0-9]{64}))?$/.exec(arg)
    if (check) {
      const g = service.store.get(owner, Number(check[2]))
      const approval = check[1] === '确认检查'
      const updated = service.store.operationReceipt(owner,g.id,requestId) ?? service.control(owner,
        {id:g.id,expectedVersion:g.version,requestId,fingerprint:check[3]}, approval ? 'approve-check' : 'check')
      return `目标 ${g.id} · ${updated.reason ?? words[updated.state]}`
    }
    const reconcile = /^核对\s+(\d+)(?:\s+([a-f0-9-]+)\s+已退出)?$/.exec(arg)
    if (reconcile) {
      const g = service.present(service.store.get(owner, Number(reconcile[1])))
      if (reconcile[2]) {
        const updated = service.store.operationReceipt(owner,g.id,requestId) ?? service.control(owner, {id:g.id, expectedVersion:g.version, requestId, roundRequestId:reconcile[2], writerExited:true}, 'reconcile')
        return `目标 ${g.id} · ${updated.reason}`
      }
      if (!g.reconcileRequestId) return '没有待核对的回执。'
      return `请核对这轮的请求 ${g.reconcileRequestId}。确认写者已经退出后，回「目标 核对 ${g.id} ${g.reconcileRequestId} 已退出」。`
    }
    const current = pending?.owner === owner && pending.draft.expires > service.now() ? pending.draft : undefined
    const confirm = /^确认 ([a-f0-9]{8})$/.exec(arg)
    if (confirm) {
      if (!current || current.code !== confirm[1]) return '这份草稿已过期或已确认。可以发「目标」查看。'
      if (!current.definition.conditions.length && !current.definition.checkCommand) return '请先回「目标 改草稿 条件 <怎样算做完>」。'
      const g = current.goal
        ? service.update(owner, {id: current.goal.id, expectedVersion: current.goal.version, requestId: current.code, patch: {...current.definition,checkCommand:current.definition.checkCommand ?? null}})
        : service.create(owner, 'wechat', {...current, requestId: current.code})
      pending = undefined
      return `目标 ${g.id} 已${current.goal ? '保存' : '登记'}。\n${g.reason ?? words[g.state]}`
    }
    const edit = /^改草稿 (标题|理解|条件|截止|预算|范围|检查)\s+(.+)$/s.exec(arg)
    if (edit) {
      if (!current) return '请先交代目标，或发「目标 改 <编号>」。'
      const value = edit[2]!.trim()
      const patch = ({标题:{title:value}, 理解:{understanding:value}, 条件:{conditions:value.split(/[；\n]/).filter(Boolean)},
        截止:{deadline:value === '不限' ? null : Date.parse(value)}, 预算:{roundsPerDay:Number(value)}, 范围:{scope:value}, 检查:{checkCommand:value === '无' ? null : value}})[edit[1]!]
      if (edit[1] === '截止' && value !== '不限' && !/(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return '截止请带时区，例如 2026-12-04T18:00:00-08:00。也可以填「不限」。'
      const next = {...current.definition, ...patch}
      const validated = goalDefinition({...next, conditions: next.conditions.length ? next.conditions : ['待填写']})
      return show(draft(owner, {...current, definition: {...validated, conditions: next.conditions.length ? validated.conditions : []}}))
    }
    const control = /^(停|继续|改|结束)\s+(\d+)$/.exec(arg)
    if (control) {
      const g = service.store.get(owner, Number(control[2]))
      if (control[1] === '改') {
        const project = service.projects().find(p => p.id === g.projectId)
        return show(draft(owner, {goal:g, original:g.original, projectId:g.projectId, project:project?.name ?? g.projectId, definition:g.definition}))
      }
      const changed = service.control(owner, {id:g.id, expectedVersion:g.version, requestId}, actions[control[1] as keyof typeof actions])
      return `目标 ${g.id} · ${words[changed.state]}${changed.reason ? `\n${changed.reason}` : ''}`
    }
    if (/^(确认|检查|确认检查|改草稿|列表|停|继续|改|结束)(\s|$)/.test(arg)) return '可以发「目标 停 / 继续 / 改 / 检查 / 结束 <编号>」。'
    if (!service.enabled()) return '后台目标目前关着。可以发「目标」查看已有记录。'
    if (arg.length > 4000) return '请用一句话交代目标。'
    return show(draft(owner, service.draft(arg)))
  }
  return {
    id: 'standing-goals',
    probe: msg => {
      const text = msg.text.trim()
      return msg.wechatChatType === 'direct' && msg.chatId === service.owner() && /^目标(?:\s|$)/.test(text)
        && (service.enabled() || /^目标\s+(?:历史(?: \d+)?|查看 \d+|核对 \d+(?: [a-f0-9-]+ 已退出)?)$/.test(text))
    },
    async handle(msg, turn) {
      if (!this.probe(msg) || turn?.origin !== undefined) return false
      const requestId = createHash('sha256').update(JSON.stringify([msg.accountId, msg.msgId ?? msg.createTimeMs, msg.text])).digest('hex')
      let answer: string
      try { answer = await handle(msg.chatId, msg.text, requestId) }
      catch (error) {
        if (!(error instanceof GoalError)) throw error
        answer = error.code === 'goal_version_conflict' ? '目标已经变了。请重新打开它再改。' :
          error.code === 'goal_decision_stale' ? '检查确认已过期。请重新查看目标。' :
          error.code === 'goal_state_conflict' ? '这件目标目前不能这样操作。请先查看状态。' :
          error.code === 'goal_project_required' ? (msg.text.trim().slice('目标'.length).trim().startsWith('[')
            ? '请核对项目名，再发「目标 [项目名] <一句话>」。' : '要在哪个项目做？请发「目标 [项目名] <一句话>」。') :
          error.code === 'goal_not_found' ? '没找到这个目标。' : '请核对项目、完成条件和预算，再试一次。'
      }
      await reply(msg.chatId, answer)
      return true
    },
  }
}
