import type { IWeb2Result, RPCResponse } from "@kynesyslabs/demosdk/types"
import { DAHRFactory } from "src/features/web2/dahr/DAHRFactory"
import { validateAndNormalizeHttpUrl } from "src/features/web2/validator"
import {
    bodyMatchesResponseHash,
    headersMatchResponseHash,
    responseMetadataHash,
    type SignedWeb2Result,
} from "src/features/web2/dahr/responseMatch"

/**
 * The reply for a web2Request broadcast whose response this node already
 * fetched and attested in the same session, or null when there is none and
 * the request must be fetched again. Fetching again would repeat a request
 * the origin may not treat as idempotent, and the tx records the first
 * response either way.
 */
export function attestedWeb2Response(
    sessionId: unknown,
    raw: { url?: unknown; method?: unknown } | undefined,
    claimed: unknown,
): RPCResponse | null {
    if (typeof sessionId !== "string" || typeof raw?.url !== "string") {
        return null
    }
    const validation = validateAndNormalizeHttpUrl(raw.url)
    if (!validation.ok) return null
    const dahr = DAHRFactory.instance.getDAHR(sessionId)
    const attested = dahr?.takeAttestedResponse(
        validation.normalizedUrl,
        String(raw.method),
        claimed,
    )
    return attested
        ? { result: 200, response: attested, require_reply: false, extra: null }
        : null
}

/**
 * Whether the result a web2Request tx carries is the response `fetched`:
 * none carried, or the same status, hashes and signed response. A tx's result
 * is what the chain records as attested.
 */
export function claimedResultMatches(claimed: unknown, fetched: unknown, targetUrl: unknown): boolean {
    if (claimed === undefined || claimed === null) return true
    if (typeof claimed !== "object" || !fetched || typeof fetched !== "object") return false
    if (typeof targetUrl !== "string") return false
    const validation = validateAndNormalizeHttpUrl(targetUrl)
    if (!validation.ok) return false
    const c = claimed as SignedWeb2Result
    const f = fetched as Partial<IWeb2Result>
    const claimedMetadata = responseMetadataHash(c)
    return (
        typeof f.responseHash === "string" &&
        c.status === f.status &&
        c.responseHash === f.responseHash &&
        c.responseHeadersHash === f.responseHeadersHash &&
        headersMatchResponseHash(c.headers, f.responseHeadersHash) &&
        c.targetUrl === validation.normalizedUrl &&
        (f.requestHash === undefined || c.requestHash === f.requestHash) &&
        bodyMatchesResponseHash(c) &&
        claimedMetadata !== null &&
        claimedMetadata === responseMetadataHash(f)
    )
}
