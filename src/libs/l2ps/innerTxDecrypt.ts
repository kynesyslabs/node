import type { L2PSTransaction, Transaction } from "@kynesyslabs/demosdk/types"
import { hexToUint8Array, ucrypto } from "@kynesyslabs/demosdk/encryption"
import { verifyEd25519Native } from "@/libs/crypto/ed25519Native"
import { PoolBusyError } from "@/libs/blockchain/validation/txValidatorPool.errors"
import { l2psTxSignaturePreimage, txSignaturePreimage } from "@/libs/crypto/txSignaturePreimage"
import { serializeTxContent } from "@/libs/crypto/txContentSerializer"
import Hashing from "@/libs/crypto/hashing"
import type { TxSignatureDomain } from "@/libs/blockchain/validation/txValidator"
import { parseBoundedJson } from "@/libs/network/boundedJson"

/** The part of an SDK `L2PS` instance a decrypt needs. */
export interface InnerTxDecryptor {
    decryptTx(
        encryptedTx: L2PSTransaction,
        options?: { chainId?: number },
    ): Promise<Transaction>
    /** AES-GCM open of a payload sealed with a per-call nonce (SDK `L2PS.decryptBytes`). */
    decryptBytes?(payload: {
        l2ps_uid: string
        ciphertext: string
        tag: string
        nonce: string
    }): Promise<Uint8Array>
}

/**
 * Why the node opens an envelope.
 *
 * - `admit`: the node is deciding whether to take the inner transaction (RPC
 *   admission, the confirm balance check, a row synced from a peer that the
 *   aggregator is about to settle). Its signature must cover exactly the
 *   preimage an L1 transaction admitted now must cover.
 * - `stored`: the node reads a row it already took (queued-transfer totals,
 *   account history). Either preimage is accepted once the fork is active, so
 *   a row admitted with a legacy signature before activation still opens.
 *
 * Once signatureDomain is active, both also accept an inner transaction
 * signed for its subnet only (`l2psTxSignaturePreimage`).
 */
export type InnerTxUse = "admit" | "stored"

export const INNER_TX_NOT_DOMAIN_SIGNED =
    "Decrypted transaction signature does not cover this chain's signature domain"
export const INNER_TX_SIGNATURE_DOES_NOT_VERIFY = "Decrypted transaction signature does not verify"
export const L2PS_ENVELOPE_WITHOUT_NONCE = "L2PS envelope without a per-call nonce is refused"

/** Inner transactions opened under the L2PS domain, with the domain they were verified under. */
const l2psDomainSigned = new WeakMap<object, TxSignatureDomain>()

/**
 * The signature domain `inner` was verified under when `decryptInnerTx`
 * opened it as signed for its subnet only, else undefined (the L1 rule).
 */
export function innerTxSignatureDomain(inner: object): TxSignatureDomain | undefined {
    return l2psDomainSigned.get(inner)
}

/**
 * Decrypt an L2PS envelope and check its inner transaction's signature by the
 * rule L1 admission applies to the block it would land in.
 *
 * Judged at the tip plus one with the genesis chain id, as
 * `Transaction.validateSignature` judges an L1 transaction. No validator
 * decrypts an inner transaction when it checks a block: a settled batch is
 * judged by its settlement signatures, which bind the genesis chain id, and
 * its proof. So this rule decides only what a member takes, and cannot split
 * validators.
 *
 * Before activation the SDK is given no chain id, so only the legacy preimage
 * verifies, exactly as before. After activation the node judges the signature
 * itself, whichever preimages the installed SDK accepts (they changed between
 * SDK releases): the domain form is accepted for every use, the legacy form
 * only for `stored`, and a signature over
 * `demos-l2ps:v1:<chainId>:<l2ps_uid>:<hash>` for the envelope's subnet is
 * accepted and recorded ({@link innerTxSignatureDomain}).
 */
