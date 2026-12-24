import { RPCRequest } from "@kynesyslabs/demosdk/types"
import { getSharedState } from "src/utilities/sharedState"
import { Config } from "src/config"
import { BROADCAST_BODY_SLACK_BYTES } from "src/utilities/constants"
import { TXS_MAX_BYTES } from "src/libs/gossip/topics"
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

/** Whether an execute request's content is a confirmTx of any type. */
export function isConfirm(content: any): boolean {
    return content?.extra === "confirmTx"
}

/** Whether an execute request's content is a broadcastTx. */
export function isBroadcast(content: any): boolean {
    return content?.extra === "broadcastTx"
}

/**
 * Why a confirmTx or broadcastTx body of `bytes` is refused before it is
 * parsed into work, or null. While gossip is on, a transaction over the tx
 * topic's limit is never published, so the node neither confirms nor
 * broadcasts one: it does not parse, hash or simulate it first.
 */
export function broadcastSizeRefusal(bytes: number): string | null {
    if (!Config.getInstance().gossip.enabled) return null
    return bytes > TXS_MAX_BYTES + BROADCAST_BODY_SLACK_BYTES
        ? `Transaction envelope is over the tx gossip limit of ${TXS_MAX_BYTES} bytes`
        : null
}

/**
 * Rate limit confirmTx calls per IP address per block: identity confirms
 * under their own small limit, every other type under a shared one; and
 * broadcastTx calls under their own, after a size bound on the body.
 *
 * @returns Response if rate limit is exceeded, otherwise null
 */
export function handleIdentityTxRateLimit(
    req: Request,
    ip: string,
    payload: RPCRequest,
    rateLimiter: RateLimiter,
    bodyBytes?: number,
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

    const content = payload.params?.[0]
    if (isBroadcast(content)) {
        const oversize = bodyBytes === undefined ? null : broadcastSizeRefusal(bodyBytes)
        if (oversize) {
            return new Response(JSON.stringify({ error: oversize }), { status: 413 })
        }
        if (!rateLimiter.admitBroadcast(ip)) {
            return new Response(
                JSON.stringify({ error: "Rate limit exceeded", retryAfter: null }),
                { status: 429 },
            )
        }
        return null
    }
    if (!isConfirm(content)) {
        return null
    }

    if (!rateLimiter.admitConfirm(ip, isIdentityConfirm(content))) {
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
