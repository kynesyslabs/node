import {
    ConcurrencyGate,
    GateRejectedError,
    GateTimeoutError,
} from "@/libs/network/utils/concurrencyGate"

/**
 * Admission for the public verifyProof RPC. A Groth16 verification costs tens
 * of milliseconds on the main thread, which consensus shares. Each client gets
 * a small burst and a steady rate, and all clients together get a node-wide
 * budget, so many addresses cannot add up to more pairings than the node can
 * spare. Only one verification runs at a time with a short queue, each one
 * starting on a fresh turn of the event loop. Past any of these the caller is
 * told to come back instead of stalling the node. A proof that failed is
 * answered again without a pairing: the verification key is fixed, so the
 * same proof and signals always fail.
 */
export const VERIFY_PROOF_BURST = 5
export const VERIFY_PROOF_PER_SEC = 1
export const VERIFY_PROOF_MAX_CLIENTS = 4096
/** Pairings a second for all clients together: about a fifth of one core. */
export const VERIFY_PROOF_NODE_PER_SEC = 8
export const VERIFY_PROOF_NODE_BURST = 16
/** Failed proofs remembered, least recently seen dropped first. */
export const VERIFY_PROOF_FAILED_KEPT = 4096

export type VerifyProofAdmission =
    | { ran: true; value: boolean; cached?: true }
    | { ran: false; status: 429 | 503; retryAfterMs?: number }

interface Bucket {
    tokens: number
    updatedAt: number
}

export class VerifyProofGate {
    private readonly buckets = new Map<string, Bucket>()
    private readonly node: Bucket
    private readonly failed = new Set<string>()
    private readonly slots = new ConcurrencyGate({ maxConcurrent: 1, maxQueue: 8, acquireTimeoutMs: 2000 })

    constructor(private readonly now: () => number = Date.now) {
        this.node = { tokens: VERIFY_PROOF_NODE_BURST, updatedAt: now() }
    }

    /**
     * Runs `verify` for `client` (its rate-limit subject) if admitted. `key`
     * names the proof and its signals; a proof `verify` found invalid is
     * answered as invalid from then on without running it.
     */
    async run(client: string, verify: () => Promise<boolean>, key?: string): Promise<VerifyProofAdmission> {
        if (key !== undefined && this.failed.has(key)) {
            this.failed.delete(key)
            this.failed.add(key)
            return { ran: true, value: false, cached: true }
        }
        const retryAfterMs = this.take(client)
        if (retryAfterMs > 0) return { ran: false, status: 429, retryAfterMs }
        const nodeWaitMs = this.takeNode()
        if (nodeWaitMs > 0) return { ran: false, status: 503, retryAfterMs: nodeWaitMs }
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
            // A slot handed over on release resolves as a microtask; without this
            // the queued pairings run back to back with no I/O or timer between.
            await new Promise<void>(resolve => setImmediate(resolve))
            const value = await verify()
            if (!value && key !== undefined) this.remember(key)
            return { ran: true, value }
        } finally {
            release()
        }
    }

    private remember(key: string): void {
        this.failed.add(key)
        while (this.failed.size > VERIFY_PROOF_FAILED_KEPT) {
            this.failed.delete(this.failed.values().next().value as string)
        }
    }

    /** 0 when the node-wide budget has a pairing left, else the wait in ms. */
    private takeNode(): number {
        const now = this.now()
        const elapsedSec = Math.max(0, now - this.node.updatedAt) / 1000
        this.node.tokens = Math.min(VERIFY_PROOF_NODE_BURST, this.node.tokens + elapsedSec * VERIFY_PROOF_NODE_PER_SEC)
        this.node.updatedAt = now
        if (this.node.tokens < 1) return Math.ceil(((1 - this.node.tokens) / VERIFY_PROOF_NODE_PER_SEC) * 1000)
        this.node.tokens -= 1
        return 0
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
