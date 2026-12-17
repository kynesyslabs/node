import dns from "node:dns/promises"
import net from "node:net"
import os from "node:os"

/**
 * The addresses of this network's nodes: every known peer (online and
 * offline), the seeds, the validators at the head and this node itself. A
 * relay a caller points (the DAHR proxy) must not reach them: a request it
 * forwards to a node arrives from this node's address, which the other
 * nodes trust as a validator's.
 */

/** How long a resolved set is reused before the next relay refreshes it. */
export const NODE_ADDRESS_TTL_MS = 30_000

/** How soon a refresh that missed a source or a name is tried again. */
export const NODE_ADDRESS_RETRY_MS = 5_000

/** Bound on one refresh's name lookups, so a slow resolver cannot hold a relay. */
export const NODE_ADDRESS_LOOKUP_TIMEOUT_MS = 2_000

let known = new net.BlockList()
/** The addresses `known` holds, kept so a partial refresh can carry them over. */
let knownAddresses: string[] = []
let nextRefreshAt = Number.NEGATIVE_INFINITY
let refreshing: Promise<void> | null = null

/** An IP literal as BlockList checks it; IPv4-mapped IPv6 as its IPv4. */
function ipOf(address: string): { ip: string; family: "ipv4" | "ipv6" } | null {
    const bare = address.replace(/^\[(.*)\]$/, "$1")
    const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(bare)
    const ip = mapped ? mapped[1] : bare
    const family = net.isIP(ip)
    if (family === 0) return null
    return { ip, family: family === 6 ? "ipv6" : "ipv4" }
}

function hostOf(url: unknown): string | null {
    if (typeof url !== "string" || url.length === 0) return null
    try {
        return new URL(url).hostname.replace(/^\[(.*)\]$/, "$1") || null
    } catch {
        return null
    }
}

/** `work`'s answer, or null once NODE_ADDRESS_LOOKUP_TIMEOUT_MS has passed or it failed. */
async function bounded(work: Promise<unknown[]>): Promise<unknown[] | null> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<null>(resolve => {
        timer = setTimeout(() => resolve(null), NODE_ADDRESS_LOOKUP_TIMEOUT_MS)
    })
    const answer = await Promise.race([work.catch(() => null), timeout])
    clearTimeout(timer)
    return answer
}

async function lookupAll(host: string): Promise<string[] | null> {
    const answers = await bounded(dns.lookup(host, { all: true }))
    return answers?.map(a => (a as { address: string }).address) ?? null
}

async function peerUrls(): Promise<unknown[]> {
    const { PeerManager } = await import("src/libs/peer")
    const peerman = PeerManager.getInstance()
    return [
        ...peerman.getAll(),
        ...Object.values(peerman.getOfflinePeers()),
        ...peerman.getSeedPeers(),
    ].map(peer => peer?.connection?.string)
}

async function ownUrl(): Promise<unknown[]> {
    const { getSharedState } = await import("src/utilities/sharedState")
    return [getSharedState.exposedUrl]
}

/** Every address bound to this host's interfaces, advertised or not. */
function ownInterfaceAddresses(): string[] {
    return Object.values(os.networkInterfaces())
        .flatMap(entries => entries ?? [])
        .map(entry => entry.address.replace(/%.*$/, ""))
}

async function validatorUrls(): Promise<unknown[]> {
    const { getSharedState } = await import("src/utilities/sharedState")
    const { default: GCR } = await import("src/libs/blockchain/gcr/gcr")
    // The throwing read: a failed query must not read as "no validators".
    const rows = (await GCR.getGCRValidatorsAtBlockOrThrow(
        getSharedState.lastBlockNumber ?? 0,
    )) as Array<{ connection_url?: string | null }>
    return rows.map(row => row?.connection_url)
}

async function rebuild(now: number): Promise<void> {
    // A slow database or resolver costs a relay at most the bound; the
    // sources that answered still count.
    const sources = await Promise.all(
        [peerUrls(), ownUrl(), validatorUrls()].map(source => bounded(source)),
    )
    const hosts = new Set<string>()
    for (const url of sources.flat()) {
        const host = hostOf(url)
        if (host) hosts.add(host.toLowerCase())
    }
    const resolved = await Promise.all(
        [...hosts].map(host => (ipOf(host) ? [host] : lookupAll(host))),
    )
    // An unanswered source or name is not "no such node": the addresses
    // known before stay, and the next relay tries again.
    const complete = !sources.includes(null) && !resolved.includes(null)
    const addresses = new Set<string>(complete ? [] : knownAddresses)
    for (const address of ownInterfaceAddresses()) addresses.add(address)
    for (const address of resolved.flat()) {
        const parsed = address === null ? null : ipOf(address)
        if (parsed) addresses.add(parsed.ip)
    }
    const next = new net.BlockList()
    for (const address of addresses) {
        const parsed = ipOf(address)
        if (parsed) next.addAddress(parsed.ip, parsed.family)
    }
    known = next
    knownAddresses = [...addresses]
    nextRefreshAt = now + (complete ? NODE_ADDRESS_TTL_MS : NODE_ADDRESS_RETRY_MS)
}

/**
 * Brings the set up to date when it is older than NODE_ADDRESS_TTL_MS.
 * Concurrent callers share one refresh. A failed source leaves the others.
 */
export async function refreshNetworkNodeAddresses(now = Date.now()): Promise<void> {
    if (now < nextRefreshAt) return
    refreshing ??= rebuild(now).finally(() => {
        refreshing = null
    })
    await refreshing
}

/** Whether `address`, an IP literal, is one of this network's nodes as last refreshed. */
export function isNetworkNodeAddress(address: string): boolean {
    const parsed = ipOf(address)
    return parsed !== null && known.check(parsed.ip, parsed.family)
}

/** Test hook: forget the set. */
export function __resetNetworkNodeAddresses(): void {
    known = new net.BlockList()
    knownAddresses = []
    nextRefreshAt = Number.NEGATIVE_INFINITY
    refreshing = null
}
