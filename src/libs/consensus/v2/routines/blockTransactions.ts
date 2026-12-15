import {
    asPending,
    filterMempoolByNonce,
    filterMempoolByRefBlock,
    type FailedTranscation,
    type MempoolTransaction,
} from "./mempoolFilters"
import { DEFAULT_BLOCK_CAPS, selectBlockTransactions, senderOf, type BlockCaps } from "./blockCaps"
import { isForkActive } from "@/forks/forkGates"
import { tlsnProofBudgetActiveAt } from "@/forks/tlsnProofBudgetGate"
import { grantPresentationChecks, presentationsOf } from "@/libs/blockchain/gcr/tlsnTransitions"
import { l2psSettlementActive } from "@/forks/l2psSettlementGate"
import { settlementBatchesOverCap, settlementBatchesOverShare } from "@/libs/l2ps/settlement/blockCap"
import { unseatableBatches } from "@/libs/l2ps/settlement/batchSeats"
import { l2psBatchSeatsActive } from "@/forks/l2psBatchSeatsGate"
import { canonicallyOrderable, orderDeterministically } from "./deterministicOrder"
import { pqcTxsRefusedAt } from "@/libs/blockchain/validation/txSignatureRules"
import { IdentityPrefetchError } from "@/libs/blockchain/validation/identityPrefetchError"
import { ErrorCode } from "@/errors"
import log from "src/utilities/logger"

export interface BlockTransactions {
    txs: MempoolTransaction[]
    failedTxs: FailedTranscation[]
    nonce: Awaited<ReturnType<typeof filterMempoolByNonce>>
}

export interface BlockCapsOptions {
    /** Whether `blockCaps` is active at the block's height. */
    capped: boolean
    osDenominationActive: boolean
    caps?: BlockCaps
}

/**
 * The txs block `height` carries from the merged pool, judged by the
 * reference-block and nonce filters, and those the filters fail.
 *
 * Under `blockCaps` the share is chosen among the txs the filters let in,
 * so a tx waiting on a missing nonce does not take a slot from a ready one.
 * The choice is then judged again on its own, so the nonce projections
 * describe exactly the block. Both passes depend only on the pool and the
 * chain state, so every member holding the same pool forges the same block.
 */
export async function judgeBlockTransactions(
    merged: MempoolTransaction[],
    height: number,
    options: BlockCapsOptions,
): Promise<BlockTransactions> {
    if (!l2psSettlementActive()) return await judgeWithinCaps(merged, height, options)
    // Under l2psBatchSeats the seats go to batches the reference and nonce
    // filters let in, before the block's share is chosen, so a batch that
    // cannot settle takes no slot or byte of it.
    if (l2psBatchSeatsActive(height)) return await judgeWithinCaps(merged, height, options, true)
    const judged = await judgeWithinCaps(merged, height, options)
    const seats = await batchSeats(judged.txs.filter(isBatch), false, height)
    if (seats.none) return judged
    return {
        ...judged,
        txs: judged.txs.filter(tx => !seats.leftOut(tx.hash)),
    }
}

// The SDK's type union has no node-only system type.
const isBatch = (tx: MempoolTransaction) => (tx.content?.type as string) === "l2psBatch"

/**
 * Apply fails every settlement batch past the per-block cap, so forging
 * leaves them pooled for a later block instead. A batch spends no account
 * nonce, so leaving one out changes no other tx's verdict. Only batches count
 * toward the cap, so only they are ordered; one the order cannot place is
 * left out rather than stalling this forger. Under l2psBatchSeats the cap's
 * seats go only to batches that can settle: a batch whose transfers the tip
 * settled fails, and a later copy of a seated batch's transfers stays pooled
 * until it is settled too.
 */
