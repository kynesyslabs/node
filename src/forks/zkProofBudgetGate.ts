import { getSharedState } from "@/utilities/sharedState"
import { isForkActive } from "./forkGates"

/**
 * Whether block application holds a block to ZK_PROOF_CHECKS_PER_BLOCK
 * attestation proof checks. Apply-time rules may only change at a fork
 * height, or a node replaying old blocks would store different state; judged
 * at the tip like the other apply-time gates.
 */
export function zkProofBudgetActiveAtApply(): boolean {
    return isForkActive("zkProofBudget", getSharedState.lastBlockNumber ?? 0)
}
