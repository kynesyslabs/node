import { SendRateLimiter } from "@/features/l2ps-messaging/sendRateLimiter"
import type { PoolLane } from "../blockchain/validation/txValidatorPool"

/**
 * Phase-reply signatures each member of a live round may get: a member
 * reports each phase once and retries a few times, so this is far above its
 * need and only bounds a member gone wrong.
 */
export const MEMBER_SIGN_BURST = 32
export const MEMBER_SIGNS_PER_SEC = 8

/**
 * Signatures over answers to senders in no live round: a validator whose view
 * of the committee differs gets its refusal signed, but any key can ask, so
 * these share one small budget, a key gets few of it, and they are signed off
 * the consensus lane.
 */
export const OUTSIDER_SIGN_BURST = 8
export const OUTSIDER_SIGNS_PER_SEC = 2
export const OUTSIDER_SIGN_BURST_PER_KEY = 2
export const OUTSIDER_SIGNS_PER_KEY_PER_SEC = 0.2

let members: SendRateLimiter | null = null
let outsiders: SendRateLimiter | null = null
let outsiderKeys: SendRateLimiter | null = null

/**
 * The signing lane for our answer to `sender`'s phase report, counted against
 * its budget, or null when the answer goes out unsigned.
 */
export function phaseReplySignLane(sender: string, isRoundMember: boolean): PoolLane | null {
    if (isRoundMember) {
        members ??= new SendRateLimiter({ ratePerSec: MEMBER_SIGNS_PER_SEC, burst: MEMBER_SIGN_BURST })
        return members.take(sender).allowed ? "consensus" : null
    }
    outsiderKeys ??= new SendRateLimiter({
        ratePerSec: OUTSIDER_SIGNS_PER_KEY_PER_SEC,
        burst: OUTSIDER_SIGN_BURST_PER_KEY,
    })
    outsiders ??= new SendRateLimiter({ ratePerSec: OUTSIDER_SIGNS_PER_SEC, burst: OUTSIDER_SIGN_BURST })
    if (!outsiderKeys.take(sender).allowed) return null
    return outsiders.take("all").allowed ? "general" : null
}

/** Drops every budget; tests start each case from empty ones. */
export function resetPhaseReplySignBudget(): void {
    members = null
    outsiders = null
    outsiderKeys = null
}
