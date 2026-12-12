import type Transaction from "@/libs/blockchain/transaction"
import { buildNodeSignedTx } from "@/libs/blockchain/routines/nodeSignedTx"

/**
 * An `l2ps_hash_update` signed by this node's identity (buildNodeSignedTx),
 * self-directed as the SDK builds it.
 *
 * The SDK builder needs a connected wallet and an RPC this process never
 * connects, which is why every hash update on the launch rehearsal failed
 * with "Wallet not connected".
 */
export function buildNodeHashUpdate(
    l2psUid: string,
    consolidatedHash: string,
    transactionCount: number,
): Promise<Transaction> {
    return buildNodeSignedTx({
        type: "l2ps_hash_update",
        payload: timestamp => ({
            l2ps_uid: l2psUid,
            consolidated_hash: consolidatedHash,
            transaction_count: transactionCount,
            timestamp,
        }),
    })
}
