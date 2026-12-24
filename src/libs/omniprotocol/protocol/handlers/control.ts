import log from "src/utilities/logger"
import { OmniHandler } from "../../types/message"
import {
    decodeNodeCallRequest,
    nodeCallMethod,
    encodeJsonResponse,
    encodePeerlistResponse,
    encodePeerlistSyncResponse,
    encodeNodeCallResponse,
    encodeStringResponse,
    PeerlistEntry,
} from "../../serialization/control"
import { HelloPeerRequest } from "src/libs/network/manageHelloPeer"
import { BULK_PEER_METHODS } from "src/libs/network/boundedJson"
import { BODY_BOUND_NODE_CALLS } from "src/libs/network/peerHttpAuth"

async function loadPeerlistEntries(): Promise<{
    entries: PeerlistEntry[]
    rawPeers: any[]
    hashBuffer: Buffer
}> {
    const { default: getPeerlist } =
        await import("src/libs/network/routines/nodecalls/getPeerlist")
    const { default: hashing } = await import("src/libs/crypto/hashing")

    const peers = await getPeerlist()

    const entries: PeerlistEntry[] = peers.map(peer => ({
        identity: peer.identity,
        url: peer.connection?.string ?? "",
        syncStatus: peer.sync?.status ?? false,
        blockNumber: BigInt(peer.sync?.block ?? 0),
        blockHash: peer.sync?.block_hash ?? "",
        metadata: {
            verification: peer.verification,
            status: peer.status,
        },
    }))

    const hashHex = hashing.sha256(JSON.stringify(peers))
    const hashBuffer = Buffer.from(hashHex, "hex")

    return { entries, rawPeers: peers, hashBuffer }
}

export const handleGetPeerlist: OmniHandler<Buffer> = async () => {
    const { entries } = await loadPeerlistEntries()

    return encodePeerlistResponse({
        status: 200,
        peers: entries,
    })
}

export const handlePeerlistSync: OmniHandler<Buffer> = async () => {
    const { entries, hashBuffer } = await loadPeerlistEntries()

    return encodePeerlistSyncResponse({
        status: 200,
        peerCount: entries.length,
        peerHash: hashBuffer,
        peers: entries,
    })
}

// Methods reachable through the unauthenticated nodeCall opcode that act on
// the sender's identity or change consensus, mempool or account state. Each
// message must carry its own verified auth block.
const SENDER_BOUND_METHODS: ReadonlySet<string> = new Set([
    "mempool",
    "hello_peer",
    "consensus_routine",
])

// gcr_routine also serves plain reads that never look at the sender, and
// peers on older builds call them without auth. Anything not listed here,
// including methods added later, needs a verified block.
const OPEN_GCR_METHODS: ReadonlySet<string> = new Set([
    "getIdentities",
    "getWeb2Identities",
    "getXmIdentities",
    "getUDIdentities",
    "getPoints",
    "getTopAccountsByPoints",
    "getReferralInfo",
    "validateReferralCode",
    "getAccountByIdentity",
    "getHumanPassportScore",
    "getHumanPassportClaim",
    "getStorageProgram",
    "getStorageProgramsByOwner",
    "searchStoragePrograms",
])

function requiresVerifiedSender(request: {
    method: string
    params: unknown[]
}): boolean {
    if (SENDER_BOUND_METHODS.has(request.method)) {
        return true
    }
    if (request.method !== "gcr_routine") {
        return false
    }
    const inner = Array.isArray(request.params)
        ? (request.params[0] as { method?: unknown } | undefined)
        : undefined
    return typeof inner?.method !== "string" || !OPEN_GCR_METHODS.has(inner.method)
}

