import http from "node:http"
import https from "node:https"
import type net from "node:net"

import { publicOnlyLookup } from "src/utilities/outboundAddress"
import { getSharedState } from "src/utilities/sharedState"

let agents: { httpAgent: http.Agent; httpsAgent: https.Agent } | null = null

/**
 * Under prod, axios options that connect a peer call only to the public
 * address its name resolves to at connect time, and follow no redirect: the
 * check a peer URL passed when it was added does not bind the later
 * connection, so a name that resolves elsewhere by then, or a redirect to a
 * private address, would reach the node's own network.
 */
export function peerTransport(): {
    httpAgent?: http.Agent
    httpsAgent?: https.Agent
    maxRedirects?: number
} {
    if (!getSharedState.prod) return {}
    agents ??= {
        httpAgent: new http.Agent({ lookup: publicOnlyLookup }),
        httpsAgent: new https.Agent({ lookup: publicOnlyLookup }),
    }
    return { ...agents, maxRedirects: 0 }
}

/** Under prod, the lookup an outbound peer socket dials through, as above. */
export function peerSocketLookup(): net.LookupFunction | undefined {
    return getSharedState.prod ? publicOnlyLookup : undefined
}
