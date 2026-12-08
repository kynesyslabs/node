import {
    ConcurrencyGate,
    GateRejectedError,
    GateTimeoutError,
} from "@/libs/network/utils/concurrencyGate"

/**
 * Admission for the public verifyProof RPC. A Groth16 verification costs tens
 * of milliseconds on the main thread, so each client gets a small burst and a
 * steady rate, and only one verification runs at a time with a short queue;
 * past that the caller is told to come back instead of stalling the node.
 */
export const VERIFY_PROOF_BURST = 5
export const VERIFY_PROOF_PER_SEC = 1
export const VERIFY_PROOF_MAX_CLIENTS = 4096

export type VerifyProofAdmission<T> =
    | { ran: true; value: T }
    | { ran: false; status: 429 | 503; retryAfterMs?: number }

interface Bucket {
    tokens: number
    updatedAt: number
}

export class VerifyProofGate {
    private readonly buckets = new Map<string, Bucket>()
    private readonly slots = new ConcurrencyGate({ maxConcurrent: 1, maxQueue: 8, acquireTimeoutMs: 2000 })

    constructor(private readonly now: () => number = Date.now) {}

    /** Runs `verify` for `client` (its rate-limit subject) if admitted. */
    async run<T>(client: string, verify: () => Promise<T>): Promise<VerifyProofAdmission<T>> {
        const retryAfterMs = this.take(client)
        if (retryAfterMs > 0) return { ran: false, status: 429, retryAfterMs }
        let release: () => void
        try {
            release = await this.slots.acquire()
        } catch (error) {
            if (error instanceof GateRejectedError || error instanceof GateTimeoutError) {
                return { ran: false, status: 503 }
            }
            throw error
        }
        try {
            return { ran: true, value: await verify() }
        } finally {
            release()
        }
    }

    /** 0 when `client` may verify now, else the wait in ms. */
    private take(client: string): number {
        const now = this.now()
        const bucket = this.buckets.get(client) ?? { tokens: VERIFY_PROOF_BURST, updatedAt: now }
        const elapsedSec = Math.max(0, now - bucket.updatedAt) / 1000
        bucket.tokens = Math.min(VERIFY_PROOF_BURST, bucket.tokens + elapsedSec * VERIFY_PROOF_PER_SEC)
        bucket.updatedAt = now
        // Re-inserted so the first key is the least recently seen, dropped at the cap
        this.buckets.delete(client)
        this.buckets.set(client, bucket)
        while (this.buckets.size > VERIFY_PROOF_MAX_CLIENTS) {
            this.buckets.delete(this.buckets.keys().next().value as string)
        }
        if (bucket.tokens < 1) return Math.ceil(((1 - bucket.tokens) / VERIFY_PROOF_PER_SEC) * 1000)
        bucket.tokens -= 1
        return 0
    }
}

let gate: VerifyProofGate | null = null

/** The node's one verifyProof gate. */
export function verifyProofGate(): VerifyProofGate {
    gate ??= new VerifyProofGate()
    return gate
}

/** Drops the node's gate; tests start each case from an empty one. */
export function resetVerifyProofGate(): void {
    gate = null
}
