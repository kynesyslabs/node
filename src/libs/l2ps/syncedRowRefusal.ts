import type { L2PSTransaction } from "@kynesyslabs/demosdk/types"
import Transaction from "src/libs/blockchain/transaction"
import ParallelNetworks from "@/libs/l2ps/parallelNetworks"
import { decryptInnerTx, innerTxSignatureDomain } from "@/libs/l2ps/innerTxDecrypt"
import { isValidL2PSTxHash } from "@/libs/l2ps/txHash"
import { PoolBusyError } from "@/libs/blockchain/validation/txValidatorPool.errors"

/**
 * Throws when a row cannot be judged now (a state read failed); the caller
 * asks for it again rather than drop it.
 *
 * Why a row a peer sent in L2PS sync is not a transaction of subnet
 * `l2psUid`, or null. Synced rows are stored as processed, so each is held
 * to what a submission is (handleL2PS): it names the subnet, decrypts with
 * its key, carries a valid inner signature and decrypts to `originalHash`.
 */
export async function syncedL2PSRowRefusal(
    l2psUid: string,
    l2psTx: L2PSTransaction,
    originalHash: unknown,
): Promise<string | null> {
    const payload = l2psTx?.content?.data?.[1] as { l2ps_uid?: unknown; original_hash?: unknown } | undefined
    if (!payload || payload.l2ps_uid !== l2psUid) return "row does not name this subnet"
    if (!isValidL2PSTxHash(l2psTx.hash)) return "malformed hash"
    if (typeof originalHash !== "string" || payload.original_hash !== originalHash) {
        return "original hash missing or differs from the payload's"
    }
    const networks = ParallelNetworks.getInstance()
    const instance = (await networks.getL2PS(l2psUid)) ?? (await networks.loadL2PS(l2psUid))
    if (!instance) return "subnet not joined"
    let inner
    try {
        inner = await decryptInnerTx(instance, l2psTx, "admit")
    } catch (e) {
        // Busy is "cannot judge now", as for the signature check below.
        if (e instanceof PoolBusyError) throw e
        return `does not decrypt: ${e instanceof Error ? e.message : String(e)}`
    }
    if (!inner?.content?.from) return "decrypted transaction has no sender"
    // The checks confirmTx makes, without the confirmation it signs.
    const structured = Transaction.structured(inner)
    if (!structured.valid) return structured.message
    const signed = await Transaction.validateSignature(inner, inner.content.from, innerTxSignatureDomain(inner))
    // Busy is "cannot judge now": the row is fetched again, not refused.
    if (signed.busy) throw new Error(signed.message)
    if (!signed.success) return signed.message || "inner signature does not verify"
    if (!Transaction.isCoherent(inner)) return "inner transaction hash mismatch"
    if (inner.hash !== originalHash) return "decrypted hash differs from the original hash"
    return null
}
