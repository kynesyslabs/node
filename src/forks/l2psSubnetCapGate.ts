import { getSharedState } from "@/utilities/sharedState"
import { isForkActive } from "./forkGates"

/**
 * Whether an account may hold L2PS nonces in at most L2PS_SUBNETS_PER_ACCOUNT
 * subnets. Judged at the tip like `l2psSettlementActive`, by block apply,
 * transfer intake and the aggregator alike.
 */
export function l2psSubnetCapActive(): boolean {
    return isForkActive("l2psSubnetCap", getSharedState.lastBlockNumber ?? 0)
}
