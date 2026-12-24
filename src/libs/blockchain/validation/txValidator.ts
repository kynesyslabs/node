import { Transaction } from "@kynesyslabs/demosdk/types"
import type { SigningAlgorithm } from "@kynesyslabs/demosdk/types"
// Import unifiedCrypto.js directly instead of "@kynesyslabs/demosdk/encryption":
// the package index re-exports zK, which transitively loads ffjavascript →
// web-worker. web-worker auto-runs its workerThread() startup against the host
// worker's workerData and throws TypeError: Cannot destructure property 'mod'
// from null, killing the worker before any handlers run. Going straight to
// unifiedCrypto.js avoids zK (and FHE/SEAL) and keeps this file safe to load
// inside a worker_threads / Bun Worker.
import {
    unifiedCrypto as ucrypto,
    hexToUint8Array,
} from "../../../../node_modules/@kynesyslabs/demosdk/build/encryption/unifiedCrypto.js"
import Hashing from "../../crypto/hashing"
import { isRefusedEd25519 } from "../../crypto/ed25519Refusal"
import { verifyEd25519Native } from "../../crypto/ed25519Native"
import { l2psTxSignaturePreimage, txSignaturePreimage } from "../../crypto/txSignaturePreimage"
import { nonCanonicalAmountRefusal, serializeTxContent } from "../../crypto/txContentSerializer"
import type { PqcIdentityHint, TxValidationResult } from "./types"
import { transactionRowRefusal } from "./postgresStorable"

/**
 * Signature-preimage context, resolved on the main thread (fork config and
 * chain height live there) and threaded in like `isPostFork` is for
 * coherence. Defaulting to inactive keeps any caller that has not been
 * updated on the legacy bytes rather than silently rejecting live traffic.
 */
export interface TxSignatureDomain {
    active: boolean
    chainId: number
    /**
     * Set only for an L2PS inner transaction that `decryptInnerTx` opened
     * under the L2PS domain: its signature covers
     * `l2psTxSignaturePreimage(hash, chainId, l2psUid)`. Never set for an L1
     * transaction.
     */
    l2psUid?: string
    /**
     * Refuse a post-osDenomination body whose amounts are not already the
     * canonical OS strings its hash covers (nonCanonicalAmountRefusal).
     * Always set at admission; for a block, set where `canonicalTxAmounts`
     * is active.
     */
    canonicalAmounts?: boolean
    /**
     * Refuse an ed25519 key of small order and an S that is zero or not
     * below L (isRefusedEd25519). Always set at admission; for a block, set
     * where `ed25519SmallOrderRefusal` is active. Absent, the library decides.
     */
    ed25519SmallOrderRefusal?: boolean
    /**
     * Verify ed25519 signatures through node:crypto instead of the library's
     * pure-JS verify, which holds the thread for milliseconds. The two accept
     * the same signatures once isRefusedEd25519 has run (both check
     * [S]B = R + [k]A on the same bytes, the preimage being UTF-8 text the
     * library round-trips unchanged). Set on the main-thread admission paths.
     */
    ed25519Native?: boolean
}

/** Verifies a non-ed25519 signature somewhere other than the calling thread. */
export type OtherSignatureVerifier = (signed: Parameters<typeof ucrypto.verify>[0]) => Promise<boolean>

const LEGACY_DOMAIN: TxSignatureDomain = { active: false, chainId: 0 }

/**
 * Whether the native verify already refuses a transaction's ed25519
 * signature, so admission can turn it away without the library's pure-JS
 * verify, which holds the main thread for milliseconds and is reached by any
 * caller. Judged: a plain ed25519 transaction signed by its own `from`, and
 * the ed25519 co-signature of a post-quantum transaction, which the full
 * check verifies against `from_ed25519_address` before anything else.
 * Anything else is left to validateTxSignature, as is a signature the native
 * verify accepts.
 */
export function ed25519RefusedNatively(tx: Transaction, domain: TxSignatureDomain): boolean {
    if (domain.l2psUid !== undefined || typeof tx?.signature?.type !== "string") return false
    if (tx.signature.type !== "ed25519") {
        return coSignatureRefusedNatively(tx, domain)
    }
    const from = tx.content?.from
    const fromEd = tx.content?.from_ed25519_address
    if (typeof from !== "string" || typeof fromEd !== "string" || from.toLowerCase() !== fromEd.toLowerCase()) {
        return false
    }
    return refusedNatively(tx, domain, from, tx.signature.data)
}

