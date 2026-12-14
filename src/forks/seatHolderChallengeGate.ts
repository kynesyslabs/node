import { getSharedState } from "@/utilities/sharedState"
import { isForkActive } from "./forkGates"

/**
 * Whether `seatHolderChallenge` holds for the block applied on `tip`
 * (block `tip + 1`). Requires `nftValidatorGating` at the same tip.
 */
export function seatHolderChallengeActive(tip: number): boolean {
    return isForkActive("seatHolderChallenge", tip) && isForkActive("nftValidatorGating", tip)
}

/** Whether `seatHolderChallenge` holds for the block applied on the current tip. */
export function seatHolderChallengeAtTip(): boolean {
    return seatHolderChallengeActive(getSharedState.lastBlockNumber ?? 0)
}
