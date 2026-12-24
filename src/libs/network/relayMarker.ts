/**
 * The header every request the DAHR relay sends carries. The relay may reach
 * a node of this network on an address the node does not advertise, and
 * such a request then arrives from a validator's address, through a
 * validator firewall. A node's RPC server refuses any request carrying it
 * before reading anything else, and the relay always sets it, so a caller
 * can neither drop nor fake its absence.
 */
export const DAHR_RELAY_HEADER = "x-demos-dahr-relay"

/**
 * Hop-by-hop request headers a caller may not set: a `Connection` header
 * naming the marker would make a reverse proxy in front of a node drop it.
 */
export const HOP_BY_HOP_HEADERS: ReadonlySet<string> = new Set([
    "connection",
    "keep-alive",
    "proxy-connection",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
])

/** The reply to a request the DAHR relay sent to a node. */
export const RELAYED_REQUEST_REFUSED = "Requests relayed by a DAHR session are not served"

/** Whether `headers` carry the DAHR relay marker, in any letter case. */
export function isDahrRelayed(headers: Headers): boolean {
    return headers.has(DAHR_RELAY_HEADER)
}