function coSignatureRefusedNatively(tx: Transaction, domain: TxSignatureDomain): boolean {
    const coSignature = tx.ed25519_signature
    if (coSignature === undefined || coSignature === null || coSignature === "") return false
    const key = tx.content?.from_ed25519_address
    if (typeof key !== "string") return false
    return refusedNatively(tx, domain, key, coSignature)
}

function refusedNatively(tx: Transaction, domain: TxSignatureDomain, key: string, signature: unknown): boolean {
    const hex = /^(?:0x)?[0-9a-fA-F]+$/
    if (typeof signature !== "string" || !hex.test(key) || !hex.test(signature)) return false
    return !verifyEd25519Native(
        txSignaturePreimage(tx.hash, domain.chainId, domain.active),
        hexToUint8Array(signature),
        hexToUint8Array(key),
    )
}

/**
 * Coherence: SHA-256 of the CANONICAL serialization of tx.content === tx.hash.
 *
 * Must use the SAME canonicalization the signer/consensus use
 * (serializeTxContent, shared with the RPC check), or a post-osDenomination
 * tx whose hash was committed over OS-string amounts diverges from a raw
 * JSON.stringify and a legit tx is wrongly rejected — or, worse, one node
 * admits a tx whose hash disagrees with what peers recompute at block time
 * (consensus divergence). Audit H1.
 *
 * `isPostFork` is computed on the MAIN thread (where forkConfig + chain height
 * live) and threaded in, because the worker has neither. Pre-fork
 * (isPostFork=false) the serializer returns JSON.stringify(content) —
 * byte-identical to the legacy behaviour, so re-sync stays safe. No I/O, no
 * logger (worker-safe).
 */
export function validateTxCoherence(
    tx: Transaction,
    isPostFork: boolean,
): TxValidationResult {
    let derivedHash: string
    try {
        derivedHash = Hashing.sha256(serializeTxContent(tx.content, isPostFork))
    } catch (e) {
        // Content the serializer cannot canonicalize (null fee field,
        // malformed amount) is a rejected transaction, not a crashed worker.
        return {
            hash: tx.hash,
            valid: false,
            reason: `Transaction content cannot be serialized: ${e instanceof Error ? e.message : String(e)}`,
        }
    }

    if (derivedHash !== tx.hash) {
        return {
            hash: tx.hash,
            valid: false,
            reason: "Transaction is not coherent",
        }
    }
    return { hash: tx.hash, valid: true }
}

/**
 * Pure signature validation. Same semantics as `TxUtils.validateSignature`
 * (without the optional `sender` argument) but consults `hint` instead of
 * `IdentityManager.getIdentities` for the PQC-no-co-signature branch.
 *
 * Error messages preserved byte-for-byte for downstream consumers.
 */
