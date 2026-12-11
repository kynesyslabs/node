import { SendRateLimiter } from "@/features/l2ps-messaging/sendRateLimiter"

/**
 * XM runs each account may start on this node: a burst, then one per two
 * seconds. A run whose every operation failed is refused and charges no fee,
 * so without this an account could repeat a costly read at no cost.
 */
export const XM_RUN_BURST = 10
export const XM_RUNS_PER_SEC = 0.5

let budget: SendRateLimiter | null = null

/** 0 when `account` may start an XM run now (and it is counted), else ms until it may. */
export function takeXmRun(account: string): number {
    budget ??= new SendRateLimiter({ ratePerSec: XM_RUNS_PER_SEC, burst: XM_RUN_BURST })
    return budget.take(account.toLowerCase()).retryAfterMs
}

/** Drops the budget; tests start each case from an empty one. */
export function resetXmRunBudget(): void {
    budget = null
}
