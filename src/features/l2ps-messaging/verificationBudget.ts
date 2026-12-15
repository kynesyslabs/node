/**
 * The node-wide budget of proof verifications for one kind of frame, shared
 * by every client, and what the node remembers of each source's recent
 * proofs. A source is a client address.
 *
 * - The budget refills continuously (a token bucket), so a burst at the end
 *   of one second and the start of the next cannot double it.
 * - A source whose last proof was valid (within PROVEN_SOURCE_MS) may spend
 *   all of it; the others stop at a reserve, so failing proofs cannot hold
 *   the budget at zero for the users who already proved a key.
 * - A source whose proofs failed may spend only a few verifications a
 *   minute on further attempts.
 */

/** How long a valid proof marks its source as proven. */
export const PROVEN_SOURCE_MS = 10 * 60_000
/** Failed proofs one source may have verified per window. */
export const FAILED_PROOFS_PER_SOURCE = 6
const FAILED_PROOF_WINDOW_MS = 60_000

/** Proven and failing sources, each map bounded; the oldest entry goes first. */
export class ProofSources {
    private readonly proven = new Map<string, number>()
    private readonly failures = new Map<string, { count: number; resetAt: number }>()

    constructor(private readonly maxSources: number) {}

    isProven(source: string, now: number): boolean {
        const until = this.proven.get(source)
        if (until === undefined) return false
        if (until > now) return true
        this.proven.delete(source)
        return false
    }

    markProven(source: string, now: number): void {
        this.proven.delete(source)
        bound(this.proven, this.maxSources)
        this.proven.set(source, now + PROVEN_SOURCE_MS)
    }

    /** 0 when the source may have another proof verified, else the ms to wait. */
    failureWait(source: string, now: number): number {
        const window = this.failures.get(source)
        if (!window || window.resetAt <= now) return 0
        return window.count >= FAILED_PROOFS_PER_SOURCE ? window.resetAt - now : 0
    }

    /** A failed proof also ends the source's proven standing. */
    markFailed(source: string, now: number): void {
        this.proven.delete(source)
        const window = this.failures.get(source)
        if (window && window.resetAt > now) {
            window.count++
            return
        }
        this.failures.delete(source)
        bound(this.failures, this.maxSources)
        this.failures.set(source, { count: 1, resetAt: now + FAILED_PROOF_WINDOW_MS })
    }

    clear(): void {
        this.proven.clear()
        this.failures.clear()
    }
}

export class VerificationBudget {
    private tokens: number
    private at: number | null = null

    /**
     * @param perSecond verifications per second for all clients together, and the burst
     * @param reservedForProven tokens only sources with a recent valid proof may spend
     */
    constructor(
        readonly perSecond: number,
        readonly reservedForProven: number,
        private readonly sources: ProofSources,
    ) {
        this.tokens = perSecond
    }

    /** 0 when a verification may run (and is counted), otherwise the ms to wait. */
    take(source: string, now: number): number {
        if (this.at !== null) {
            this.tokens = Math.min(this.perSecond, this.tokens + ((now - this.at) * this.perSecond) / 1000)
        }
        this.at = now
        const proven = this.sources.isProven(source, now)
        if (!proven) {
            const wait = this.sources.failureWait(source, now)
            if (wait > 0) return wait
        }
        const floor = proven ? 0 : this.reservedForProven
        if (this.tokens >= floor + 1) {
            this.tokens -= 1
            return 0
        }
        return Math.max(1, Math.ceil(((floor + 1 - this.tokens) * 1000) / this.perSecond))
    }

    clear(): void {
        this.tokens = this.perSecond
        this.at = null
    }
}

function bound(map: Map<string, unknown>, max: number): void {
    for (const key of map.keys()) {
        if (map.size < max) return
        map.delete(key)
    }
}
