export type GoalDeadlineOptionId = 'none' | 'tonight' | 'tomorrow' | 'friday' | 'monday'
type GoalDeadlineOption = Readonly<{ id: GoalDeadlineOptionId; zh: string; en: string }>

export const goalDeadlineOptions: readonly GoalDeadlineOption[]
export const goalDeadlineHint: { zh: string; en: string }
export function availableGoalDeadlineOptions(now: number, timeZone: string): GoalDeadlineOption[]
/** Returns null for 'none' and for 'tonight' at or after 21:00 in timeZone. */
export function resolveGoalDeadline(option: GoalDeadlineOptionId, now: number, timeZone: string): number | null
export function formatGoalDeadline(deadline: number | null, timeZone: string, zh: boolean): string
