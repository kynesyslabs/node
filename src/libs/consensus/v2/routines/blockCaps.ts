import { createHash } from "node:crypto"
import { Transaction } from "@kynesyslabs/demosdk/types"
import { forgeToHex } from "@/libs/crypto/forgeUtils"
import { serializeTxContent } from "@/libs/crypto/txContentSerializer"
import {
    BLOCK_MAX_CONTENT_BYTES,
    BLOCK_MAX_IDENTITY_CONTENT_BYTES,
    BLOCK_MAX_TXS,
    ZK_PROOF_CHECKS_PER_BLOCK,
} from "@/utilities/constants"

export interface BlockCaps {
    maxTxs: number
    maxContentBytes: number
}

export const DEFAULT_BLOCK_CAPS: BlockCaps = {
    maxTxs: BLOCK_MAX_TXS,
    maxContentBytes: BLOCK_MAX_CONTENT_BYTES,
}

/**
 * Bytes of a tx's content as its hash commits to it. Only hash-bound bytes
 * count, so every node holding the tx measures the same size; signatures
 * and unsigned row fields may differ between copies of one tx.
 */
export function txContentBytes(
    tx: Pick<Transaction, "content">,
    osDenominationActive: boolean,
): number {
    try {
        return Buffer.byteLength(
            serializeTxContent(tx.content, osDenominationActive),
        )
    } catch {
        // Content neither serializer can write counts as too big for any
        // block, so it is refused instead of ending the caller.
        try {
            return Buffer.byteLength(JSON.stringify(tx.content) ?? "")
        } catch {
            return Number.POSITIVE_INFINITY
        }
    }
}

/** The sender key compareTxDeterministic orders by (normalizePubkey). */
export function senderOf(tx: Transaction): string {
    const account = tx.content.from_ed25519_address as string | Uint8Array
    return (
        typeof account === "string" ? account : forgeToHex(account)
    ).toLowerCase()
}

/** Per-block rank of a sender: fixed for the block, unrelated to its address. */
export function senderRank(height: number, sender: string): string {
    return createHash("sha256").update(`${height}:${sender}`).digest("hex")
}

/**
 * The txs of `ordered` its senders take in turns, one tx per turn in input
 * order, in the order block `height` draws for them (senderRank). A tx costs
 * `costOf(tx)` of `budget`, and a sender whose next tx does not fit what is
 * left takes no more. At most `maxTaken` txs are taken. With `deferred`,
 * the turns first go only to senders whose next tx it does not defer, and
 * what is left then goes to all, each sender still in its own order.
 */
export function takeTurns<T extends Transaction>(
    ordered: readonly T[],
    height: number,
    costOf: (tx: T) => number,
    budget: number,
    maxTaken = Number.POSITIVE_INFINITY,
    deferred?: (tx: T) => boolean,
    quotas: readonly Quota<T>[] = [],
): Set<T> {
    const quotaSpent = quotas.map(() => 0)
    // The first tx of a kind is taken whatever its cost, so one larger than
    // its share still fits an otherwise empty share.
    const overQuota = (tx: T) =>
        quotas.some((q, i) => q.counts(tx) && quotaSpent[i] > 0 && quotaSpent[i] + q.cost(tx) > q.budget)
    const chargeQuotas = (tx: T) => {
        quotas.forEach((q, i) => {
            if (q.counts(tx)) quotaSpent[i] += q.cost(tx)
        })
    }
    const queues = new Map<string, T[]>()
    for (const tx of ordered) {
        const sender = senderOf(tx)
        const queue = queues.get(sender)
        if (queue) queue.push(tx)
        else queues.set(sender, [tx])
    }
    const senders = [...queues.keys()]
        .map(sender => ({ sender, rank: senderRank(height, sender) }))
        .sort((a, b) =>
            a.rank !== b.rank
                ? a.rank < b.rank
                    ? -1
                    : 1
                : a.sender < b.sender
                  ? -1
                  : a.sender > b.sender
                    ? 1
                    : 0,
        )
        .map(entry => entry.sender)

    const taken = new Set<T>()
    const stopped = new Set<string>()
    const next = new Map<string, number>()
    let spent = 0
    const runTurns = (holdBack: ((tx: T) => boolean) | undefined) => {
        for (;;) {
            let took = false
            for (const sender of senders) {
                if (taken.size >= maxTaken) return
                if (stopped.has(sender)) continue
                const at = next.get(sender) ?? 0
                const tx = queues.get(sender)[at]
                if (!tx || holdBack?.(tx)) continue
                const cost = costOf(tx)
                if (spent + cost > budget || overQuota(tx)) {
                    stopped.add(sender)
                    continue
                }
                taken.add(tx)
                spent += cost
                chargeQuotas(tx)
                next.set(sender, at + 1)
                took = true
            }
            if (!took) return
        }
    }
    if (deferred) runTurns(deferred)
    runTurns(undefined)
    return taken
}

/** Gasless identity work: it waits behind paying txs when a block is full. */
export function deferredWhenFull(tx: Pick<Transaction, "content">): boolean {
    return tx?.content?.type === "identity"
}

