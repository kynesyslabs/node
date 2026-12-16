
/**
 * Example of the validation phase object
 * {
 *  waitStatus: true,
 *  currentPhase: 2,
 *  phases: {
 *      0: ["enteredConsensus", true],
 *      1: ["exchangedMempool", true],
 *      2: ["mergedMempool", false],
 *      3: ["forgedBlock", false],
 *      4: ["votedOnBlock", false],
 *      5: ["readyToEndConsensus", false]
 *  },
 *  blockReferenced: 14
 * }
 */

// The status of each phase of the consensus
export type ValidationPhaseStatus =
    | "enteredConsensus"
    | "synchronizedTime"
    | "mergedMempool"
    | "appliedGCR"
    | "forgedBlock"
    | "votedOnBlock"
    | "readyToEndConsensus"

// Each shard member has a validation phase object used to track the progress of the consensus
export interface ValidationPhase {
    waitStatus: boolean
    currentPhase: number
    phases: {
        [key: number]: [ValidationPhaseStatus, boolean]
    }
    blockReferenced: number
}

// Each shard member's validation phase object is initialized with the below values
export const emptyValidationPhase: ValidationPhase = {
    waitStatus: false,
    currentPhase: 0,
    phases: {
        1: ["enteredConsensus", false],
        2: ["synchronizedTime", false],
        3: ["mergedMempool", false],
        4: ["appliedGCR", false],
        5: ["forgedBlock", false],
        6: ["votedOnBlock", false],
        7: ["readyToEndConsensus", false],
        // IMPORTANT: If you add a new phase, update SecretaryManager.receiveValidatorPhase
        // to use the new phase number for checking the last step
    },
    blockReferenced: 0,
}

// True when the value is one of the phase numbers keyed in emptyValidationPhase.
export function isKnownPhase(phase: unknown): phase is number {
    return (
        Number.isInteger(phase) &&
        Object.hasOwn(emptyValidationPhase.phases, phase as number)
    )
}

/**
 * Whether a member reported `phase`: it waits at that phase, or it is past it
 * and that phase's report is on record. A member that skipped straight to a
 * later phase did not report this one.
 */
export function hasReportedPhase(state: ValidationPhase, phase: number): boolean {
    if (state.currentPhase === phase) return state.waitStatus
    return state.currentPhase > phase && state.phases[phase]?.[1] === true
}

/**
 * Under `releasedTxSet`, the phase whose greenlight carries the ordered
 * transaction hashes the secretary judged for the round's block. A member
 * reports it once it has judged its own pool.
 */
export const TX_SET_PHASE = 4

/**
 * The phase a member reports last, once it has voted or found it has
 * nothing to vote on in this attempt. Its release ends the round.
 */
export const LAST_PHASE = 6
