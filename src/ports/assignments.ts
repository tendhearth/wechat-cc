/** 「谁来做」:每件活现在由哪个 AI 做、为什么、能换成谁(routes-assignments ↔ wiring/assignments)。桌面和手机同一份。 */
export const ASSIGNMENT_JOBS = ['chat', 'tasks', 'scheduled', 'opinion', 'background'] as const
export type AssignmentJobId = (typeof ASSIGNMENT_JOBS)[number]

export interface AssignmentWho { id: string; name: string; model: string | null }

export interface AssignmentRow {
  id: AssignmentJobId
  /** 主人没选(或选了「自动」)。 */
  auto: boolean
  /** 现在真正在做的那家;null = 现在没人能做。 */
  now: AssignmentWho | null
  /** chosen 主人选的;default 默认的那家;first 自动挑的第一家;instead 本来该是 missing 那家;multi 这条对话是几个 AI 一起答。 */
  why: 'chosen' | 'default' | 'first' | 'instead' | 'multi' | 'none'
  /** 本来该由它做却做不了的那家:off = 主人停用了,missing = 没接上,unavailable = 接着但现在用不了(额度用完等),answering = 它正在聊天,不问自己。 */
  missing?: { id: string; name: string; reason: 'off' | 'missing' | 'unavailable' | 'answering' }
  /** 只有聊天有:这条对话单独选的模型;null = 跟那家默认的。 */
  ownModel?: string | null
  /** 后台整理里,私密材料只走这家。 */
  private?: AssignmentWho
  /** 改了、还没生效:CC 空下来重启之后由它来。null = 之后没人可问。 */
  next?: AssignmentWho | null
  /** 选「自动」会是谁。 */
  automatic: AssignmentWho | null
  options: AssignmentWho[]
}

/** 上面那些「自动」和「默认」靠的两样底:默认的那家,和各家平时用哪个模型。 */
export interface AssignmentBase {
  now: AssignmentWho
  /** 换了默认、CC 还没重启。 */
  next?: AssignmentWho
  options: AssignmentWho[]
  /** own = 主人给这家定的模型(null = 跟这家自己的默认);canClear = 能不能不定。 */
  models: Array<AssignmentWho & { own: string | null; canClear: boolean }>
}

export type AssignmentSetError = 'unknown_provider' | 'no_owner_chat' | 'write_failed'

export interface AssignmentsPort {
  view(): AssignmentRow[]
  base(): AssignmentBase
  /** 换默认的那家:写配置,CC 空下来自己重启一次才生效。 */
  setDefault(provider: string): Promise<AssignmentSetError | null>
  /** provider null = 自动;model 只有聊天认(null = 用那家默认的)。 */
  set(job: AssignmentJobId, provider: string | null, model: string | null): Promise<AssignmentSetError | null>
}