async function batchSeats(batches: MempoolTransaction[], seatsOnly: boolean, height: number): Promise<{
    leftOut: (hash: string) => boolean
    failedTxs: FailedTranscation[]
    none: boolean
}> {
    const unorderable = new Set(
        batches.filter(tx => !canonicallyOrderable(tx)).map(tx => tx.hash),
    )
    if (unorderable.size > 0) {
        log.warning(`[judgeBlockTransactions] Leaving out ${unorderable.size} l2psBatch tx(s) with no sender address`)
    }
    const ordered = orderDeterministically(batches.filter(tx => !unorderable.has(tx.hash)))
    const { settled, repeated } =
        seatsOnly && ordered.length > 0
            ? await unseatableBatches(ordered)
            : { settled: new Map<string, string>(), repeated: new Set<string>() }
    let seatable = ordered.filter(tx => !settled.has(tx.hash) && !repeated.has(tx.hash))
    let over = seatsOnly ? settlementBatchesOverShare(seatable, height) : settlementBatchesOverCap(seatable)
    // The share can leave out a batch a seated one builds on (an earlier
    // nonce, a credit): judge the chosen seats again until they all stand.
    for (let changed = false; seatsOnly && (over.size > 0 || changed); changed = true) {
        const chosen = seatable.filter(tx => !over.has(tx.hash))
        const recheck = await unseatableBatches(chosen)
        const fallen = new Set([...recheck.settled.keys(), ...recheck.repeated])
        if (fallen.size === 0) break
        for (const hash of fallen) repeated.add(hash)
        seatable = seatable.filter(tx => !fallen.has(tx.hash))
        over = settlementBatchesOverShare(seatable, height)
    }
    return {
        leftOut: hash =>
            over.has(hash) || unorderable.has(hash) || settled.has(hash) || repeated.has(hash),
        failedTxs: [...settled].map(([txhash, message]) => ({
            txhash,
            code: ErrorCode.TX_NONCE_INVALID_LOW,
            message,
        })),
        none: over.size === 0 && unorderable.size === 0 && settled.size === 0 && repeated.size === 0,
    }
}

/**
 * The txs of `txs` block `height` leaves pooled under `tlsnRefusalAccounting`:
 * each TLSN tx the block's presentation grant (grantPresentationChecks) does
 * not cover, which would only fail and pay, and every later tx of its sender,
 * whose nonces would no longer run on. A block then never names more stores
 * than it can check, so a member rebuilding the released list never meets
 * more unseen stores than its list budget checks. `txs` are in sender, then
 * nonce order.
 */
function ungrantedPresentations(txs: readonly MempoolTransaction[], height: number): Set<string> {
    const tip = height - 1
    const out = new Set<string>()
    if (!isForkActive("tlsnRefusalAccounting", tip) || !tlsnProofBudgetActiveAt(tip)) return out
    const asTxs = txs as unknown as Parameters<typeof grantPresentationChecks>[0]
    if (!asTxs.some(tx => presentationsOf(tx, tip) > 0)) return out
    const grant = grantPresentationChecks(asTxs, height)
    const stopped = new Set<string>()
    for (const tx of asTxs) {
        // The grant gives a sender the canonical order cannot place no turn.
        const sender = canonicallyOrderable(tx) ? senderOf(tx) : null
        const ungranted = presentationsOf(tx, tip) > 0 && !grant.has(tx.hash)
        if (ungranted || (sender !== null && stopped.has(sender))) {
            if (sender !== null) stopped.add(sender)
            out.add(tx.hash)
        }
    }
    return out
}

async function judgeWithinCaps(
    merged: MempoolTransaction[],
    height: number,
    options: BlockCapsOptions,
    seatBatches = false,
): Promise<BlockTransactions> {
    const judged = await judgeWithinByteCaps(merged, height, options, seatBatches)
    if (!options.capped) return judged
    const out = ungrantedPresentations(judged.txs, height)
    if (out.size === 0) return judged
    // Each sender keeps a prefix of its txs, so none changes verdict.
    const ref = filterMempoolByRefBlock(judged.txs.filter(tx => !out.has(tx.hash)), true)
    const nonce = await filterMempoolByNonce(ref.validTxs)
    return {
        txs: nonce.validTxs,
        failedTxs: [...judged.failedTxs, ...ref.failedTxs, ...nonce.failedTxs],
        nonce,
    }
}

