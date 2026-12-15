import net from "node:net"
import { pendingPeerLookups } from "./peerLookup"
import { peerDestinationHost } from "./peerTableLimits"

/**
 * Hello-backs to keys that are not validators this node may have in flight at
 * once, to one host, and while peer name lookups are still pending. A signed
 * hello costs its sender nothing but a fresh key, and each hello-back holds an
 * outbound socket until it is answered or times out.
 */
export const MAX_PENDING_STRANGER_HELLOS = 32
export const MAX_PENDING_HELLOS_PER_HOST = 2
export const MAX_PENDING_PEER_LOOKUPS = 4

let pending = 0
const perHost = new Map<string, number>()

/**
 * A slot for a hello-back to `url`, released by calling the function it
 * returns, or null when none is free. A validator's key always gets one and
 * takes nothing from the others; a host name waits for no more than
 * MAX_PENDING_PEER_LOOKUPS pending lookups, so a slow name server cannot hold
 * the resolver.
 */
export function takeHelloBackSlot(url: URL, isValidator: boolean): (() => void) | null {
    if (isValidator) return () => undefined
    const host = peerDestinationHost(url)
    if (pending >= MAX_PENDING_STRANGER_HELLOS) return null
    if ((perHost.get(host) ?? 0) >= MAX_PENDING_HELLOS_PER_HOST) return null
    if (net.isIP(host) === 0 && pendingPeerLookups() >= MAX_PENDING_PEER_LOOKUPS) return null
    pending++
    perHost.set(host, (perHost.get(host) ?? 0) + 1)
    let released = false
    return () => {
        if (released) return
        released = true
        pending--
        const left = (perHost.get(host) ?? 1) - 1
        if (left > 0) perHost.set(host, left)
        else perHost.delete(host)
    }
}

/** Hello-backs to strangers in flight; for tests and diagnostics. */
export function pendingStrangerHellos(): number {
    return pending
}
