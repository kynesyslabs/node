// Direct build path, not the SDK barrel: the barrel loads zK/ffjavascript,
// which crashes inside a validator worker thread. This file is imported by
// txValidator.ts, so it has to stay loadable there.
import { serializeTransactionContent as serializeSdkTransactionContent } from "../../../node_modules/@kynesyslabs/demosdk/build/denomination/serializerGate.js"
import type { TransactionContent } from "@kynesyslabs/demosdk/types"

/**
 * The one serialization a transaction hash is derived from, for every node
 * path that checks or produces a hash: the RPC coherence check, the mempool
 * validator, consensus and node-built transactions.
 *
 * The post-osDenomination shape is the SDK's, because the SDK is what the
 * signer ran when it committed to the hash. A node-side re-implementation
 * that differs on any field (fee keys it drops or reorders, `gcr_edits`
 * amounts it leaves untouched) accepts at one ingress what the other
 * rejects, or admits a transaction whose hash the rest of the network
 * recomputes differently.
 *
 * Pre-fork is the raw `JSON.stringify` the chain has always hashed, so
 * re-syncing history reproduces every stored hash.
 *
 * No shared state, no logger: worker-safe. The fork decision is made by the
 * caller, which knows the height.
 *
 * @param content - Transaction content as received or stored.
 * @param osDenominationActive - Whether `osDenomination` applies at the
 *   height being judged.
 */
export function serializeTxContent(
    content: TransactionContent,
    osDenominationActive: boolean,
): string {
    if (!osDenominationActive) {
        return JSON.stringify(content)
    }
    const refusal = amountTextRefusal(content)
    if (refusal) throw new Error(refusal)
    return serializeSdkTransactionContent(content, true)
}

/**
 * Longest amount text the post-fork serializer reads. Parsing and printing a
 * decimal is quadratic in its length under Bun, and every path that checks a
 * hash runs the serializer before the signature, so an unbounded amount lets
 * anyone hold the main thread. A transaction row holds 38 digits and no
 * balance comes near that, so no valid transaction is longer.
 */
export const AMOUNT_TEXT_MAX = 80

/**
 * Why an amount the serializer converts (`amount`, the three fees, every
 * `gcr_edits[].amount`, an escrow edit's `data.amount`) is longer than
 * {@link AMOUNT_TEXT_MAX}, or null.
 */
export function amountTextRefusal(content: unknown): string | null {
    const c = content as {
        amount?: unknown
        transaction_fee?: Record<string, unknown> | null
        gcr_edits?: unknown
    } | null
    if (c === null || typeof c !== "object") return null
    if (tooLong(c.amount)) return "amount is longer than the serializer reads"
    const fee = c.transaction_fee
    if (fee && typeof fee === "object") {
        for (const key of ["network_fee", "rpc_fee", "additional_fee"]) {
            if (tooLong(fee[key])) return `transaction_fee.${key} is longer than the serializer reads`
        }
    }
    if (Array.isArray(c.gcr_edits)) {
        for (const [i, edit] of c.gcr_edits.entries()) {
            if (!edit || typeof edit !== "object") continue
            const { amount, type, data } = edit as { amount?: unknown; type?: unknown; data?: unknown }
            if (tooLong(amount)) return `gcr_edits[${i}].amount is longer than the serializer reads`
            if (type === "escrow" && data && typeof data === "object" && tooLong((data as { amount?: unknown }).amount)) {
                return `gcr_edits[${i}].data.amount is longer than the serializer reads`
            }
        }
    }
    return null
}

const OS_DECIMAL = /^(0|[1-9][0-9]*)$/

/**
 * Why an amount the post-fork serializer converts is not already in the form
 * it hashes as, or null. A DEM number hashes as its OS string but applies as
 * written, so a body is held to the canonical OS decimal string; the number 0
 * reads the same either way and stays allowed. Missing carriers are left to
 * the serializer, which skips or refuses them as it always has.
 */
export function nonCanonicalAmountRefusal(content: unknown): string | null {
    const c = content as {
        amount?: unknown
        transaction_fee?: Record<string, unknown> | null
        gcr_edits?: unknown
    } | null
    if (c === null || typeof c !== "object") return null
    if (c.amount !== undefined && c.amount !== null && !isCanonicalAmount(c.amount)) {
        return "amount is not a canonical OS decimal string"
    }
    const fee = c.transaction_fee
    if (fee && typeof fee === "object") {
        for (const key of ["network_fee", "rpc_fee", "additional_fee"]) {
            if (!isCanonicalAmount(fee[key])) return `transaction_fee.${key} is not a canonical OS decimal string`
        }
    }
    if (Array.isArray(c.gcr_edits)) {
        for (const [i, edit] of c.gcr_edits.entries()) {
            if (!edit || typeof edit !== "object") continue
            const { amount, type, data } = edit as { amount?: unknown; type?: unknown; data?: unknown }
            if ((type === "balance" || type === "validatorStake") && !isCanonicalAmount(amount)) {
                return `gcr_edits[${i}].amount is not a canonical OS decimal string`
            }
            if (type === "escrow" && data && typeof data === "object") {
                const escrowAmount = (data as { amount?: unknown }).amount
                if (escrowAmount !== undefined && escrowAmount !== null && !isCanonicalAmount(escrowAmount)) {
                    return `gcr_edits[${i}].data.amount is not a canonical OS decimal string`
                }
            }
        }
    }
    return null
}

function isCanonicalAmount(value: unknown): boolean {
    return value === 0 || (typeof value === "string" && value.length <= AMOUNT_TEXT_MAX && OS_DECIMAL.test(value))
}

function tooLong(value: unknown): boolean {
    if (typeof value === "string") return value.length > AMOUNT_TEXT_MAX
    if (typeof value === "bigint") return value.toString().length > AMOUNT_TEXT_MAX
    return false
}

/**
 * An amount as the serializer puts it on the wire: an OS string once
 * osDenomination applies (a number is DEM, a string or bigint is OS), a DEM
 * number before. Edit binding brings the edits it regenerates from a body to
 * this shape, so it is the denomination a send's args are paid in.
 *
 * @throws When the amount cannot be read in that denomination.
 */
export function wireAmount(amount: unknown, osDenominationActive: boolean): unknown {
    if (tooLong(amount)) throw new Error("amount is longer than the serializer reads")
    const serialized = serializeSdkTransactionContent(
        { gcr_edits: [{ type: "balance", amount }] } as never,
        osDenominationActive,
    )
    return (JSON.parse(serialized) as { gcr_edits: { amount: unknown }[] }).gcr_edits[0].amount
}