export const handleNodeCall: OmniHandler<Buffer> = async ({
    message,
    context,
}) => {
    if (
        !message.payload ||
        !Buffer.isBuffer(message.payload) ||
        message.payload.length === 0
    ) {
        return encodeNodeCallResponse({
            status: 400,
            value: null,
            requireReply: false,
            extra: null,
        })
    }

    const trustedSender =
        context.isAuthenticated === true && (await context.isProvenValidator?.()) === true
    // A validator's pool merge is parsed without the client bounds, so its
    // bytes are charged to its merge budget first, malformed or not.
    let reservedBytes: number | undefined
    if (trustedSender && BULK_PEER_METHODS.has(nodeCallMethod(message.payload as Buffer))) {
        const { reserveMergeBytes } = await import("src/libs/network/mergeBudget")
        if (reserveMergeBytes(context.peerIdentity ?? "", message.payload.length)) {
            return encodeNodeCallResponse({
                status: 429,
                value: "Mempool exchange over budget",
                requireReply: false,
                extra: null,
            })
        }
        reservedBytes = message.payload.length
    }
    const request = decodeNodeCallRequest(message.payload as Buffer, trustedSender)

    const { omniNodeCallGated } = await import("src/libs/network/gateway/omniGate")
    if (await omniNodeCallGated(request, context)) {
        const { GATEWAY_REQUIRED } = await import("src/libs/network/gateway/gatewayPolicy")
        return encodeNodeCallResponse({
            status: 403,
            value: GATEWAY_REQUIRED,
            requireReply: false,
            extra: null,
        })
    }

    if (requiresVerifiedSender(request) && !context.isAuthenticated) {
        return encodeNodeCallResponse({
            status: 401,
            value: `Authentication required for ${request.method}`,
            requireReply: false,
            extra: null,
        })
    }

    // Peer.connect() probes liveness with this method. It is not a nodeCall
    // message, so without this branch manageNodeCall answers 404 and every
    // quiet Omni peer gets marked offline. Same answer as the HTTP route.
    if (request.method === "ping") {
        return encodeNodeCallResponse({
            status: 200,
            value: "pong",
            requireReply: false,
            extra: null,
        })
    }

    // REVIEW: Handle top-level RPC methods that are NOT nodeCall messages
    // These are routed to ServerHandlers directly, not manageNodeCall
    // Format: { method: "mempool", params: [{ data: [...] }] }
    if (request.method === "mempool") {
        const { default: serverHandlers } =
            await import("src/libs/network/endpointHandlers")
        const log = await import("src/utilities/logger").then(m => m.default)

        const content = request.params ?? []
        const response = await serverHandlers.handleMempool(
            content,
            context.peerIdentity ?? "",
            { rawBytes: (message.payload as Buffer).length, reservedBytes },
        )

        return encodeNodeCallResponse({
            status: response.result ?? 200,
            value: response.response,
            requireReply: response.requireReply ?? false,
            extra: response.extra ?? null,
        })
    }

    // REVIEW: Handle hello_peer - peer handshake/discovery
    // Format: { method: "hello_peer", params: [{ url, publicKey, signature, syncData }] }
    if (request.method === "hello_peer") {
        const { manageHelloPeer } =
            await import("src/libs/network/manageHelloPeer")

        const params = Array.isArray(request.params) ? request.params : []
        const helloPeerRequest = params[0]
        if (!helloPeerRequest || typeof helloPeerRequest !== "object") {
            return encodeNodeCallResponse({
                status: 400,
                value: "Invalid hello_peer payload",
                requireReply: false,
                extra: null,
            })
        }

        // Call manageHelloPeer with sender identity from OmniProtocol auth
        const response = await manageHelloPeer(
            helloPeerRequest,
            context.peerIdentity ?? "",
        )

        return encodeNodeCallResponse({
            status: response.result,
            value: response.response,
            requireReply: response.require_reply ?? false,
            extra: response.extra ?? null,
        })
    }

    // REVIEW: Handle consensus_routine envelope format
    // Format: { method: "consensus_routine", params: [{ method: "setValidatorPhase", params: [...] }] }
    if (request.method === "consensus_routine") {
        const { default: manageConsensusRoutines } =
            await import("src/libs/network/manageConsensusRoutines")

        // Extract the inner consensus method from params[0]
        const consensusParams = Array.isArray(request.params)
            ? request.params
            : []
        const consensusPayload = consensusParams[0]
        if (!consensusPayload || typeof consensusPayload !== "object") {
            return encodeNodeCallResponse({
                status: 400,
                value: "Invalid consensus_routine payload",
                requireReply: false,
                extra: null,
            })
        }

        // Call manageConsensusRoutines with sender identity and payload
        const response = await manageConsensusRoutines(
            context.peerIdentity ?? "",
            consensusPayload,
        )

        return encodeNodeCallResponse({
            status: response.result,
            value: response.response,
            requireReply: response.require_reply ?? false,
            extra: response.extra ?? null,
        })
    }

    if (request.method === "hello_peer") {
        const { manageHelloPeer } =
            await import("src/libs/network/manageHelloPeer")
        const response = await manageHelloPeer(
            request.params[0] as HelloPeerRequest,
            context.peerIdentity ?? "",
        )

        return encodeNodeCallResponse({
            status: response.result,
            value: response.response,
            requireReply: response.require_reply ?? false,
            extra: response.extra ?? null,
        })
    }

    if (request.method === "gcr_routine") {
        const { default: manageGCRRoutines } =
            await import("src/libs/network/manageGCRRoutines")

        const response = await manageGCRRoutines(
            context.isAuthenticated ? (context.peerIdentity ?? "") : "",
            request.params[0],
            context.remoteAddress,
        )

        return encodeNodeCallResponse({
            status: response.result,
            value: response.response,
            requireReply: response.require_reply ?? false,
            extra: response.extra ?? null,
        })
    }

    const { manageNodeCall } = await import("src/libs/network/manageNodeCall")

    // REVIEW: The HTTP API uses "nodeCall" as method with actual RPC in params[0]
    // Format: { method: "nodeCall", params: [{ message: "getPeerlist", data: ..., muid: ... }] }
    const params = request.params
    const innerCall =
        params.length > 0 && typeof params[0] === "object" ? params[0] : null

    // If this is a nodeCall envelope, unwrap it
    const actualMessage = innerCall?.message ?? request.method
    const actualData =
        innerCall?.data ??
        (params.length === 0 ? {} : params.length === 1 ? params[0] : params)
    const actualMuid = innerCall?.muid ?? ""

    // These calls need a signature over the exact request naming this node,
    // which only the HTTP RPC checks; clients reach them over HTTPS.
    if (typeof actualMessage === "string" && BODY_BOUND_NODE_CALLS.has(actualMessage)) {
        return encodeNodeCallResponse({
            status: 401,
            value: `${actualMessage} is served over the HTTP RPC only`,
            requireReply: false,
            extra: null,
        })
    }

    const response = await manageNodeCall(
        {
            message: actualMessage,
            data: actualData,
            muid: actualMuid,
        },
        context.isAuthenticated ? context.peerIdentity ?? "" : "",
        context.remoteAddress,
    )

    return encodeNodeCallResponse({
        status: response.result,
        value: response.response,
        requireReply: response.require_reply ?? false,
        extra: response.extra ?? null,
    })
}

export const handleGetPeerInfo: OmniHandler<Buffer> = async () => {
    const { getSharedState } = await import("src/utilities/sharedState")
    const connection = await getSharedState.getConnectionString()

    return encodeStringResponse(200, connection ?? "")
}

export const handleGetNodeVersion: OmniHandler<Buffer> = async () => {
    const { getSharedState } = await import("src/utilities/sharedState")
    return encodeStringResponse(200, getSharedState.version ?? "")
}

export const handleGetNodeStatus: OmniHandler<Buffer> = async () => {
    const { getSharedState } = await import("src/utilities/sharedState")
    const info = await getSharedState.getInfo()
    return encodeJsonResponse(200, info)
}
