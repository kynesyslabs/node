import type { Web2FetchCaller } from "@/features/web2/web2FetchLimiter"
import { RateLimiter } from "./rateLimiter"
import { rateLimitSubject } from "./rateLimitSubject"

/**
 * The caller an outbound fetch made for an RPC client is counted against: its
 * address as the rate limiter resolved it (proxy headers only from trusted
 * proxies), grouped the same way, so every address of one IPv6 /64 shares a
 * budget.
 */
export function web2CallerForClient(clientIP: string | undefined): Web2FetchCaller {
    const ip = clientIP || "unknown"
    return {
        key: `ip:${rateLimitSubject(ip)}`,
        exempt: RateLimiter.getInstance().isWhitelistedIP(ip),
    }
}
