import { getSharedState } from "@/utilities/sharedState"
import { isForkActive } from "./forkGates"

/**
 * Whether block application reads a ZK attestation's public signals only in
 * their canonical decimal form. Apply-time rules may only change at a fork
 * height, or a node replaying old blocks would store different state; judged
 * at the tip like the other apply-time gates.
 */
export function zkCanonicalSignalsActiveAtApply(): boolean {
    return isForkActive("zkCanonicalSignals", getSharedState.lastBlockNumber ?? 0)
}
