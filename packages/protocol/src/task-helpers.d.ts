export type HelperActivity = { id: string; type: string; status: string; label: string; output?: string | undefined; parentId?: string | undefined; agentIds?: string[] | undefined; model?: string | undefined }
export type HelperStep = { createdAt: number; activity?: HelperActivity | undefined }
export type TaskHelper = { id: string; job: string; model: string | null; state: 'running' | 'done' | 'failed' | 'stopped'; now: string | null; said: string | null; startedAt: number; updatedAt: number }
export function touchesHelper(steps: readonly HelperStep[]): boolean
export function taskHelpers(steps: readonly HelperStep[], live?: boolean): TaskHelper[]
