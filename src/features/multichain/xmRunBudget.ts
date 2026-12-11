import { SendRateLimiter } from "@/features/l2ps-messaging/sendRateLimiter"

/**
 * XM operations each account may send out from this node: a burst, then two
 * per second, whichever tx type carries them (a crosschainOperation, or the
 * xm steps of a DemosWork script). A run whose every operation failed is
 * refused and charges no fee, so without this an account could repeat costly
 * reads at no cost; each operation counts, since one run may carry many.
 */
export const XM_OP_BURST = 64
export const XM_OPS_PER_SEC = 2

let budget: SendRateLimiter | null = null

/**
 * 0 when `account` may send `operations` XM operations now (and they are
 * counted), else ms until it may: Infinity when they exceed the burst.
 */
export function takeXmRun(account: string, operations: number): number {
    const cost = Math.max(1, operations)
    if (cost > XM_OP_BURST) return Infinity
    budget ??= new SendRateLimiter({ ratePerSec: XM_OPS_PER_SEC, burst: XM_OP_BURST })
    return budget.take(account.toLowerCase(), cost).retryAfterMs
}

/** Drops the budget; tests start each case from an empty one. */
export function resetXmRunBudget(): void {
    budget = null
}

function operationCount(script: unknown): number {
    const operations = (script as { operations?: unknown } | null)?.operations
    if (operations === null || typeof operations !== "object") return 0
    return Object.keys(operations).length
}

/** XM operations an XM script sends out. */
export function xmScriptOperations(script: unknown): number {
    return operationCount(script)
}

/**
 * XM operations a DemosWork script may send out: those of every xm step it
 * defines, whether or not an operation lists the step.
 */
export function demoScriptXmOperations(script: unknown): number {
    const steps = (script as { steps?: unknown } | null)?.steps
    if (steps === null || typeof steps !== "object") return 0
    let total = 0
    for (const step of Object.values(steps)) {
        if ((step as { context?: unknown } | null)?.context === "xm") {
            total += operationCount((step as { content?: unknown }).content)
        }
    }
    return total
}
