/**
 * The address each peer host name last resolved to, so that the per-host
 * peer limit counts machines rather than names: under a wildcard DNS record
 * one machine answers to any number of names. Names that never resolved here
 * (outside prod, or not dialled yet) count as themselves.
 */

/** Names remembered; the oldest is forgotten first. */
export const PEER_HOST_ADDRESSES_MAX = 4096

const addresses = new Map<string, string>()

/** Records that peer host `host` (a peerDestinationHost) resolved to `address`. */
export function rememberPeerHostAddress(host: string, address: string): void {
    addresses.delete(host)
    addresses.set(host, address)
    if (addresses.size > PEER_HOST_ADDRESSES_MAX) {
        addresses.delete(addresses.keys().next().value as string)
    }
}

/** The key the per-host limit counts `host` under: its address once resolved. */
export function peerHostKey(host: string): string {
    return addresses.get(host) ?? host
}

export function __resetPeerHostAddresses(): void {
    addresses.clear()
}
