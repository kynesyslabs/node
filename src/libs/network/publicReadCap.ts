import type { RPCResponse } from "@kynesyslabs/demosdk/types"
import { callerKey, KeyedInFlightCap } from "./routines/nodecalls/inFlightCap"
import { rateLimitSubject } from "./middleware/rateLimitSubject"

/**
 * Every node call and GCR routine runs under this cap first, so a reader
 * added later is limited per caller without opting in. Readers that hold
 * megabytes take a narrower cap of their own inside it. Four calls at once
 * per caller and 64 in all; up to 16 more per caller wait at most 5 s.
 */
export const publicReads = new KeyedInFlightCap(4, 64, 16, 512, 5_000)

/**
 * The client address (an IPv6 /64 counts as one), signed or not: keys are
 * free, so counting a signed call by its key would give one address a share
 * per key. The key is used only when the address is unknown.
 */
function publicCallerKey(sender: string, clientIP?: string): string {
    if (clientIP) return `ip:${rateLimitSubject(clientIP)}`
    return sender ? callerKey(sender) : "ip:unknown"
}

async function rateLimiter() {
    const { RateLimiter } = await import("./middleware/rateLimiter")
    return RateLimiter.getInstance()
}

/**
 * Whether the sender is a validator or this node. Waits for the validator
 * set the limiter shares across requests, so a validator is recognised on
 * a cold cache too.
 */
export async function isTrustedSender(sender: string): Promise<boolean> {
    if (!sender) return false
    const limiter = await rateLimiter()
    try {
        await limiter.refreshValidatorKeys()
    } catch {
        return false
    }
    return limiter.isTrustedPeerKey(sender)
}

/**
 * A caller key that marks validators and this node as `trusted:`, so caps
 * with a shared share for outsiders keep the rest for them. Anyone else is
 * counted by address, as public reads are: keys are free.
 */
export async function trustedCallerKey(sender: string, clientIP?: string): Promise<string> {
    return (await isTrustedSender(sender))
        ? `trusted:${callerKey(sender, clientIP)}`
        : publicCallerKey(sender, clientIP)
}

/**
 * Runs a public read under `publicReads`. Validators, this node and the
 * operator's whitelisted keys and addresses are not limited here.
 */
export async function runPublicRead(
    sender: string,
    clientIP: string | undefined,
    read: () => Promise<RPCResponse>,
): Promise<RPCResponse> {
    const limiter = await rateLimiter()
    if (limiter.isWhitelistedIP(clientIP) || (sender && limiter.isWhitelistedKey(sender))) {
        return await read()
    }
    if (await isTrustedSender(sender)) return await read()
    return await publicReads.run(publicCallerKey(sender, clientIP), read)
}
