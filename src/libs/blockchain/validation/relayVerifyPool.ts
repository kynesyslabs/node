import type { Transaction } from "@kynesyslabs/demosdk/types"
import type { TxValidationResult } from "./types"
import { transactionRowRefusal } from "./postgresStorable"
import TxValidatorPool, { type PoolLane } from "./txValidatorPool"

/** Check the original row before JSON serialization can turn non-finite numbers into null. */
export async function verifyRelayTxInPool(
    tx: Transaction,
    refuseSmallOrderEd25519: boolean,
    lane: PoolLane = "consensus",
): Promise<TxValidationResult> {
    const unstorable = transactionRowRefusal(tx)
    if (unstorable !== null) return { hash: tx.hash, valid: false, reason: unstorable }

    try {
        return await TxValidatorPool.getInstance().verifyRelayTx(
            tx,
            refuseSmallOrderEd25519,
            lane,
        )
    } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        return {
            hash: tx.hash,
            valid: false,
            undecided: true,
            reason: `relay verification unavailable: ${message}`,
        }
    }
}
