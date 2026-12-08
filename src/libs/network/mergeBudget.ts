import { TxRateLimiter } from "src/libs/gossip/rateLimit"
import {
    MERGE_REQUESTS_BURST,
    MERGE_REQUESTS_GLOBAL_BURST,
    MERGE_REQUESTS_GLOBAL_PER_SEC,
    MERGE_REQUESTS_PER_SEC,
    MERGE_TXS_BURST,
    MERGE_TXS_PER_SEC,
} from "src/utilities/constants"

/**
 * The mempool merge admits txs on signature and coherence alone, and each
 * check is work this node does for the sender. Every validator, staked or
 * not, gets a request and a tx budget; an honest member's merges stay far
 * inside both.
 */
let budget = newBudget()

function newBudget(): TxRateLimiter {
    return new TxRateLimiter({
        publisherMessages: {
            ratePerSec: MERGE_REQUESTS_PER_SEC,
            burst: MERGE_REQUESTS_BURST,
        },
        publisherBytes: { ratePerSec: MERGE_TXS_PER_SEC, burst: MERGE_TXS_BURST },
        globalMessages: {
            ratePerSec: MERGE_REQUESTS_GLOBAL_PER_SEC,
            burst: MERGE_REQUESTS_GLOBAL_BURST,
        },
    })
}

/** Charge one merge request of `txCount` txs to `sender`; null when admitted, else why not. */
export function chargeMerge(sender: string, txCount: number): string | null {
    const key = sender.toLowerCase().replace(/^0x/, "")
    const verdict = budget.admit(key, txCount)
    return verdict === "ok" ? null : verdict.replace("publisher_bytes", "publisher_txs")
}

// eslint-disable-next-line @typescript-eslint/naming-convention
export function __resetMergeBudget(): void {
    budget = newBudget()
}
