import { decodeJoinBytes, phoneJoinDeviceId, RELAY_ID_RE } from '@wechat-cc/protocol'
import z from 'zod'
import type { SecureStoreLike } from '../net/credentials'
import { accountId } from './client'

export const JOIN_KEY = 'tendhearth.account.phone-join.v1'
const bytes = (length: number) => z.string().refine(value => {
  try { decodeJoinBytes(value, length); return true } catch { return false }
})
const owner = z.object({
  accountId, origin: z.string(), computerId: z.string().regex(RELAY_ID_RE), relayUrl: z.string(), label: z.string().max(128),
})
const pending = owner.extend({
  deviceId: z.string().regex(/^[a-f0-9]{8}$/), deviceToken: z.string().regex(/^d[a-f0-9]{48}$/),
  paired: z.boolean().optional(),
}).refine(p => phoneJoinDeviceId(p.deviceToken) === p.deviceId)
const attempt = owner.extend({
  requestId: bytes(16), requestHash: bytes(32), privateKey: bytes(32), phoneName: z.string(),
  expiresAt: z.number().int().positive(), accepted: z.boolean(), cancelled: z.boolean().optional(),
  replacing: z.boolean().optional(),
})
const journal = z.object({ attempt: attempt.optional(), pending: z.array(pending) })
export type JoinAttempt = z.infer<typeof attempt>
export type PendingJoinDevice = z.infer<typeof pending>
export type JoinJournal = z.infer<typeof journal>

export function makeJoinStorage(secure: SecureStoreLike, options: Record<string, unknown>) {
  return {
    async load(): Promise<JoinJournal> {
      const raw = await secure.getItemAsync(JOIN_KEY, options)
      return raw === null ? { pending: [] } : journal.parse(JSON.parse(raw))
    },
    async save(value: JoinJournal) {
      if (!value.attempt && !value.pending.length) {
        await secure.deleteItemAsync(JOIN_KEY, options)
        return
      }
        const raw = JSON.stringify(value)
      await secure.setItemAsync(JOIN_KEY, raw, options)
      if (await secure.getItemAsync(JOIN_KEY, options) !== raw) throw new Error('join_storage_verify')
    },
  }
}
