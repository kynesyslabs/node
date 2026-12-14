/**
 * Token buckets for the tx topic: one per publisher for messages and
 * bytes, plus one global message bucket. Pure and clock-injected so it is
 * testable; the validator owns the single instance.
 */
export interface BucketSpec {
    ratePerSec: number
    burst: number
}

class TokenBucket {
    private tokens: number
    private updatedAt: number
    constructor(
        private readonly spec: BucketSpec,
        now: number,
    ) {
        this.tokens = spec.burst
        this.updatedAt = now
    }
    take(amount: number, now: number): boolean {
        this.refill(now)
        if (this.tokens < amount) return false
        this.tokens -= amount
        return true
    }
    /** Whether `take(amount, now)` would succeed, without charging. */
    has(amount: number, now: number): boolean {
        this.refill(now)
        return this.tokens >= amount
    }
    private refill(now: number): void {
        const elapsed = Math.max(0, now - this.updatedAt) / 1000
        this.tokens = Math.min(
            this.spec.burst,
            this.tokens + elapsed * this.spec.ratePerSec,
        )
        this.updatedAt = now
    }
}

export type RateLimitVerdict = "ok" | "publisher_rate" | "publisher_bytes" | "global_rate"

export interface TxRateLimiterSpec {
    publisherMessages: BucketSpec
    publisherBytes: BucketSpec
    globalMessages: BucketSpec
    /** Idle publishers are forgotten after this long. */
    publisherTtlMs?: number
    maxPublishers?: number
}

export class TxRateLimiter {
    private readonly global: TokenBucket
    private readonly publishers = new Map<
        string,
        { messages: TokenBucket; bytes: TokenBucket; lastSeen: number }
    >()
    private readonly ttlMs: number
    private readonly maxPublishers: number

    constructor(
        private readonly spec: TxRateLimiterSpec,
        private readonly clock: () => number = Date.now,
    ) {
        this.global = new TokenBucket(spec.globalMessages, clock())
        this.ttlMs = spec.publisherTtlMs ?? 10 * 60_000
        this.maxPublishers = spec.maxPublishers ?? 4096
    }

    /**
     * Charge one message of `bytes` from `publisher`. Checks the cheapest
     * bucket first and charges nothing when any bucket refuses, so a
     * rejected message never drains the others.
     */
    admit(publisher: string, bytes: number): RateLimitVerdict {
        const now = this.clock()
        const entry = this.entryFor(publisher, now)
        if (!entry.messages.take(1, now)) return "publisher_rate"
        if (!entry.bytes.take(bytes, now)) {
            entry.messages.take(-1, now)
            return "publisher_bytes"
        }
        if (!this.global.take(1, now)) {
            entry.messages.take(-1, now)
            entry.bytes.take(-bytes, now)
            return "global_rate"
        }
        return "ok"
    }

    /**
     * The verdict `admit` would give right now, charging nothing. Lets the
     * caller refuse an over-budget message before doing expensive work on
     * it, and charge only once the message proves to be the publisher's.
     */
    peek(publisher: string, bytes: number): RateLimitVerdict {
        const now = this.clock()
        const entry = this.entryFor(publisher, now)
        if (!entry.messages.has(1, now)) return "publisher_rate"
        if (!entry.bytes.has(bytes, now)) return "publisher_bytes"
        if (!this.global.has(1, now)) return "global_rate"
        return "ok"
    }

    /**
     * Charge `bytes` to `publisher`'s byte bucket alone, for a message whose
     * count `admit` already took; false, charging nothing, when they do not
     * fit. A negative amount refunds.
     */
    takeBytes(publisher: string, bytes: number): boolean {
        const now = this.clock()
        return this.entryFor(publisher, now).bytes.take(bytes, now)
    }

    /** Check known buckets without creating or refreshing a publisher entry. */
    preflight(publisher?: string, bytes = 0): RateLimitVerdict {
        const now = this.clock()
        const entry = publisher === undefined ? undefined : this.publishers.get(publisher.toLowerCase())
        if (entry && !entry.messages.has(1, now)) return "publisher_rate"
        if (entry && !entry.bytes.has(bytes, now)) return "publisher_bytes"
        return this.global.has(1, now) ? "ok" : "global_rate"
    }

    private entryFor(publisher: string, now: number) {
        const key = publisher.toLowerCase()
        let entry = this.publishers.get(key)
        if (entry) {
            // Moved to the end, so the map stays in last-seen order and the
            // oldest entry is always its first
            this.publishers.delete(key)
        } else {
            if (this.publishers.size >= this.maxPublishers) this.evict(now)
            entry = {
                messages: new TokenBucket(this.spec.publisherMessages, now),
                bytes: new TokenBucket(this.spec.publisherBytes, now),
                lastSeen: now,
            }
        }
        entry.lastSeen = now
        this.publishers.set(key, entry)
        return entry
    }

    /**
     * Drops expired entries from the front, then the oldest if still full:
     * constant work per new publisher, however full the table is.
     */
    private evict(now: number): void {
        for (const [key, entry] of this.publishers) {
            if (now - entry.lastSeen <= this.ttlMs) break
            this.publishers.delete(key)
        }
        if (this.publishers.size >= this.maxPublishers) {
            const oldest = this.publishers.keys().next()
            if (!oldest.done) this.publishers.delete(oldest.value)
        }
    }

    size(): number {
        return this.publishers.size
    }
}
