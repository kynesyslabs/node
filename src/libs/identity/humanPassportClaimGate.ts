import type { HumanPassportClaim } from "@/libs/identity/humanPassportClaim"
import {
    HUMAN_PASSPORT_EVM_ADDRESS_REGEX,
    HUMAN_PASSPORT_INVALID_ADDRESS_MESSAGE,
} from "@/libs/identity/tools/constants"
import {
    PROVIDER_CACHE_MAX_ENTRIES,
    PROVIDER_CACHE_TTL_MS,
    PROVIDER_FETCH_BURST,
    PROVIDER_FETCHES_PER_SEC,
    PROVIDER_MAX_TRACKED_CALLERS,
    ProviderFetchGate,
    type ProviderFetchGateOptions,
} from "./providerFetchGate"

/**
 * getHumanPassportClaim is a public read that makes this node call the Human
 * Passport API (with this node's key and quota) every time. A wallet needs
 * one claim per link, so answers are reused for a short while per address,
 * and each caller may make only a few provider fetches a minute; fetching
 * one address for many callers costs a single call.
 */
export const CLAIM_CACHE_TTL_MS = PROVIDER_CACHE_TTL_MS
export const CLAIM_CACHE_MAX_ENTRIES = PROVIDER_CACHE_MAX_ENTRIES
export const CLAIM_FETCH_BURST = PROVIDER_FETCH_BURST
export const CLAIM_FETCHES_PER_SEC = PROVIDER_FETCHES_PER_SEC
export const CLAIM_MAX_TRACKED_CALLERS = PROVIDER_MAX_TRACKED_CALLERS

export type ClaimGateOptions = ProviderFetchGateOptions

export type ClaimGateResult =
    | { claim: HumanPassportClaim }
    | { retryAfterMs: number }

export class HumanPassportClaimGate {
    private readonly gate: ProviderFetchGate<HumanPassportClaim>

    constructor(
        private readonly fetchClaim: (address: string) => Promise<HumanPassportClaim>,
        opts: ClaimGateOptions = {},
    ) {
        this.gate = new ProviderFetchGate(opts)
    }

    /**
     * The claim for `address`, through the provider gate. A malformed address
     * throws before any token is taken: the provider refuses it without a
     * request, so it must not use up the caller's fetches.
     */
    async get(caller: string | readonly string[], address: string): Promise<ClaimGateResult> {
        if (!HUMAN_PASSPORT_EVM_ADDRESS_REGEX.test(address)) {
            throw new Error(HUMAN_PASSPORT_INVALID_ADDRESS_MESSAGE)
        }
        const result = await this.gate.get(caller, address.toLowerCase(), () =>
            this.fetchClaim(address),
        )
        return "value" in result ? { claim: result.value } : result
    }

    /** Drops the cached claim for `address`, so the next read fetches again. */
    forget(address: string): void {
        const key = address.toLowerCase()
        this.gate.forget(cached => cached === key)
    }

    /** Addresses cached; for tests and diagnostics. */
    get cachedCount(): number {
        return this.gate.cachedCount
    }

    /** Callers tracked by the limiter; for tests and diagnostics. */
    get trackedCallers(): number {
        return this.gate.trackedCallers
    }
}

let gate: HumanPassportClaimGate | null = null

/** The node's one gate, fetching through `fetchClaim` on a miss. */
export function humanPassportClaimGate(
    fetchClaim: (address: string) => Promise<HumanPassportClaim>,
): HumanPassportClaimGate {
    gate ??= new HumanPassportClaimGate(fetchClaim)
    return gate
}

/**
 * Admission saw Human Passport report a different claim than a signed read
 * carried: drop the cached one so the next read is current.
 */
export function forgetHumanPassportClaim(address: string): void {
    gate?.forget(address)
}

/** Drops the node's gate; tests start each case from an empty one. */
export function resetHumanPassportClaimGate(): void {
    gate = null
}
