import { TxRateLimiter } from "src/libs/gossip/rateLimit"
import {
    MERGE_IDENTITY_PROOFS_BURST,
    MERGE_IDENTITY_PROOFS_GLOBAL_BURST,
    MERGE_IDENTITY_PROOFS_GLOBAL_PER_SEC,
    MERGE_IDENTITY_PROOFS_PER_SEC,
} from "src/utilities/constants"

/**
 * A merged identity tx whose proof is checked in full costs this node a
 * signature recovery on the main thread and provider reads, and a refused
 * one costs its sender nothing. Each merge sender gets a budget of such
 * checks, under one for all senders together.
 */
let budget = newBudget()

function newBudget(): TxRateLimiter {
    return new TxRateLimiter({
        publisherMessages: {
            ratePerSec: MERGE_IDENTITY_PROOFS_PER_SEC,
            burst: MERGE_IDENTITY_PROOFS_BURST,
        },
        // Counted in checks only
        publisherBytes: { ratePerSec: Number.MAX_SAFE_INTEGER, burst: Number.MAX_SAFE_INTEGER },
        globalMessages: {
            ratePerSec: MERGE_IDENTITY_PROOFS_GLOBAL_PER_SEC,
            burst: MERGE_IDENTITY_PROOFS_GLOBAL_BURST,
        },
    })
}

/** Takes one full proof check from `mergePeer`'s budget; false when none is left. */
export function takeIdentityProofCheck(mergePeer: string): boolean {
    return budget.admit(mergePeer.toLowerCase().replace(/^0x/, ""), 0) === "ok"
}

// eslint-disable-next-line @typescript-eslint/naming-convention
export function __resetIdentityProofBudget(): void {
    budget = newBudget()
}