export async function validateTxSignature(
    tx: Transaction,
    hint: PqcIdentityHint,
    domain: TxSignatureDomain = LEGACY_DOMAIN,
    verifyOther?: OtherSignatureVerifier,
): Promise<TxValidationResult> {
    let ed25519SignatureVerified = false
    const signedBytes =
        domain.l2psUid === undefined
            ? txSignaturePreimage(tx.hash, domain.chainId, domain.active)
            : l2psTxSignaturePreimage(tx.hash, domain.chainId, domain.l2psUid)
    const verify = async (signed: Parameters<typeof ucrypto.verify>[0]): Promise<boolean> => {
        if (signed.algorithm !== "ed25519") {
            return verifyOther ? verifyOther(signed) : ucrypto.verify(signed)
        }
        const publicKey = signed.publicKey as Uint8Array
        const signature = signed.signature as Uint8Array
        if (domain.ed25519SmallOrderRefusal && isRefusedEd25519(publicKey, signature)) return false
        if (domain.ed25519Native) return verifyEd25519Native(signed.message, signature, publicKey)
        return ucrypto.verify(signed)
    }

    if (tx.signature.type !== "ed25519") {
        if (!tx.ed25519_signature) {
            // PQC without co-signature: verify ownership via the prefetched identity record.
            if (!hint) {
                return {
                    hash: tx.hash,
                    valid: false,
                    reason:
                        "Transaction is missing ed25519 signature, and the PQC signer is not added as an identity. Please provide an ed25519 signature or add the PQC signer as an identity for " +
                        tx.content.from_ed25519_address,
                }
            }
            ed25519SignatureVerified = await verify({
                algorithm: "ed25519",
                message: new TextEncoder().encode(hint.address),
                publicKey: hexToUint8Array(tx.content.from_ed25519_address),
                signature: hexToUint8Array(hint.signature),
            })
        } else {
            // PQC with co-signature: verify the supplied ed25519 signature against tx.hash.
            ed25519SignatureVerified = await verify({
                algorithm: "ed25519",
                message: signedBytes,
                publicKey: hexToUint8Array(tx.content.from_ed25519_address),
                signature: hexToUint8Array(tx.ed25519_signature),
            })
        }
    } else {
        // ed25519 path: the signer IS the ed25519 identity, so `from` (the key
        // the main signature is verified against) and `from_ed25519_address`
        // (the recorded ed25519 identity used by downstream identity/IM logic)
        // MUST be the same key. Without this check (audit H2) a tx could be
        // signed by `from` while recording a DIFFERENT `from_ed25519_address`,
        // an identity-confusion: the signer pays but another address is logged
        // as the ed25519 identity. The optional-`sender` ownership precheck in
        // Transaction.validateSignature never runs on this pure gossip path, so
        // enforce equality here. (PQC branches above legitimately differ:
        // `from` is the PQC key, `from_ed25519_address` the ed25519 co-signer.)
        const from = (tx.content.from as string) ?? ""
        const fromEd = (tx.content.from_ed25519_address as string) ?? ""
        if (from.toLowerCase() !== fromEd.toLowerCase()) {
            return {
                hash: tx.hash,
                valid: false,
                reason: "ed25519 tx 'from' does not match 'from_ed25519_address'",
            }
        }
        // The single verify below IS the main signature.
        ed25519SignatureVerified = true
    }

    if (!ed25519SignatureVerified) {
        return {
            hash: tx.hash,
            valid: false,
            reason: "Ed25519 signature verification failed",
        }
    }

    const mainSignatureVerified = await verify({
        algorithm: tx.signature.type as SigningAlgorithm,
        message: signedBytes,
        publicKey: hexToUint8Array(tx.content.from as string),
        signature: hexToUint8Array(tx.signature.data),
    })

    return mainSignatureVerified
        ? { hash: tx.hash, valid: true }
        : {
              hash: tx.hash,
              valid: false,
              reason: "Transaction signature verification failed",
          }
}

/**
 * Full validation pipeline used by `Mempool.receive` and by the re-check of a
 * received or synced block: U+0000 first, then coherence, then signature.
 * Short-circuits on the first failure.
 *
 * The U+0000 check covers only the columns of the transaction's own row: a
 * block carrying one there never committed, so rejecting it cannot reject
 * history. The rest of the body is refused at admission, not here.
 *
 * Never throws: each transaction gets its own verdict. One that cannot be
 * judged is returned as `undecided`, which says nothing about any other
 * transaction.
 */
export async function validateTx(
    tx: Transaction,
    hint: PqcIdentityHint,
    isPostFork: boolean,
    domain: TxSignatureDomain = LEGACY_DOMAIN,
): Promise<TxValidationResult> {
    try {
        const unstorable = transactionRowRefusal(tx)
        if (unstorable !== null) {
            return { hash: tx?.hash, valid: false, reason: unstorable }
        }
        // The row check passes a null signature, which the insert stores as
        // "null"; no signature check can read one.
        if (tx.signature === null) {
            return {
                hash: tx.hash,
                valid: false,
                reason: "Transaction signature is null",
            }
        }
        const coherence = validateTxCoherence(tx, isPostFork)
        if (!coherence.valid) return coherence
        if (isPostFork && domain.canonicalAmounts) {
            const refusal = nonCanonicalAmountRefusal(tx.content)
            if (refusal !== null) return { hash: tx.hash, valid: false, reason: refusal }
        }
        return await validateTxSignature(tx, hint, domain)
    } catch (e) {
        return {
            hash: tx?.hash,
            valid: false,
            undecided: true,
            reason: `Transaction could not be judged: ${e instanceof Error ? e.message : String(e)}`,
        }
    }
}
