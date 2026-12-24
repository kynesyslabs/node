import { BATCH_SIGNATURE_DOMAIN } from "@/libs/l2ps/constants"
import { NONCE_TRACE_ATTR_KEY, readNonceTrace } from "src/libs/debug/nonceTrace"

/**
 * A block's hash covers its content and its certificate signs that hash, so
 * `attrs` and any `validation_data` key besides the signatures and the round
 * are whatever the peer that served the block put there; the same holds for a
 * transaction's `attrs`, any key of its signature object besides type, data
 * and the exact batch domain on l2psBatch, and, on an ed25519 transaction,
 * `ed25519_signature`. They are stored
 * and served again, so they are cut to what an honest node writes before a
 * block or a transaction is stored.
 */

/** Longest hash or account text an honest block's attrs hold ("0x" + 64 hex, with room). */
const ATTR_TEXT_MAX = 130
/** Serialized size past which a transaction's attrs keep only the known keys. */
export const TX_ATTRS_MAX_BYTES = 16 * 1024
const TX_ATTRS_MESSAGE_MAX = 1024
/** Hex text of an ed25519 signature, with or without 0x. */
const ED25519_SIGNATURE_MAX = 130

const isShortText = (value: unknown): value is string =>
    typeof value === "string" && value.length <= ATTR_TEXT_MAX

/**
 * The attrs an honest forger writes (PoRBFT: the applied-transaction summary
 * and, when tracing, the nonce trace), each held to the block's own size.
 */
export function boundedBlockAttrs(
    attrs: unknown,
    orderedTransactions: readonly unknown[],
): Record<string, unknown> {
    if (!attrs || typeof attrs !== "object" || Array.isArray(attrs)) return {}
    const served = attrs as Record<string, unknown>
    const txCount = orderedTransactions.length
    const kept: Record<string, unknown> = {}

    const count = served.gcrAppliedTxCount
    if (Number.isSafeInteger(count) && (count as number) >= 0 && (count as number) <= txCount) {
        kept.gcrAppliedTxCount = count
    }
    if (isShortText(served.gcrAppliedTxsHash)) {
        kept.gcrAppliedTxsHash = served.gcrAppliedTxsHash
    }
    const applied = served.gcrAppliedTxs
    if (Array.isArray(applied) && applied.length <= txCount && applied.every(isShortText)) {
        kept.gcrAppliedTxs = applied
    }
    const trace = readNonceTrace(served)
    if (trace && Object.keys(trace).every(account => account.length <= ATTR_TEXT_MAX)) {
        kept[NONCE_TRACE_ATTR_KEY] = traceNumbersOnly(trace)
    }
    return kept
}

const TRACE_FIELDS = ["startFilter", "projectedEnd", "startApply", "endApply"] as const

/** Each entry rebuilt from its numeric fields, so no unsigned extra key is stored. */
function traceNumbersOnly(trace: Record<string, unknown>): Record<string, Record<string, number>> {
    const rebuilt: Record<string, Record<string, number>> = {}
    for (const [account, entry] of Object.entries(trace)) {
        const fields: Record<string, number> = {}
        for (const field of TRACE_FIELDS) {
            const value = (entry as Record<string, unknown>)[field]
            if (Number.isFinite(value)) fields[field] = value as number
        }
        rebuilt[account] = fields
    }
    return rebuilt
}

/** The signatures and, when it is a round number, the round; nothing else. */
export function boundedValidationData<S>(validationData: {
    signatures: S
    round?: unknown
}): { signatures: S; round?: number } {
    const round = validationData?.round
    return Number.isSafeInteger(round) && (round as number) >= 0
        ? { signatures: validationData.signatures, round: round as number }
        : { signatures: validationData?.signatures }
}

/** Keep type, data and the exact batch signature domain. */
export function boundedTxSignature(signature: unknown, contentType: unknown): unknown {
    if (!signature || typeof signature !== "object" || Array.isArray(signature)) return signature
    const { type, data, domain } = signature as {
        type?: unknown
        data?: unknown
        domain?: unknown
    }
    return contentType === "l2psBatch" && domain === BATCH_SIGNATURE_DOMAIN
        ? { type, data, domain }
        : { type, data }
}

/** Older writers stripped the domain from signed batches. Preserve any explicit label. */
export function restoreBatchDomain<T extends { data?: unknown } | null>(
    signature: T,
    contentType: unknown,
): T {
    if (
        contentType === "l2psBatch" &&
        signature &&
        typeof signature === "object" &&
        !Array.isArray(signature) &&
        typeof signature.data === "string" &&
        signature.data.length > 0 &&
        !("domain" in signature)
    ) {
        return { ...signature, domain: BATCH_SIGNATURE_DOMAIN }
    }
    return signature
}

/**
 * Kept only where it is verified: the co-signature of a post-quantum
 * transaction. On an ed25519 transaction the main signature is the ed25519
 * one and this field is never read.
 */
export function boundedEd25519Signature(signature: unknown, ed25519Signature: unknown): string | null {
    const type = (signature as { type?: unknown } | null)?.type
    if (type === "ed25519") return null
    return typeof ed25519Signature === "string" && ed25519Signature.length <= ED25519_SIGNATURE_MAX
        ? ed25519Signature
        : null
}

/**
 * A transaction's attrs, unchanged while small; past TX_ATTRS_MAX_BYTES only
 * the keys honest nodes write, with the message cut short.
 */
export function boundedTxAttrs(attrs: unknown): unknown {
    if (!attrs || typeof attrs !== "object") return attrs
    let size: number
    try {
        size = JSON.stringify(attrs).length
    } catch {
        size = Number.POSITIVE_INFINITY
    }
    if (size <= TX_ATTRS_MAX_BYTES) return attrs
    // Honest nodes write an object; an oversized array has no key worth keeping
    if (Array.isArray(attrs)) return {}
    const served = attrs as Record<string, unknown>
    const kept: Record<string, unknown> = {}
    if (typeof served.code === "string" || typeof served.code === "number") {
        kept.code = typeof served.code === "string" ? served.code.slice(0, ATTR_TEXT_MAX) : served.code
    }
    if (typeof served.message === "string") kept.message = served.message.slice(0, TX_ATTRS_MESSAGE_MAX)
    if (Number.isSafeInteger(served.reference_block)) kept.reference_block = served.reference_block
    if (isShortText(served.total_fee)) kept.total_fee = served.total_fee
    return kept
}
