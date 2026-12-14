/**
 * The Solana slot of each seat proof this node has read from two agreeing
 * hosts. A seat row keeps its proof's slot (nft_proof_slot), so a challenge
 * or rebind against the seat later does not need the proof back from
 * transaction history, which endpoints prune. The slot is a fact of the
 * Solana transaction, the same on every node that knows it; a node that does
 * not know it leaves the row's slot empty and reads history as before.
 */

const PROVEN_CAP = 10_000
const proven = new Map<string, number>()
let onUnknown: (() => void) | null = null

export function rememberProofSlot(proofTx: string, slot: number): void {
    if (!Number.isSafeInteger(slot) || slot < 0) return
    proven.delete(proofTx)
    if (proven.size >= PROVEN_CAP) proven.delete(proven.keys().next().value as string)
    proven.set(proofTx, slot)
}

export function provenProofSlot(proofTx: string): number | null {
    return proven.get(proofTx) ?? null
}

/** Called by whoever fills the slots of rows taken without one (the backfill). */
export function whenSeatProofSlotUnknown(callback: (() => void) | null): void {
    onUnknown = callback
}

/** A seat was written without its proof's slot. */
export function seatProofSlotUnknown(): void {
    onUnknown?.()
}

export function resetProvenProofSlotsForTesting(): void {
    proven.clear()
    onUnknown = null
}
