import { txWireBytes } from "src/libs/blockchain/mempoolLimits"
import { TxRateLimiter } from "src/libs/gossip/rateLimit"
import {
    MERGE_BYTES_BURST,
    MERGE_BYTES_PER_SEC,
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
 * not, gets a request, a tx and a byte budget; an honest member's merges stay
 * far inside all three. Bytes are the txs as sent, so a few large txs cost
 * what many small ones do.
 */
let budget = newBudget()
let bytesBudget = newBytesBudget()

// Requests are counted by `budget`; this one charges bytes, under the same
// request limits so its message buckets never refuse first.
function newBytesBudget(): TxRateLimiter {
    return new TxRateLimiter({
        publisherMessages: {
            ratePerSec: MERGE_REQUESTS_PER_SEC,
            burst: MERGE_REQUESTS_BURST,
        },
        publisherBytes: { ratePerSec: MERGE_BYTES_PER_SEC, burst: MERGE_BYTES_BURST },
        globalMessages: {
            ratePerSec: MERGE_REQUESTS_GLOBAL_PER_SEC,
            burst: MERGE_REQUESTS_GLOBAL_BURST,
        },
    })
}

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

const budgetKey = (sender: string) => sender.toLowerCase().replace(/^0x/, "")

/**
 * Whether `sender` has `wireBytes` of byte budget left, without charging it:
 * a frame is checked before it is decoded, so decoding it is never free.
 */
export function peekMergeBytes(sender: string, wireBytes: number): string | null {
    const byBytes = bytesBudget.peek(budgetKey(sender), wireBytes)
    return byBytes === "ok" ? null : byBytes.replace("publisher_bytes", "publisher_merge_bytes")
}

/**
 * Charge one merge request of `txs` to `sender`; null when admitted, else why
 * not. A refused request charges neither budget. `wireBytes` is the request
 * as received, charged when it is more than the txs as decoded.
 */
export function chargeMerge(sender: string, txs: readonly unknown[], wireBytes = 0): string | null {
    const key = budgetKey(sender)
    const decoded = txs.reduce<number>((sum, tx) => sum + txWireBytes(tx), 0)
    const bytes = Math.max(decoded, wireBytes)
    const byBytes = bytesBudget.peek(key, bytes)
    if (byBytes !== "ok") return byBytes.replace("publisher_bytes", "publisher_merge_bytes")
    const verdict = budget.admit(key, txs.length)
    if (verdict !== "ok") return verdict.replace("publisher_bytes", "publisher_txs")
    bytesBudget.admit(key, bytes)
    return null
}

// eslint-disable-next-line @typescript-eslint/naming-convention
export function __resetMergeBudget(): void {
    budget = newBudget()
    bytesBudget = newBytesBudget()
}
