import { RPCRequest } from "@kynesyslabs/demosdk/types"
import { getSharedState } from "src/utilities/sharedState"
import type { RateLimiter } from "./middleware/rateLimiter"

/** The address an Omni socket reports, without the IPv4-mapped prefix. */
export function normaliseClientIP(ip: string): string {
    return ip.startsWith("::ffff:") ? ip.slice("::ffff:".length) : ip
}

/**
 * Whether an execute request's content is an identity confirmTx. Judged by
 * `content.type`, as everything after it is: the payload tag `data[0]` is the
 * sender's to choose and decides nothing else.
 */
export function isIdentityConfirm(content: any): boolean {
    return (
        content?.extra === "confirmTx" &&
        content?.data?.content?.type === "identity"
    )
}

/**
 * Rate limit identity transactions per IP address per block.
 *
 * @returns Response if rate limit is exceeded, otherwise null
 */
export function handleIdentityTxRateLimit(
    req: Request,
    ip: string,
    payload: RPCRequest,
    rateLimiter: RateLimiter,
) {
    if (rateLimiter.isTrustedInternalRequest(req, ip)) {
        return null
    }

    const ipData = rateLimiter.getEntry("POST", ip)
    if (!ipData) {
        return new Response(
            JSON.stringify({
                error: "Rate limiter: IP address not resolved",
            }),
            { status: 400 },
        )
    }

    if (payload.method !== "execute") {
        return null
    }

    if (!isIdentityConfirm(payload.params?.[0])) {
        return null
    }

    if (!rateLimiter.admitIdentityConfirm(ip)) {
        return new Response(
            JSON.stringify({
                error: "Rate limit exceeded",
                retryAfter: null,
            }),
            { status: 429 },
        )
    }

    return null
}