/** A ZK attestation: apply checks at most ZK_PROOF_CHECKS_PER_BLOCK of these per block. */
export function isZkAttestationTx(tx: Pick<Transaction, "content">): boolean {
    if (tx?.content?.type !== "identity") return false
    return (tx.content.data?.[1] as { method?: unknown } | undefined)?.method === "zk_attestationadd"
}

/**
 * The share of a block one kind of tx may take beside the block caps: the
 * txs `counts` picks add up their `cost` to at most `budget`.
 */
export interface Quota<T> {
    counts: (tx: T) => boolean
    cost: (tx: T) => number
    budget: number
}

/**
 * Gasless identity txs take at most BLOCK_MAX_IDENTITY_CONTENT_BYTES of a
 * block, and ZK attestations at most the proof checks apply runs per block,
 * so one past either waits in the pool instead of failing at apply.
 */
function blockQuotas<T extends Transaction>(bytesOf: (tx: T) => number): Quota<T>[] {
    return [
        { counts: deferredWhenFull, cost: bytesOf, budget: BLOCK_MAX_IDENTITY_CONTENT_BYTES },
        { counts: isZkAttestationTx, cost: () => 1, budget: ZK_PROOF_CHECKS_PER_BLOCK },
    ]
}

function quotaRefusal<T extends Transaction>(txs: readonly T[], quotas: readonly Quota<T>[]): string | null {
    for (const q of quotas) {
        let spent = 0
        let count = 0
        for (const tx of txs) {
            if (!q.counts(tx)) continue
            spent += q.cost(tx)
            count++
        }
        if (count > 1 && spent > q.budget) {
            return q.counts === deferredWhenFull
                ? `${spent} bytes of identity tx content, over the block share of ${q.budget}`
                : `${spent} ZK attestations, over the ${q.budget} proof checks of a block`
        }
    }
    return null
}

/**
 * The txs block `height` takes from a deterministically ordered pool, within
 * `caps`. Senders take turns, one tx per turn in nonce order, in an order
 * drawn per block from the height, so no sender is always first and none
 * is starved for good. A sender whose next tx does not fit the byte budget
 * takes no more in this block, which keeps its nonces contiguous. Paying
 * txs take the room first; gasless identity txs (deferredWhenFull) get what
 * is left. The result keeps the input order; what is left stays pooled for
 * later blocks.
 *
 * Depends only on the set of txs, the height and the caps, so members
 * holding the same pool select the same block.
 */
export function selectBlockTransactions<T extends Transaction>(
    ordered: readonly T[],
    height: number,
    osDenominationActive: boolean,
    caps: BlockCaps = DEFAULT_BLOCK_CAPS,
): T[] {
    const bytesOf = new Map<T, number>()
    let total = 0
    for (const tx of ordered) {
        const bytes = txContentBytes(tx, osDenominationActive)
        bytesOf.set(tx, bytes)
        total += bytes
    }
    const quotas = blockQuotas<T>(tx => bytesOf.get(tx) ?? txContentBytes(tx, osDenominationActive))
    if (ordered.length <= caps.maxTxs && total <= caps.maxContentBytes && !quotaRefusal(ordered, quotas)) {
        return [...ordered]
    }

    // `ordered` is sender then nonce order, so each sender's turns are in
    // nonce order.
    const selected = takeTurns(
        ordered,
        height,
        tx => bytesOf.get(tx),
        caps.maxContentBytes,
        caps.maxTxs,
        deferredWhenFull,
        quotas,
    )
    return ordered.filter(tx => selected.has(tx))
}

/**
 * Why no block can take `tx`, or null: its content alone is over the byte
 * cap of an empty block. Such a tx would sit in the pool until it expires,
 * and hold back every later nonce of its sender, so it is not admitted.
 */
export function oversizeTxRefusal(
    tx: Pick<Transaction, "content">,
    osDenominationActive: boolean,
    caps: BlockCaps = DEFAULT_BLOCK_CAPS,
): string | null {
    const bytes = txContentBytes(tx, osDenominationActive)
    return bytes > caps.maxContentBytes
        ? `Transaction content is ${bytes} bytes, over the block cap of ${caps.maxContentBytes}: no block can take it`
        : null
}

/**
 * Why a block's txs exceed `caps`, or null when they fit. Used to refuse
 * a rebuilt candidate that no honest member would have forged.
 */
export function blockCapsRefusal(
    txs: readonly Transaction[],
    osDenominationActive: boolean,
    caps: BlockCaps = DEFAULT_BLOCK_CAPS,
): string | null {
    if (txs.length > caps.maxTxs) {
        return `${txs.length} txs, over the block cap of ${caps.maxTxs}`
    }
    let bytes = 0
    for (const tx of txs) bytes += txContentBytes(tx, osDenominationActive)
    if (bytes > caps.maxContentBytes) {
        return `${bytes} bytes of tx content, over the block cap of ${caps.maxContentBytes}`
    }
    return quotaRefusal(txs, blockQuotas<Transaction>(tx => txContentBytes(tx, osDenominationActive)))
}
