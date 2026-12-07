import { isForkActive } from "./forkGates"

/**
 * Whether a block holds to TLSN_PRESENTATION_CHECKS_PER_BLOCK presentation
 * checks, judged at the tip the block is applied on: activation at H first
 * gates block H + 1.
 */
export function tlsnProofBudgetActiveAt(tip: number): boolean {
    return isForkActive("tlsnProofBudget", tip)
}
