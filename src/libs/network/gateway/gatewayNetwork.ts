import ipaddr from "ipaddr.js"

import { getSharedState } from "src/utilities/sharedState"
import { GATEWAY_KEYS, GATEWAY_URLS } from "./gatewayKeys"

/** The gateway keys of the network this node runs, lowercase. */
export function gatewayKeys(chainId = getSharedState.chainId): readonly string[] {
    return chainId === null ? [] : (GATEWAY_KEYS[chainId] ?? []).map(key => key.toLowerCase())
}

/** The gateway URL for user calls on the network this node runs, or null when it lists none. */
export function gatewayUrl(chainId = getSharedState.chainId): string | null {
    return chainId === null ? null : (GATEWAY_URLS[chainId] ?? null)
}

/** Whether user calls on this node need a gateway signature. */
export function gateEnabled(): boolean {
    return gatewayKeys().length > 0
}

/** Whether a socket address is loopback, in any spelling (IPv4-mapped, bracketed). */
export function isLoopbackAddress(address: string | undefined): boolean {
    if (!address || address.length > 64) return false
    try {
        return ipaddr.process(address.replace(/^\[|\]$/g, "")).range() === "loopback"
    } catch {
        return false
    }
}
