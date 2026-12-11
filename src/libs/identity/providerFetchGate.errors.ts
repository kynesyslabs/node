/** A provider lookup refused because the caller has no fetch left. */
export class ProviderRateLimitedError extends Error {
    constructor(readonly retryAfterMs: number) {
        super("Rate limit exceeded")
        this.name = "ProviderRateLimitedError"
    }
}