export async function decryptInnerTx(
    l2ps: InnerTxDecryptor,
    encryptedTx: L2PSTransaction,
    use: InnerTxUse = "admit",
): Promise<Transaction> {
    // Loaded on first use: the gate reads shared state, which pulls in the
    // whole node, and the L2PS RPC handler must stay importable without it.
    const { pendingTxSignatureContext } = await import("@/forks/signatureDomainGate")
    const context = pendingTxSignatureContext()
    if (use !== "admit" || !isEnvelope(encryptedTx)) {
        // Not judged from memory: a row already taken is read whatever its
        // size, and a transaction that is not an envelope is refused by the
        // SDK before any decryption.
        return await openInnerTx(l2ps, encryptedTx, use, context)
    }
    // What the node is asked to take is bounded and judged once: the
    // decryption runs on the main thread, and an envelope that failed for
    // this subnet instance fails the same way again under the same rule.
    const sealed = JSON.stringify(envelopePayload(encryptedTx) ?? null) ?? ""
    if (sealed.length > L2PS_ENVELOPE_MAX_CHARS) {
        throw new Error(`${L2PS_ENVELOPE_TOO_LARGE} (${sealed.length} characters, at most ${L2PS_ENVELOPE_MAX_CHARS})`)
    }
    const key = Hashing.sha256(`${context.active}:${context.chainId}:${sealed}`)
    let refused = refusedEnvelopes.get(l2ps)
    const seen = refused?.get(key)
    const now = Date.now()
    if (seen && now - seen.at < L2PS_REFUSED_ENVELOPE_TTL_MS) throw new Error(seen.reason)
    try {
        return await openInnerTx(l2ps, encryptedTx, use, context)
    } catch (error) {
        // A full verify pool says nothing about the envelope.
        if (error instanceof PoolBusyError) throw error
        if (!refused) {
            refused = new Map()
            refusedEnvelopes.set(l2ps, refused)
        }
        refused.delete(key)
        refused.set(key, { reason: error instanceof Error ? error.message : String(error), at: now })
        while (refused.size > L2PS_REFUSED_ENVELOPES_KEPT) {
            refused.delete(refused.keys().next().value as string)
        }
        throw error
    }
}

/**
 * Most characters an envelope's payload (`data[1]`) takes as JSON when the
 * node is asked to take it. An inner transaction is one native send; this
 * leaves it tens of kilobytes.
 */
export const L2PS_ENVELOPE_MAX_CHARS = 64 * 1024
export const L2PS_ENVELOPE_TOO_LARGE = "L2PS envelope is too large"
/** Refused envelopes remembered per subnet instance, oldest dropped first. */
export const L2PS_REFUSED_ENVELOPES_KEPT = 4096
/** How long a refusal is remembered; a reloaded subnet key gets a new instance anyway. */
export const L2PS_REFUSED_ENVELOPE_TTL_MS = 10 * 60_000

/**
 * Subnet instance → envelope key (payload and signature rule) → why it was
 * refused. Keyed by instance because the subnet key decides the outcome as
 * much as the payload: the same payload opened with another subnet's
 * instance must not count against its own.
 */
let refusedEnvelopes = new WeakMap<object, Map<string, { reason: string; at: number }>>()

/** Forgets refused envelopes; tests start each case from none. */
export function resetRefusedEnvelopes(): void {
    refusedEnvelopes = new WeakMap()
}

/** The outer shape the SDK checks before it decrypts anything. */
function isEnvelope(tx: L2PSTransaction): boolean {
    const data = tx?.content?.data as unknown
    return tx?.content?.type === "l2psEncryptedTx" && Array.isArray(data) && data[0] === "l2psEncryptedTx"
}

async function openInnerTx(
    l2ps: InnerTxDecryptor,
    encryptedTx: L2PSTransaction,
    use: InnerTxUse,
    { active, chainId }: { active: boolean; chainId: number },
): Promise<Transaction> {
    const uid = envelopePayload(encryptedTx)?.l2ps_uid
    // The node opens a sealed envelope and checks the inner signature itself:
    // the SDK's decryptTx verifies with the pure-JS library on the main
    // thread, and one DemosWork script may open dozens of envelopes.
    // Only an envelope of the outer shape the SDK checks is opened here:
    // anything else goes to the SDK, which refuses it before decrypting, and
    // never reaches the size bound and refusal memory above.
    const opened = isEnvelope(encryptedTx) ? await openSealed(l2ps, encryptedTx) : null
    if (opened && "refused" in opened) throw new Error(`Decryption failed: ${opened.refused}`)
    let inner: Transaction
    if (opened && "tx" in opened) {
        inner = opened.tx
    } else {
        if (use === "admit" && isEnvelope(encryptedTx) && envelopePayload(encryptedTx)?.nonce === undefined) {
            throw new Error(L2PS_ENVELOPE_WITHOUT_NONCE)
        }
        // Not sealed with a per-call nonce: a row stored before per-call
        // nonces opens as it always did, and under the fork the node's rule
        // still decides.
        if (!active) return await l2ps.decryptTx(encryptedTx)
        inner = await l2ps.decryptTx(encryptedTx, { chainId })
    }
    if (!active) {
        if (!(await signedOver(inner, txSignaturePreimage(inner.hash, chainId, false)))) {
            throw new Error(INNER_TX_SIGNATURE_DOES_NOT_VERIFY)
        }
        return inner
    }
    const form = await signedForm(inner, chainId, uid)
    // The SDK checked its signature already: then the form is what fails.
    if (!form) throw new Error(opened ? INNER_TX_SIGNATURE_DOES_NOT_VERIFY : INNER_TX_NOT_DOMAIN_SIGNED)
    return accepted(inner, form, use, chainId, uid)
}

