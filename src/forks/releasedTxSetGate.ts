import { blockCapsActive } from "./blockCapsGate"
import { isForkActive } from "./forkGates"

/**
 * Whether block `height` is forged from the transaction list the secretary
 * released for the round. The rule applies only where two others do:
 * `blockCaps`, which bounds the list, and `nonceIntegrity`, under which a
 * transaction carries one nonce edit, so a list names each of its
 * transactions once. Scheduled without either, the fork is treated as
 * dormant by every node alike.
 */
export function releasedTxSetActive(height: number): boolean {
    return (
        isForkActive("releasedTxSet", height) &&
        blockCapsActive(height) &&
        isForkActive("nonceIntegrity", height)
    )
}
