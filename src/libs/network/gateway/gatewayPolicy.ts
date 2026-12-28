import { BODY_BOUND_GCR_ROUTINES, SUDO_METHODS } from "../peerHttpAuth"

/** The refusal of a user call that did not come through a gateway. */
export const GATEWAY_REQUIRED = "User calls on this network go through an OmniPoint gateway"

/**
 * Top-level RPC methods served without a gateway signature: the peer
 * methods, which need a peer signature naming this node, and the sudo
 * methods, which need the genesis sudo key the same way.
 */
const UNGATED_METHODS: ReadonlySet<string> = new Set([
    "hello_peer",
    "mempool",
    "consensus_routine",
    "ping",
    ...SUDO_METHODS,
])

/**
 * nodeCall messages nodes send each other: sync downloads, peer discovery,
 * the genesis and fork-schedule checks at bootstrap, and the L2PS
 * participant sync. The callers are listed in docs/design/omnipoint-gateway-gate.md.
 */
const UNGATED_NODE_CALLS: ReadonlySet<string> = new Set([
    "getBlocks",
    "getBlockByNumber",
    "getBlockTransactions",
    "getTxsByHashes",
    "getLastBlockNumber",
    "getPeerlist",
    "getPeerlistHash",
    "getPeerInfo",
    "getPeerTime",
    "getPeerConnectionString",
    "getGenesisDataHash",
    "getChainIdentity",
    "getNetworkInfo",
    "getL2PSParticipationById",
    "getL2PSTransactions",
])

/**
 * GET routes served without a gateway signature: monitoring, and the two
 * values a peer or an operator needs to build a signature for this node.
 */
const UNGATED_GET_PATHS: ReadonlySet<string> = new Set(["/publickey", "/genesisBlock"])

/**
 * The staking page and its two POST routes (validationHandlers.ts). An
 * operator opens them on a node that has no seat yet, often through a port
 * Docker publishes, where the request does not arrive from loopback. They
 * answer 404 once the node is seated and have their own hourly budget.
 */
const UNGATED_STAKING_ROUTES: ReadonlySet<string> = new Set([
    "GET /staking",
    "POST /staking/rpc",
    "POST /staking/submit",
])

/** Whether a request is for the staking page of a node without a seat. */
export function isStakingPageRoute(method: string, pathname: string): boolean {
    return UNGATED_STAKING_ROUTES.has(`${method.toUpperCase()} ${pathname}`)
}

/** Whether an RPC request is a peer, sync or sudo call the gate lets through. */
export function isUngatedRpc(payload: { method: string; params: unknown[] }): boolean {
    if (UNGATED_METHODS.has(payload.method)) return true
    const first = payload.params[0] as { message?: unknown; method?: unknown } | undefined
    if (payload.method === "nodeCall") {
        return typeof first?.message === "string" && UNGATED_NODE_CALLS.has(first.message)
    }
    if (payload.method === "gcr_routine") {
        return typeof first?.method === "string" && BODY_BOUND_GCR_ROUTINES.has(first.method)
    }
    return false
}

/** Whether a GET or HEAD route is served without a gateway signature. */
export function isUngatedGet(pathname: string): boolean {
    return pathname === "/health" || pathname.startsWith("/health/") || UNGATED_GET_PATHS.has(pathname)
}
