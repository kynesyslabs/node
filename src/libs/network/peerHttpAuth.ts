import Hashing from "src/libs/crypto/hashing"

/**
 * Body-bound HTTP auth. The signature covers the identity, the timestamp and
 * the SHA-256 of the exact body bytes, so captured headers cannot carry
 * another body. The older form (identity and timestamp only) is still what
 * SDK clients send.
 */
export const HTTP_AUTH_DOMAIN = "DEMOS_HTTP_AUTH_V2"

/** Header carrying the hex SHA-256 of the request body the signature covers. */
export const BODY_HASH_HEADER = "body-hash"

/**
 * Header naming the node a request is for: that node's public key hex. The
 * signature covers it, so a captured request is refused by every other node.
 */
export const AUDIENCE_HEADER = "audience"

/**
 * Header naming the RPC method of a request's body, so the body limit can be
 * chosen before the body is read. It is not signed on its own: the method in
 * the signed body must match it, or the request is refused once read.
 */
export const RPC_METHOD_HEADER = "rpc-method"

/**
 * Every header a node's signed request carries (Peer.call). A relay this
 * node runs for a caller never forwards them.
 */
export const PEER_AUTH_HEADERS: ReadonlySet<string> = new Set([
    "identity",
    "signature",
    "timestamp",
    BODY_HASH_HEADER,
    AUDIENCE_HEADER,
    RPC_METHOD_HEADER,
])

/** The only method a validator may send a body past the public limit for: the mempool merge. */
export const LARGE_BODY_METHOD = "mempool"

/**
 * Methods only the genesis sudo key may call. They must name the node they
 * are for: the same sudo call is valid on every node, so without that a call
 * captured on one node could be replayed on the others.
 */
export const SUDO_METHODS: ReadonlySet<string> = new Set([
    "rate-limit/unblock",
    "getCampaignData",
    "awardPoints",
])

/**
 * Methods where the sender identity decides what the request may do: peer
 * methods and the sudo methods. They refuse the older form: its signature
 * leaves the body free, so captured headers could carry any body for that
 * identity. They must also name the node they are for: a node serves them
 * only when the signature names it.
 */
export const BODY_BOUND_METHODS: ReadonlySet<string> = new Set([
    "hello_peer",
    "mempool",
    "consensus_routine",
    ...SUDO_METHODS,
])

/**
 * nodeCall messages that hand the signer something only they may hold, such
 * as a TLSNotary proxy session URL. They need the body-bound form naming this
 * node: with the older form, captured headers could open sessions for the
 * signer and read back the URL.
 */
export const BODY_BOUND_NODE_CALLS: ReadonlySet<string> = new Set([
    "requestTLSNproxy",
])

/**
 * gcr_routine sub-methods exchanged between validators that require a
 * body-bound signature naming this node as the audience.
 */
export const BODY_BOUND_GCR_ROUTINES: ReadonlySet<string> = new Set([
    "syncNewBlock",
    "updateSyncData",
])

let lastAuthTimestamp = 0

/**
 * How far the sequence may run ahead of the clock. Beyond it the clock was
 * set back, and staying on the old sequence would sign timestamps that
 * receivers refuse as future-dated until the clock catches up.
 */
const MAX_AUTH_TIMESTAMP_LEAD_MS = 60_000

/**
 * A timestamp for a body-bound signature, strictly increasing within this
 * process. Two identical requests in the same millisecond would otherwise
 * carry the same signed message, and the receiver refuses the second as a
 * replay.
 */
export function nextAuthTimestamp(now = Date.now()): number {
    const next = lastAuthTimestamp + 1
    lastAuthTimestamp = next - now > MAX_AUTH_TIMESTAMP_LEAD_MS ? now : Math.max(now, next)
    return lastAuthTimestamp
}

/**
 * The headers of a body-bound request. `body` must be sent as these exact
 * bytes; `sign` signs with the key `identity` ("algorithm:publicKeyHex")
 * names.
 */
export async function bodyBoundAuthHeaders(params: {
    genesisHash: string
    identity: string
    body: string
    sign: (message: Uint8Array) => Promise<Uint8Array>
    timestamp?: number
    /** The receiving node's public key hex; required by peer and sudo methods. */
    audience?: string
    /** The body's RPC method, sent so the body limit can be chosen before the body is read. */
    method?: string
}): Promise<Record<string, string>> {
    const timestamp = params.timestamp ?? nextAuthTimestamp()
    const bodyHash = Hashing.sha256(params.body)
    const audience = params.audience === undefined ? undefined : audienceKey(params.audience)
    const signature = await params.sign(
        new TextEncoder().encode(
            httpAuthMessage(params.genesisHash, params.identity, timestamp, bodyHash, audience),
        ),
    )
    return {
        identity: params.identity,
        signature: Buffer.from(signature).toString("hex"),
        timestamp: String(timestamp),
        [BODY_HASH_HEADER]: bodyHash,
        ...(audience === undefined ? {} : { [AUDIENCE_HEADER]: audience }),
        ...(params.method === undefined ? {} : { [RPC_METHOD_HEADER]: params.method }),
    }
}

/** A node public key as the audience names it: lowercase hex, no 0x. */
export function audienceKey(publicKeyHex: string): string {
    return publicKeyHex.toLowerCase().replace(/^0x/, "")
}

/**
 * A node public key as the peer table keys it: "0x" and lowercase hex, the
 * form a node announces its own key in. Every other spelling of a hex key is
 * the same key; anything that is not hex is kept as written.
 */
export function peerIdentityKey(identity: string): string {
    return typeof identity === "string" && /^(0x)?[0-9a-f]+$/i.test(identity)
        ? "0x" + audienceKey(identity)
        : identity
}

/**
 * The genesis hash names the network, so a request captured on one network
 * is refused on another.
 */
export function httpAuthMessage(
    genesisHash: string,
    identity: string,
    timestamp: string | number,
    bodyHash: string,
    audience?: string,
): string {
    const base = `${HTTP_AUTH_DOMAIN}:${genesisHash}:${identity}:${timestamp}:${bodyHash}`
    return Hashing.sha256(audience === undefined ? base : `${base}:${audience}`)
}

/** The public key a node serves, which sudo signatures name as their audience. */
export async function fetchNodePublicKey(rpcUrl: string): Promise<string> {
    const res = await fetch(new URL("/publickey", rpcUrl))
    const key = (await res.json().catch(() => null)) as unknown
    if (!res.ok || typeof key !== "string" || !/^(0x)?[0-9a-fA-F]{64}$/.test(key)) {
        throw new Error(`${rpcUrl} did not serve its public key (HTTP ${res.status})`)
    }
    return audienceKey(key)
}

/** The genesis block hash a node serves, which body-bound signatures name. */
export async function fetchGenesisHash(rpcUrl: string): Promise<string> {
    const res = await fetch(new URL("/genesisBlock", rpcUrl))
    const block = (await res.json().catch(() => null)) as { hash?: unknown } | null
    if (!res.ok || typeof block?.hash !== "string") {
        throw new Error(`${rpcUrl} did not serve its genesis block (HTTP ${res.status})`)
    }
    return block.hash
}
