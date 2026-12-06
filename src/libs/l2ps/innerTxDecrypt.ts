import type { L2PSTransaction, Transaction } from "@kynesyslabs/demosdk/types"
import { hexToUint8Array, ucrypto } from "@kynesyslabs/demosdk/encryption"
import { isRefusedEd25519 } from "@/libs/crypto/ed25519Refusal"
import { l2psTxSignaturePreimage, txSignaturePreimage } from "@/libs/crypto/txSignaturePreimage"
import { serializeTxContent } from "@/libs/crypto/txContentSerializer"
import Hashing from "@/libs/crypto/hashing"
import type { TxSignatureDomain } from "@/libs/blockchain/validation/txValidator"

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

/**
 * The text of the SDK's refusal of an inner transaction's signature, which
 * `openL2psDomainSigned` keys on. SDK 4.0.24 throws "Decrypted transaction
 * signature does not verify" (`build/l2ps/l2ps.js:363`), and `decryptTx`
 * wraps it as "Decryption failed: …" (`:312`). innerTxDecrypt.test.ts checks
 * the installed SDK's refusal still contains it: if an SDK update rewords it,
 * the subnet-signed form stops opening (fails closed) and that test fails.
 */
export const SDK_SIGNATURE_REFUSAL = "signature does not verify"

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
 * verifies, exactly as before. After activation the SDK accepts the domain
 * form and the legacy form; for `admit` the legacy form is refused here, as
 * L1 refuses it. After activation an inner transaction signed over
 * `demos-l2ps:v1:<chainId>:<l2ps_uid>:<hash>` is accepted too.
 */
export async function decryptInnerTx(
    l2ps: InnerTxDecryptor,
    encryptedTx: L2PSTransaction,
    use: InnerTxUse = "admit",
): Promise<Transaction> {
    // Loaded on first use: the gate reads shared state, which pulls in the
    // whole node, and the L2PS RPC handler must stay importable without it.
    const { pendingTxSignatureContext } = await import("@/forks/signatureDomainGate")
    const { active, chainId } = pendingTxSignatureContext()
    if (!active) return await l2ps.decryptTx(encryptedTx)
    let inner: Transaction
    try {
        inner = await l2ps.decryptTx(encryptedTx, { chainId })
    } catch (error) {
        const l2psSigned = await openL2psDomainSigned(l2ps, encryptedTx, chainId, error)
        if (l2psSigned) return l2psSigned
        throw error
    }
    if (use === "admit" && !(await signedOver(inner, txSignaturePreimage(inner.hash, chainId, true)))) {
        throw new Error(INNER_TX_NOT_DOMAIN_SIGNED)
    }
    return inner
}

/**
 * The inner transaction of `encryptedTx` when its sender signed it for its
 * subnet only, else null. The SDK's decryptTx knows only the L1 preimages, so
 * this runs only where it refused the signature, and opens only an envelope
 * sealed with a per-call nonce. The hash and content are checked here again.
 */
async function openL2psDomainSigned(
    l2ps: InnerTxDecryptor,
    encryptedTx: L2PSTransaction,
    chainId: number,
    error: unknown,
): Promise<Transaction | null> {
    if (!String((error as Error)?.message).includes(SDK_SIGNATURE_REFUSAL)) return null
    const payload = (encryptedTx.content?.data as unknown[] | undefined)?.[1] as
        | Record<string, unknown>
        | undefined
    const { l2ps_uid, encrypted_data, tag, nonce } = payload ?? {}
    if (
        !l2ps.decryptBytes ||
        typeof l2ps_uid !== "string" ||
        typeof encrypted_data !== "string" ||
        typeof tag !== "string" ||
        typeof nonce !== "string"
    ) {
        return null
    }
    try {
        const bytes = await l2ps.decryptBytes({ l2ps_uid, ciphertext: encrypted_data, tag, nonce })
        const inner = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as Transaction
        if (typeof inner?.hash !== "string" || inner.hash !== payload?.original_hash) return null
        // The two forms decryptTx accepts: before and after osDenomination.
        const hashes = [false, true].some(postFork => Hashing.sha256(serializeTxContent(inner.content, postFork)) === inner.hash)
        if (!hashes) return null
        if (!(await signedOver(inner, l2psTxSignaturePreimage(inner.hash, chainId, l2ps_uid)))) return null
        l2psDomainSigned.set(inner, { active: true, chainId, l2psUid: l2ps_uid })
        return inner
    } catch {
        // Authentication, parse or serialization failure: not such an envelope.
        return null
    }
}

/** Whether `tx.content.from` signed `message` with `tx.signature`. */
async function signedOver(tx: Transaction, message: Uint8Array): Promise<boolean> {
    try {
        const publicKey = hexToUint8Array(tx.content.from as string)
        const signature = hexToUint8Array(tx.signature.data)
        if (tx.signature.type === "ed25519" && isRefusedEd25519(publicKey, signature)) {
            return false
        }
        return await ucrypto.verify({
            algorithm: tx.signature.type,
            message,
            publicKey,
            signature,
        })
    } catch {
        // A malformed key or signature, or an unknown algorithm, is a
        // signature that does not verify.
        return false
    }
}
