/**
 * A gate in front of a paid third-party lookup (Human Passport, Nomis,
 * Ethos) that public reads reach with this node's key and quota. Answers are
 * reused for a short while per lookup key, one fetch serves every caller
 * waiting on the same key, and each caller may make only a few provider
 * fetches a minute. Only a fetch is charged, to every bucket the caller
 * names: a signed call names its key and its address, so a fresh key per call
 * still draws on the address.
 */
export const PROVIDER_CACHE_TTL_MS = 60_000
export const PROVIDER_CACHE_MAX_ENTRIES = 4096
export const PROVIDER_FETCH_BURST = 5
export const PROVIDER_FETCHES_PER_SEC = 0.1
export const PROVIDER_MAX_TRACKED_CALLERS = 4096

export interface ProviderFetchGateOptions {
    now?: () => number
    ttlMs?: number
    maxEntries?: number
    burst?: number
    ratePerSec?: number
    maxCallers?: number
}

export type ProviderFetchResult<T> = { value: T } | { retryAfterMs: number }

interface Bucket {
    tokens: number
    updatedAt: number
}

export class ProviderFetchGate<T> {
    // Map iteration order is insertion order: re-inserting on use makes the
    // first key the least recently used, which is the one dropped at the cap.
    private readonly cache = new Map<string, { value: T; fetchedAt: number }>()
    private readonly inFlight = new Map<string, Promise<T>>()
    private readonly buckets = new Map<string, Bucket>()
    private readonly discardOnSettle = new Set<string>()
    /** The latest fresh() started per key, so an older answer never replaces a newer one. */
    private readonly freshStarted = new Map<string, number>()
    private freshSeq = 0
    private readonly now: () => number
    private readonly ttlMs: number
    private readonly maxEntries: number
    private readonly burst: number
    private readonly ratePerSec: number
    private readonly maxCallers: number

    constructor(opts: ProviderFetchGateOptions = {}) {
        this.now = opts.now ?? Date.now
        this.ttlMs = opts.ttlMs ?? PROVIDER_CACHE_TTL_MS
        this.maxEntries = opts.maxEntries ?? PROVIDER_CACHE_MAX_ENTRIES
        this.burst = opts.burst ?? PROVIDER_FETCH_BURST
        this.ratePerSec = opts.ratePerSec ?? PROVIDER_FETCHES_PER_SEC
        this.maxCallers = opts.maxCallers ?? PROVIDER_MAX_TRACKED_CALLERS
    }

    /**
     * The answer for `key`, from the cache when it is fresh, else from
     * `fetch` when every one of `caller`'s buckets has a fetch left. A failed
     * fetch is not cached.
     */
    async get(
        caller: string | readonly string[],
        key: string,
        fetch: () => Promise<T>,
    ): Promise<ProviderFetchResult<T>> {
        const now = this.now()
        const cached = this.cache.get(key)
        if (cached && now - cached.fetchedAt < this.ttlMs) {
            this.cache.delete(key)
            this.cache.set(key, cached)
            return { value: cached.value }
        }
        if (cached) this.cache.delete(key)

        const pending = this.inFlight.get(key)
        if (pending !== undefined) return { value: await pending }

        const retryAfterMs = this.take(typeof caller === "string" ? [caller] : caller, now)
        if (retryAfterMs > 0) return { retryAfterMs }

        const fetching = fetch()
        this.inFlight.set(key, fetching)
        try {
            const value = await fetching
            if (this.discardOnSettle.delete(key)) return { value }
            this.cache.set(key, { value, fetchedAt: this.now() })
            while (this.cache.size > this.maxEntries) {
                this.cache.delete(this.cache.keys().next().value as string)
            }
            return { value }
        } finally {
            this.inFlight.delete(key)
            this.discardOnSettle.delete(key)
        }
    }

    /**
     * A current answer for `key`, never the cached one, when every one of
     * `caller`'s buckets has a fetch left. The answer then replaces the
     * cached one and those of every key `replaces` matches (by default `key`
     * alone), unless a later fresh() for `key` started meanwhile: its answer
     * is the newer one. Refused, it leaves the cache as it was. For checks
     * that must compare against what the provider reports now, which still
     * spend the same quota as a read.
     */
    async fresh(
        caller: string | readonly string[],
        key: string,
        fetch: () => Promise<T>,
        replaces: (cachedKey: string) => boolean = k => k === key,
    ): Promise<ProviderFetchResult<T>> {
        const retryAfterMs = this.take(typeof caller === "string" ? [caller] : caller, this.now())
        if (retryAfterMs > 0) return { retryAfterMs }
        const started = ++this.freshSeq
        this.freshStarted.set(key, started)
        try {
            const value = await fetch()
            if (this.freshStarted.get(key) !== started) return { value }
            // Reads already in flight for these keys started before this answer
            this.forget(replaces)
            this.cache.set(key, { value, fetchedAt: this.now() })
            while (this.cache.size > this.maxEntries) {
                this.cache.delete(this.cache.keys().next().value as string)
            }
            return { value }
        } finally {
            if (this.freshStarted.get(key) === started) this.freshStarted.delete(key)
        }
    }

    /**
     * Drops every cached answer whose key `matches`, so the next read
     * fetches again; a fetch already running for such a key is not cached.
     * Used when the provider is known to report something newer.
     */
    forget(matches: (key: string) => boolean): void {
        for (const key of [...this.cache.keys()]) {
            if (matches(key)) this.cache.delete(key)
        }
        for (const key of this.inFlight.keys()) {
            if (matches(key)) this.discardOnSettle.add(key)
        }
    }

    /** Keys cached; for tests and diagnostics. */
    get cachedCount(): number {
        return this.cache.size
    }

    /** Callers tracked by the limiter; for tests and diagnostics. */
    get trackedCallers(): number {
        return this.buckets.size
    }

    /**
     * 0 when every one of `callers` may fetch now, and one fetch is taken
     * from each; else the longest wait in ms, and nothing is taken.
     */
    private take(callers: readonly string[], now: number): number {
        const buckets = [...new Set(callers)].map(caller => {
            const bucket = this.buckets.get(caller) ?? { tokens: this.burst, updatedAt: now }
            const elapsedSec = Math.max(0, now - bucket.updatedAt) / 1000
            bucket.tokens = Math.min(this.burst, bucket.tokens + elapsedSec * this.ratePerSec)
            bucket.updatedAt = now
            this.buckets.delete(caller)
            this.buckets.set(caller, bucket)
            return bucket
        })
        // Dropping the least recently seen caller hands it a full bucket
        // later; the cap only keeps the table from growing with every key.
        while (this.buckets.size > this.maxCallers) {
            this.buckets.delete(this.buckets.keys().next().value as string)
        }
        const short = buckets.filter(bucket => bucket.tokens < 1)
        if (short.length > 0) {
            return Math.max(
                ...short.map(bucket => Math.ceil(((1 - bucket.tokens) / this.ratePerSec) * 1000)),
            )
        }
        for (const bucket of buckets) bucket.tokens -= 1
        return 0
    }
}
