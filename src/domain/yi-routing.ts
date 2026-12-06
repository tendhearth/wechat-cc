/**
 * 乙 v3 routing — pure choice of (hand, seat) for a task.
 *
 * A *hand* is a machine connected to the brain; a *seat* is one credentialed
 * agent login on that hand (a claude / codex account, egressing from that
 * machine's IP). Rules:
 *  - only `connected === true` hands are candidates (a reconnecting hand is
 *    not dispatchable until it is back);
 *  - every `requiredCapabilities` entry must be in the hand's capabilities;
 *  - **egress pinning**: `pinnedSeatId` matches only the hand that owns that
 *    seat. If that hand is offline, or the seat is cooling down / excluded ⇒
 *    null. A pinned credential is NEVER migrated to another hand / egress
 *    (that is how accounts get flagged);
 *  - otherwise prefer a healthy (not cooled-down, not excluded) seat for
 *    `preferredProvider`; unless `strictProvider`, fall back to any healthy
 *    seat, then to a hand that declares no seats (its local default agent).
 * Deterministic: first match in hand order, then seat order.
 */
import { classifyYiErrorReason, type YiHandDescriptor } from './yi-protocol'

export interface YiRouteRequest {
  requiredCapabilities?: string[]
  preferredProvider?: string
  /** With `preferredProvider`: never fall back to another provider / a seatless hand. */
  strictProvider?: boolean
  pinnedSeatId?: string
  excludeSeatIds?: string[]
}

export type YiHandCandidate = YiHandDescriptor & { connected: boolean; reconnecting?: boolean }

/** seatId → cooldownUntilMs (epoch ms). */
export type SeatCooldownMap = ReadonlyMap<string, number>

export interface YiRouteChoice { handId: string; seatId?: string; provider?: string }

export interface YiRouteOpts { nowMs?: number; cooldowns?: SeatCooldownMap }

/**
 * Failure reasons that are about the *seat* (credential / quota / capacity), not the task — worth trying another
 * seat. Accepts a bare kind (`'rate_limited'`) as well as a real-shaped reason (`'rate_limited: HTTP 429 …'`,
 * `'unknown_peer: codex …'`); see classifyYiErrorReason.
 */
export function isSeatFailoverReason(reason?: string): boolean {
  return classifyYiErrorReason(reason) !== undefined
}

export function isSeatCoolingDown(seatId: string, nowMs: number, cooldowns?: SeatCooldownMap): boolean {
  const until = cooldowns?.get(seatId)
  return typeof until === 'number' && until > nowMs
}

export function selectHandAndSeat(
  hands: readonly YiHandCandidate[],
  req: YiRouteRequest,
  opts: YiRouteOpts = {},
): YiRouteChoice | null {
  const nowMs = opts.nowMs ?? 0
  const excluded = new Set(req.excludeSeatIds ?? [])
  const required = req.requiredCapabilities ?? []
  const candidates = hands.filter((h) => h.connected === true && required.every((c) => h.capabilities.includes(c)))
  const healthy = (seatId: string) => !excluded.has(seatId) && !isSeatCoolingDown(seatId, nowMs, opts.cooldowns)

  if (req.pinnedSeatId !== undefined) {
    const pinned = req.pinnedSeatId
    // Only the owning hand may serve it: if the owner is not a live candidate
    // the loop finds nothing and we return null — never another hand's egress.
    for (const h of candidates) {
      const seat = h.seats?.find((s) => s.seatId === pinned)
      if (!seat) continue
      if (!healthy(seat.seatId)) return null
      if (req.strictProvider && req.preferredProvider !== undefined && seat.provider !== req.preferredProvider) return null
      return { handId: h.handId, seatId: seat.seatId, provider: seat.provider }
    }
    return null
  }

  const hasSeats = (h: YiHandCandidate) => (h.seats?.length ?? 0) > 0

  if (req.preferredProvider !== undefined) {
    for (const h of candidates) {
      const seat = h.seats?.find((s) => s.provider === req.preferredProvider && healthy(s.seatId))
      if (seat) return { handId: h.handId, seatId: seat.seatId, provider: seat.provider }
    }
    if (req.strictProvider) return null
    for (const h of candidates) {
      const seat = h.seats?.find((s) => healthy(s.seatId))
      if (seat) return { handId: h.handId, seatId: seat.seatId, provider: seat.provider }
    }
    const seatless = candidates.find((h) => !hasSeats(h))
    return seatless ? { handId: seatless.handId } : null
  }

  for (const h of candidates) {
    if (!hasSeats(h)) return { handId: h.handId }
    const seat = h.seats!.find((s) => healthy(s.seatId))
    if (seat) return { handId: h.handId, seatId: seat.seatId, provider: seat.provider }
  }
  return null
}
