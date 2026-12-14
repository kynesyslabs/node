/**
 * The pairings ZK attestation admission runs (an attestation sent to the RPC, gossiped or merged into the pool). Block
 * apply checks every proof again and is metered by `zkProofBudget`, not here. A pairing takes 20-30 ms of the main
 * thread and the verifier runs them one at a time, so at most ZK_ADMISSION_PAIRINGS_AT_ONCE wait on or run in it, and
 * pairings start at ZK_ADMISSION_PAIRINGS_PER_SECOND with a burst of ZK_ADMISSION_PAIRING_BURST; past either the
 * attestation is refused unchecked, retryable. An attestation whose pairing failed is refused again without one until
 * the tip moves. Slots are taken after the nullifier and root reads, so an attestation they refuse costs no pairing.
 *
 * Keys are free, so the budget is shared by where an attestation comes from, not by its signer: each RPC client
 * address and each gossip peer takes at most its own share, and attestations relayed by gossip draw on a share of
 * their own, which clients of this node cannot use up. An honest sender keeps a burst of a few attestations. An
 * admission with no source (the consensus mempool merge) draws on the node-wide share alone, as before.
 */
import { createHash } from "crypto"
import {
    ZK_ADMISSION_CALLERS_KEPT,
    ZK_ADMISSION_PAIRINGS_AT_ONCE,
    ZK_ADMISSION_PAIRINGS_PER_CALLER_PER_SECOND,
    ZK_ADMISSION_PAIRINGS_PER_SECOND,
    ZK_ADMISSION_PAIRING_BURST,
    ZK_ADMISSION_PAIRING_CALLER_BURST,
    ZK_ADMISSION_PEER_PAIRINGS_PER_SECOND,
    ZK_ADMISSION_PEER_PAIRING_BURST,
    ZK_REFUSED_ATTESTATIONS_KEPT,
} from "@/utilities/constants"
import { getSharedState } from "@/utilities/sharedState"
import { admissionCaller, type AdmissionCaller } from "@/libs/network/admissionCaller"

export const PAIRING_BUSY = "this node is verifying other ZK attestations; send the transaction again shortly"
export const PAIRING_REFUSED = "this node refused this ZK attestation's proof at this block; it is not verified again"

type Bucket = { tokens: number; at: number; rate: number; burst: number }

const bucket = (rate: number, burst: number): Bucket => ({ tokens: burst, at: performance.now(), rate, burst })

let running = 0
/** Attestations sent to this node's RPC, and those relayed by gossip peers. */
let clients = bucket(ZK_ADMISSION_PAIRINGS_PER_SECOND, ZK_ADMISSION_PAIRING_BURST)
let peers = bucket(ZK_ADMISSION_PEER_PAIRINGS_PER_SECOND, ZK_ADMISSION_PEER_PAIRING_BURST)
/** Each source's own share, least recently used first. */
const callers = new Map<string, Bucket>()
/** Attestation key → the tip its pairing failed at, oldest first. */
const refused = new Map<string, number>()

/**
 * The attestation's proof points and public signals, hashed. The verifier reads
 * the points by name and the shape check fixes `protocol` and `curve`, so field
 * order and an optional `curve` do not make a refused proof a new one.
 */
export function attestationKey(proof: unknown, publicSignals: unknown): string {
    const p = (proof ?? {}) as { pi_a?: unknown; pi_b?: unknown; pi_c?: unknown }
    return createHash("sha256").update(JSON.stringify([p.pi_a, p.pi_b, p.pi_c, publicSignals])).digest("hex")
}

function tip(): number {
    return getSharedState.lastBlockNumber ?? 0
}

/** Why the attestation behind `key` is refused without a pairing, or null. */
export function refusedPairing(key: string): string | null {
    return refused.get(key) === tip() ? PAIRING_REFUSED : null
}

function refill(b: Bucket, now: number): Bucket {
    b.tokens = Math.min(b.burst, b.tokens + ((now - b.at) / 1000) * b.rate)
    b.at = now
    return b
}

function callerBucket(caller: AdmissionCaller, now: number): Bucket {
    const id = `${caller.kind}:${caller.id}`
    const known = callers.get(id)
    if (known) {
        callers.delete(id)
        callers.set(id, known)
        return refill(known, now)
    }
    const fresh = bucket(ZK_ADMISSION_PAIRINGS_PER_CALLER_PER_SECOND, ZK_ADMISSION_PAIRING_CALLER_BURST)
    callers.set(id, fresh)
    if (callers.size > ZK_ADMISSION_CALLERS_KEPT) callers.delete(callers.keys().next().value as string)
    return fresh
}

/** A pairing slot for the attestation behind `key`, whose `end` frees it and keeps a failed pairing; or why there is none. */
export type PairingSlot = { ok: true; end: (failed: boolean) => void } | { ok: false; reason: string }

/** `caller` defaults to the source of the admission running now (admissionCaller). */
export function startPairing(key: string, caller: AdmissionCaller | null = admissionCaller()): PairingSlot {
    if (running >= ZK_ADMISSION_PAIRINGS_AT_ONCE) return { ok: false, reason: PAIRING_BUSY }
    const now = performance.now()
    const shared = refill(caller?.kind === "peer" ? peers : clients, now)
    const own = caller ? callerBucket(caller, now) : null
    if (shared.tokens < 1 || (own && own.tokens < 1)) return { ok: false, reason: PAIRING_BUSY }
    shared.tokens -= 1
    if (own) own.tokens -= 1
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
    clients = bucket(ZK_ADMISSION_PAIRINGS_PER_SECOND, ZK_ADMISSION_PAIRING_BURST)
    peers = bucket(ZK_ADMISSION_PEER_PAIRINGS_PER_SECOND, ZK_ADMISSION_PEER_PAIRING_BURST)
    callers.clear()
    refused.clear()
}
