import { txWireBytes } from "src/libs/blockchain/mempoolLimits"
import { TxRateLimiter } from "src/libs/gossip/rateLimit"
import { KeyedInFlightCap } from "src/libs/network/routines/nodecalls/inFlightCap"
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

const asMergeBytes = (verdict: string) => verdict.replace("publisher_bytes", "publisher_merge_bytes")

/**
 * Spend `wireBytes` of `sender`'s byte budget on a frame before anything in
 * it is decoded, for good: a frame that then fails to decode has still cost
 * its decoding. Null when it fits, else why not.
 */
export function reserveMergeBytes(sender: string, wireBytes: number): string | null {
    const verdict = bytesBudget.admit(budgetKey(sender), wireBytes)
    return verdict === "ok" ? null : asMergeBytes(verdict)
}

/**
 * Charge one merge request of `txs` to `sender`; null when admitted, else why
 * not. A refused request charges neither budget. With `reservedBytes`, the
 * request's frame already spent that much through reserveMergeBytes, and
 * only the txs as decoded beyond it are charged.
 */
export function chargeMerge(sender: string, txs: readonly unknown[], reservedBytes?: number): string | null {
    const key = budgetKey(sender)
    const decoded = txs.reduce<number>((sum, tx) => sum + txWireBytes(tx), 0)
    if (reservedBytes === undefined) {
        const byBytes = bytesBudget.peek(key, decoded)
        if (byBytes !== "ok") return asMergeBytes(byBytes)
        const verdict = budget.admit(key, txs.length)
        if (verdict !== "ok") return verdict.replace("publisher_bytes", "publisher_txs")
        bytesBudget.admit(key, decoded)
        return null
    }
    const extra = Math.max(0, decoded - reservedBytes)
    if (extra > 0 && !bytesBudget.takeBytes(key, extra)) return "publisher_merge_bytes"
    const verdict = budget.admit(key, txs.length)
    if (verdict !== "ok") {
        if (extra > 0) bytesBudget.takeBytes(key, -extra)
        return verdict.replace("publisher_bytes", "publisher_txs")
    }
    return null
}

/**
 * Peers' merges run in their own queue: one at a time per sender and 16 in
 * all, with a short wait inside the sender's exchange budget
 * (MERGE_EXCHANGE_BUDGET_MS), so one member's frames cannot hold every
 * merge slot or pile up behind each other.
 */
let peerMerges = new KeyedInFlightCap(1, 16, 2, 64, 3_000)

/** `work` run in `sender`'s turn of the peer merge queue; null when the queue refused it. */
export async function inPeerMergeQueue<T>(
    sender: string,
    work: () => Promise<T>,
): Promise<{ value: T } | null> {
    let outcome: { value: T } | null = null
    await peerMerges.run(budgetKey(sender), async () => {
        outcome = { value: await work() }
        return { result: 200, response: null, require_reply: false, extra: null }
    })
    return outcome
}

// eslint-disable-next-line @typescript-eslint/naming-convention
export function __resetMergeBudget(): void {
    budget = newBudget()
    bytesBudget = newBytesBudget()
    peerMerges = new KeyedInFlightCap(1, 16, 2, 64, 3_000)
}
