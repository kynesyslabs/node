import type { Transaction as SdkTransaction } from "@kynesyslabs/demosdk/types"
import Transaction from "src/libs/blockchain/transaction"
import Chain from "src/libs/blockchain/chain"
import {
    isWithinPoolWindow,
    signedReferenceBlock,
} from "src/libs/blockchain/referenceBlockWindow"
import { pendingTxSignatureContext } from "src/forks/signatureDomainGate"
import { ed25519RefusedNatively } from "./txValidator"

export type TxAdmissionCode =
    | "structure"
    | "signature"
    | "coherence"
    | "window"
    | "on_chain"
    | "in_mempool"

export interface TxAdmissionVerdict {
    ok: boolean
    /** Set when `ok` is false. */
    code?: TxAdmissionCode
    reason?: string
}

export interface TxAdmissionOptions {
    /** Chain head the reference-block window is measured against. */
    head: number
    /** Enforce the pool reference-block window (isWithinPoolWindow). Off for RPC intake, which holds the signed value to the inclusion window itself. */
    checkWindow?: boolean
    /** Reject a tx that is already pending locally. */
    checkMempool?: boolean
    /** When set, the tx signer must be this address (RPC request sender). */
    sender?: string
}

/**
 * The per-transaction admission checks shared by RPC intake and gossip
 * ingestion: well-formed, signed by its sender, hash-coherent, inside the
 * reference-block window, and not already known.
 *
 * Cheapest checks run first. Ordering is part of the contract: a caller
 * that surfaces `reason` to a client gets the same message for the same
 * defect on every node.
 *
 * The consensus mempool merge keeps its own batched versions of these
 * checks (worker-pool signature validation, set-based existence lookups)
 * because it admits thousands of txs at once; it shares the primitives,
 * not this composition.
 */
export async function checkTxAdmissible(
    tx: SdkTransaction,
    options: TxAdmissionOptions,
): Promise<TxAdmissionVerdict> {
    // The static helpers are typed on the node's Transaction class; the
    // SDK shape is structurally identical for the fields they read.
    const txObj = tx as unknown as Transaction
    const structured = Transaction.structured(txObj)
    if (!structured.valid) {
        return { ok: false, code: "structure", reason: structured.message }
    }

    if (options.checkWindow) {
        const referenceBlock = signedReferenceBlock(tx)
        if (
            referenceBlock === null ||
            !isWithinPoolWindow(referenceBlock, options.head)
        ) {
            return {
                ok: false,
                code: "window",
                reason: `reference block ${String((tx.content as { reference_block?: unknown })?.reference_block)} outside the allowed window at block ${options.head}`,
            }
        }
    }

    const coherence = Transaction.checkCoherence(txObj, options.head)
    if (!coherence.coherent) {
        return { ok: false, code: "coherence", reason: coherence.reason }
    }

    // A signature the native verify refuses is turned away before any
    // lookup; a resent transaction is refused by the lookups before the full
    // signature check runs again.
    if (ed25519RefusedNatively(txObj, pendingTxSignatureContext())) {
        return { ok: false, code: "signature", reason: "Transaction signature verification failed" }
    }

    if (await Chain.checkTxExists(tx.hash)) {
        return {
            ok: false,
            code: "on_chain",
            reason: "Transaction already recorded on chain",
        }
    }

    if (options.checkMempool) {
        // Lazy import: mempool.ts imports this module's window predicate's
        // sibling helpers; a static import here would form a cycle.
        const mempoolModule = await import("src/libs/blockchain/mempool")
        if (await mempoolModule.default.checkTransactionByHash(tx.hash)) {
            return {
                ok: false,
                code: "in_mempool",
                reason: "Transaction already in mempool",
            }
        }
    }

    const signature = await Transaction.validateSignature(txObj, options.sender ?? null)
    if (!signature.success) {
        return { ok: false, code: "signature", reason: signature.message }
    }

    return { ok: true }
}
