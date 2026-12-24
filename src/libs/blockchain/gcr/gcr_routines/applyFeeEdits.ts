import type { GCREditBalance, Transaction } from "@kynesyslabs/demosdk/types"

import { isForkActive } from "@/forks/forkGates"
import { feePayer } from "@/libs/blockchain/validation/feePayer"
import { chargedFromShippedFee } from "@/libs/blockchain/validation/legacyGas"
import { getSharedState } from "@/utilities/sharedState"
import { generateFeeDistributionEdits } from "./feeDistribution"

/**
 * Epic #21 #204: derive the gasFeeSeparation fee-distribution edits for a tx
 * at APPLY time, from the SDK-shipped `transaction_fee`. Returns [] when the
 * fork is inactive, the tx is not charged from its shipped fee
 * ({@link chargedFromShippedFee}), or no fee is owed. Pure +
 * deterministic across nodes (same shipped fee + same fee-distribution config
 * => same edits), so applied state never diverges. rpc_address is null at this
 * stage (rpc share folds to treasury); BFT-committed rpc routing is a
 * follow-up. Mirrors the pre-#204 prepend that confirmTransaction used to do,
 * moved here so the gossiped tx stays byte-identical to the signed one.
 */
export function deriveFeeEditsForApply(tx: Pick<Transaction, "content" | "hash">, quiet = false): GCREditBalance[] {
    if (!chargedFromShippedFee(tx)) return []
    if (!isForkActive("gasFeeSeparation", getSharedState.lastBlockNumber ?? 0)) {
        return []
    }
    const fee = tx.content.transaction_fee
    if (!fee) return []
    // Under feePayerBinding the account whose nonce the tx spends. One that
    // cannot be resolved gets no fee edits, like a tx without a fee, and the
    // edit check refuses the tx (verifyGcrEditsMatch).
    const senderAddress = feePayer(tx)
    if (senderAddress === null) return []
    // Derive the fee edits from the SDK-shipped transaction_fee — the SAME
    // source verifyGcrEditsMatch regenerates from at apply, so the injected
    // edits and the binding check agree. (Number() handles the OS-string wire
    // shape: "1000000000" -> 1000000000.) The shipped fee was already bound to
    // the node's computed total at ingress (applyGasFeeSeparation), so a forged
    // / underpaid fee cannot reach here. rpc_address is null at the RC stage ->
    // the rpc share folds to treasury deterministically (BFT-committed rpc
    // routing is the mainnet follow-up).
    return generateFeeDistributionEdits({
        senderAddress,
        rpcAddress: fee.rpc_address ?? null,
        networkFee: Number(fee.network_fee),
        rpcFee: Number(fee.rpc_fee),
        additionalFee: Number(fee.additional_fee),
        txHash: tx.hash ?? "",
        isRollback: false,
        quiet,
    })
}
