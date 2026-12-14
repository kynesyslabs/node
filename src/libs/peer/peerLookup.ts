import {
    makePublicOnlyLookup,
    systemLookupAll,
    type LookupAll,
} from "src/utilities/outboundAddress"

/**
 * How long a peer call or hello waits for its host name to resolve. The
 * lookup itself keeps its resolver slot until the system answers; only the
 * wait ends here.
 */
export const PEER_LOOKUP_DEADLINE_MS = 3_000

let pending = 0

/** Peer name lookups started and not yet answered by the system, deadline or not. */
export function pendingPeerLookups(): number {
    return pending
}

/**
 * `resolveAll` with a deadline on the wait, counting each lookup as pending
 * until the system answers it, so that a slow name server shows up in
 * pendingPeerLookups even after its callers gave up.
 */
export function countedLookupAll(
    resolveAll: LookupAll = systemLookupAll,
    deadlineMs = PEER_LOOKUP_DEADLINE_MS,
): LookupAll {
    return (hostname, cb) => {
        pending++
        let answered = false
        const timer = setTimeout(() => {
            answered = true
            cb(new Error(`lookup of ${hostname} took over ${deadlineMs} ms`), [])
        }, deadlineMs)
        resolveAll(hostname, (err, addresses) => {
            pending--
            if (answered) return
            answered = true
            clearTimeout(timer)
            cb(err, addresses)
        })
    }
}

/** The lookup peer hellos resolve a host through, under prod. */
export const peerLookupAll = countedLookupAll()

/** The lookup outbound peer sockets dial through, under prod. */
export const peerPublicOnlyLookup = makePublicOnlyLookup(peerLookupAll)
