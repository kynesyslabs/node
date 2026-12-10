/**
 * The pairings ZK attestation admission runs (an attestation sent to the RPC, gossiped or merged into the pool). Block
 * apply checks every proof again and is metered by `zkProofBudget`, not here. A pairing takes 20-30 ms of the main
 * thread and the verifier runs them one at a time, so at most ZK_ADMISSION_PAIRINGS_AT_ONCE wait on or run in it, and
 * pairings start at ZK_ADMISSION_PAIRINGS_PER_SECOND with a burst of ZK_ADMISSION_PAIRING_BURST; past either the
 * attestation is refused unchecked, retryable. An attestation whose pairing failed is refused again without one until
 * the tip moves. Slots are taken after the nullifier and root reads, so an attestation they refuse costs no pairing.
 */
import { createHash } from "crypto"
import {
    ZK_ADMISSION_PAIRINGS_AT_ONCE,
    ZK_ADMISSION_PAIRINGS_PER_SECOND,
    ZK_ADMISSION_PAIRING_BURST,
    ZK_REFUSED_ATTESTATIONS_KEPT,
} from "@/utilities/constants"
import { getSharedState } from "@/utilities/sharedState"

export const PAIRING_BUSY = "this node is verifying other ZK attestations; send the transaction again shortly"
export const PAIRING_REFUSED = "this node refused this ZK attestation's proof at this block; it is not verified again"

let running = 0
let tokens = ZK_ADMISSION_PAIRING_BURST
let refilledAt = performance.now()
/** Attestation key → the tip its pairing failed at, oldest first. */
const refused = new Map<string, number>()

/** The attestation's proof and public signals, hashed. */
export function attestationKey(proof: unknown, publicSignals: unknown): string {
    return createHash("sha256").update(JSON.stringify([proof, publicSignals])).digest("hex")
}

function tip(): number {
    return getSharedState.lastBlockNumber ?? 0
}

/** Why the attestation behind `key` is refused without a pairing, or null. */
export function refusedPairing(key: string): string | null {
    return refused.get(key) === tip() ? PAIRING_REFUSED : null
}

function refill(): void {
    const now = performance.now()
    tokens = Math.min(ZK_ADMISSION_PAIRING_BURST, tokens + ((now - refilledAt) / 1000) * ZK_ADMISSION_PAIRINGS_PER_SECOND)
    refilledAt = now
}

/** A pairing slot for the attestation behind `key`, whose `end` frees it and keeps a failed pairing; or why there is none. */
export type PairingSlot = { ok: true; end: (failed: boolean) => void } | { ok: false; reason: string }

export function startPairing(key: string): PairingSlot {
    refill()
    if (running >= ZK_ADMISSION_PAIRINGS_AT_ONCE || tokens < 1) return { ok: false, reason: PAIRING_BUSY }
    tokens -= 1
    running++
    const at = tip()
    let ended = false
    return {
        ok: true,
        end: failed => {
            if (ended) return
            ended = true
            running--
            if (!failed) return
            refused.delete(key)
            refused.set(key, at)
            if (refused.size > ZK_REFUSED_ATTESTATIONS_KEPT) refused.delete(refused.keys().next().value as string)
        },
    }
}

/** Empties the budget's state, for tests. */
export function resetPairingAdmissionForTesting(): void {
    running = 0
    tokens = ZK_ADMISSION_PAIRING_BURST
    refilledAt = performance.now()
    refused.clear()
}
