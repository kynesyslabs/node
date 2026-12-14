import {
    type RelaySignatureVerifier,
    verifyRelaySignatureHere,
} from "./systemRelayTx"
import TxValidatorPool from "./txValidatorPool"

/**
 * A relay signature check in a pool worker, by the same unified verify; on
 * this thread when no worker can run it, so a local fault never refuses a
 * batch other members pool.
 */
export const verifyRelayInPool: RelaySignatureVerifier = async signed => {
    try {
        // Merge and sync verification: off the lane outside requests fill.
        return await TxValidatorPool.getInstance().verify(
            signed as Parameters<TxValidatorPool["verify"]>[0],
            "consensus",
        )
    } catch {
        return await verifyRelaySignatureHere(signed)
    }
}