async function judgeWithinByteCaps(
    merged: MempoolTransaction[],
    height: number,
    options: BlockCapsOptions,
    seatBatches = false,
): Promise<BlockTransactions> {
    const identity = await leaveOutRefusedPqcTxs(asPending(merged), height)
    const ref = filterMempoolByRefBlock(identity.kept, true)
    const nonce = await filterMempoolByNonce(ref.validTxs)
    const failedTxs = [...identity.failedTxs, ...ref.failedTxs, ...nonce.failedTxs]
    let ready = nonce.validTxs
    if (seatBatches) {
        const seats = await batchSeats(ready.filter(isBatch), true, height)
        ready = ready.filter(tx => !seats.leftOut(tx.hash))
        failedTxs.push(...seats.failedTxs)
    }
    if (!options.capped) {
        return { txs: ready, failedTxs, nonce }
    }

    const selected = selectBlockTransactions(
        ready,
        height,
        options.osDenominationActive,
        options.caps ?? DEFAULT_BLOCK_CAPS,
    )
    if (selected.length === ready.length) {
        return { txs: ready, failedTxs, nonce }
    }
    // Each sender keeps a prefix of its admitted txs, so none changes verdict.
    const selectedRef = filterMempoolByRefBlock(selected, true)
    const selectedNonce = await filterMempoolByNonce(selectedRef.validTxs)
    let txs = selectedNonce.validTxs
    if (seatBatches) {
        for (;;) {
            const seats = await batchSeats(txs.filter(isBatch), true, height)
            const kept = txs.filter(tx => !seats.leftOut(tx.hash))
            if (kept.length === txs.length) break
            txs = kept
        }
        // Freed cap slots are not refilled in this round.
    }
    return {
        txs,
        failedTxs: [
            ...failedTxs,
            ...selectedRef.failedTxs,
            ...selectedNonce.failedTxs,
        ],
        nonce: selectedNonce,
    }
}

/**
 * Leaves out the PQC-only txs whose identity record is gone from the state
 * block `height` is built on. Admission judged them against the record as it
 * was then; a `pqcremove` in an earlier block deletes it, and a node syncing
 * this block would refuse it for that. Failed as well as applied txs are
 * judged, since Sync checks the signature of every tx a block lists. A tx
 * the validator could not judge is left out unfailed, for a later block.
 *
 * @throws IdentityPrefetchError when the identity records cannot be read.
 *   Every PQC-only tx would then be undecided, and a block forged without
 *   them differs from the one the members that read the records forge, so
 *   the round's catch takes it as a failed state read: the member sits the
 *   round out and prevotes nothing.
 */
export async function leaveOutRefusedPqcTxs(
    txs: MempoolTransaction[],
    height: number,
): Promise<{ kept: MempoolTransaction[]; failedTxs: FailedTranscation[] }> {
    let verdicts: Awaited<ReturnType<typeof pqcTxsRefusedAt>>
    try {
        verdicts = await pqcTxsRefusedAt(height, txs as never)
    } catch (error) {
        if (error instanceof IdentityPrefetchError) {
            log.error(
                `[consensusRoutine] Cannot judge the PQC-only txs for block ${height}, sitting the round out: ${error.message}`,
            )
        }
        throw error
    }
    const { refused, undecided } = verdicts
    if (refused.size === 0 && undecided.size === 0) return { kept: txs, failedTxs: [] }
    const failedTxs: FailedTranscation[] = []
    for (const [txhash, reason] of refused) {
        failedTxs.push({ txhash, code: ErrorCode.VALIDATION_TX_INVALID, message: reason })
    }
    return {
        kept: txs.filter(tx => !refused.has(tx.hash) && !undecided.has(tx.hash)),
        failedTxs,
    }
}
