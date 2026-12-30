import z from 'zod'

// ── GET / POST /v1/assignments:「谁来做」 ──
const AssignmentWho = z.object({ id: z.string(), name: z.string(), model: z.string().nullable() })
export const AssignmentRow = z.object({
  id: z.enum(['chat', 'tasks', 'scheduled', 'opinion', 'background']),
  auto: z.boolean(),
  now: AssignmentWho.nullable(),
  why: z.enum(['chosen', 'default', 'first', 'instead', 'multi', 'none']),
  missing: z.object({ id: z.string(), name: z.string(), reason: z.enum(['off', 'missing', 'unavailable', 'answering']) }).optional(),
  ownModel: z.string().nullable().optional(),
  private: AssignmentWho.optional(),
  next: AssignmentWho.nullable().optional(),
  automatic: AssignmentWho.nullable(),
  options: z.array(AssignmentWho),
})
export type AssignmentRowT = z.infer<typeof AssignmentRow>
/** 默认的那家 + 各家平时用的模型。可选:老后台不带。 */
export const AssignmentBase = z.object({
  now: AssignmentWho, next: AssignmentWho.optional(), options: z.array(AssignmentWho),
  models: z.array(AssignmentWho.extend({ own: z.string().nullable(), canClear: z.boolean() })),
})
export type AssignmentBaseT = z.infer<typeof AssignmentBase>
export const AssignmentsResponse = z.object({ ok: z.literal(true), rows: z.array(AssignmentRow), base: AssignmentBase.optional() })
export type AssignmentsViewT = Omit<z.infer<typeof AssignmentsResponse>, 'ok'>