type SignedForm = "domain" | "subnet" | "legacy"

/** Which preimage `inner` is signed over, or null when none this node accepts. */
async function signedForm(inner: Transaction, chainId: number, uid: unknown): Promise<SignedForm | null> {
    if (typeof inner?.hash !== "string") return null
    if (await signedOver(inner, txSignaturePreimage(inner.hash, chainId, true))) return "domain"
    if (typeof uid === "string" && (await signedOver(inner, l2psTxSignaturePreimage(inner.hash, chainId, uid)))) {
        return "subnet"
    }
    if (await signedOver(inner, txSignaturePreimage(inner.hash, chainId, false))) return "legacy"
    return null
}

function accepted(
    inner: Transaction,
    form: SignedForm,
    use: InnerTxUse,
    chainId: number,
    uid: unknown,
): Transaction {
    if (form === "legacy" && use === "admit") throw new Error(INNER_TX_NOT_DOMAIN_SIGNED)
    if (form === "subnet") l2psDomainSigned.set(inner, { active: true, chainId, l2psUid: uid as string })
    return inner
}

function envelopePayload(encryptedTx: L2PSTransaction): Record<string, unknown> | undefined {
    const payload = (encryptedTx.content?.data as unknown[] | undefined)?.[1]
    return payload !== null && typeof payload === "object" ? (payload as Record<string, unknown>) : undefined
}

/**
 * The inner transaction of an envelope sealed with a per-call nonce, when its
 * hash is the envelope's `original_hash` and its content hashes to it, or
 * why not. Null when the envelope is not of that kind (or the decryptor
 * cannot open it). The signature is not checked here.
 */
async function openSealed(
    l2ps: InnerTxDecryptor,
    encryptedTx: L2PSTransaction,
): Promise<{ tx: Transaction } | { refused: string } | null> {
    const payload = envelopePayload(encryptedTx)
    const { l2ps_uid, encrypted_data, tag, nonce } = payload ?? {}
    if (!l2ps.decryptBytes || typeof nonce !== "string") return null
    if (typeof l2ps_uid !== "string" || typeof encrypted_data !== "string" || typeof tag !== "string") {
        return { refused: "malformed sealed payload" }
    }
    let inner: Transaction
    try {
        const bytes = await l2ps.decryptBytes({ l2ps_uid, ciphertext: encrypted_data, tag, nonce })
        // A byte order mark is kept, as the SDK's decoder keeps it: JSON
        // then refuses it.
        inner = parseBoundedJson<Transaction>(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes))
    } catch (error) {
        return { refused: error instanceof Error ? error.message : String(error) }
    }
    if (typeof inner?.hash !== "string" || inner.hash !== payload?.original_hash) {
        return { refused: "Decrypted transaction hash mismatch" }
    }
    // The two forms decryptTx accepts: before and after osDenomination.
    const hashes = [false, true].some(postFork => {
        try {
            return Hashing.sha256(serializeTxContent(inner.content, postFork)) === inner.hash
        } catch {
            return false
        }
    })
    return hashes ? { tx: inner } : { refused: "Decrypted transaction content does not match its hash" }
}

/**
 * Whether `tx.content.from` signed `message` with `tx.signature`: ed25519
 * through node:crypto, any other algorithm in a verify worker when the pool
 * runs (PoolBusyError when the pool is full or does not answer, which is not
 * a verdict).
 */
async function signedOver(tx: Transaction, message: Uint8Array): Promise<boolean> {
    let publicKey: Uint8Array
    let signature: Uint8Array
    try {
        publicKey = hexToUint8Array(tx.content.from as string)
        signature = hexToUint8Array(tx.signature.data)
    } catch {
        return false
    }
    if (tx.signature.type === "ed25519") return verifyEd25519Native(message, signature, publicKey)
    const signed = { algorithm: tx.signature.type, message, publicKey, signature }
    const { default: TxValidatorPool } = await import("@/libs/blockchain/validation/txValidatorPool")
    const pool = TxValidatorPool.getInstance()
    if (pool.isRunning()) {
        try {
            return await pool.verifyUnlessBusy(signed)
        } catch (error) {
            // The worker answers false for a key or signature it cannot
            // read; a rejection (full lane, timeout, crash) is no verdict,
            // and every caller retries a PoolBusyError without caching it.
            if (error instanceof PoolBusyError) throw error
            throw Object.assign(new PoolBusyError(), { cause: error })
        }
    }
    try {
        return await ucrypto.verify(signed)
    } catch {
        // A malformed key or signature, or an unknown algorithm, is a
        // signature that does not verify.
        return false
    }
}
