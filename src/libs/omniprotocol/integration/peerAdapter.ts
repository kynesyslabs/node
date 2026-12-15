/**
 * OmniProtocol Peer Adapter
 *
 * Adapts Peer RPC calls to use OmniProtocol TCP transport instead of HTTP.
 * Extends BaseOmniAdapter for shared utilities.
 */

import log from "src/utilities/logger"
import { handleError } from "src/errors"
import { RPCRequest, RPCResponse } from "@kynesyslabs/demosdk/types"
import Peer, { CallOptions, DEFAULT_RPC_TIMEOUT_MS } from "src/libs/peer/Peer"
import PeerManager from "src/libs/peer/PeerManager"
import { peerReplyBound, type PeerReplyBound } from "src/libs/peer/peerReplyLimit"

import { BaseOmniAdapter, BaseAdapterOptions } from "./BaseAdapter"
import {
    encodeNodeCallRequest,
    decodeNodeCallResponse,
    decodeOmniErrorReply,
} from "../serialization/control"
import { OmniOpcode } from "../protocol/opcodes"
import {
    ConnectionLostError,
    PeerRefusedRequestError,
    PoolCapacityError,
    ReplyTooLargeError,
    RequestTimeoutError,
} from "../types/errors"
import { ERROR_CODE_UNAUTHORIZED, MIN_HTTP_FALLBACK_MS } from "../constants"
import { getSharedState } from "@/utilities/sharedState"
import { uint8ArrayToHex } from "@kynesyslabs/demosdk/encryption"

export type AdapterOptions = BaseAdapterOptions

/**
 * A 504 for an Omni call. `inconclusive` when the peer never had the call's
 * whole budget to answer in, so the timeout says nothing about the peer.
 */
const omniTimeout = (inconclusive = false): RPCResponse => ({
    result: 504,
    response: "Request timeout",
    require_reply: false,
    extra: {
        code: "ETIMEDOUT",
        transport: "omni",
        ...(inconclusive ? { inconclusive: true } : {}),
    },
})

/**
 * Whether the peer refused at authentication, before any handler ran. Peers
 * that predate the code in error replies are told apart by the dispatcher's
 * message, which names authentication.
 */
function refusedBeforeHandler(reply: { error: string; code?: number }): boolean {
    if (reply.code !== undefined) return reply.code === ERROR_CODE_UNAUTHORIZED
    // The TLS path writes "OmniProtocolError: ..." before the message
    return /^(OmniProtocolError: )?Authentication (failed|required) for opcode /.test(reply.error)
}

export class PeerOmniAdapter extends BaseOmniAdapter {
    constructor(options: AdapterOptions = {}) {
        super(options)
    }

    /**
     * Adapt a peer RPC call to use OmniProtocol
     * Falls back to HTTP if OmniProtocol fails or is not enabled for peer
     */
    async adaptCall(
        peer: Peer,
        request: RPCRequest,
        isAuthenticated = true,
        timeoutMs = DEFAULT_RPC_TIMEOUT_MS,
        onTimeout: Pick<CallOptions, "offlineOnTimeout" | "maxResponseBytes"> = {},
    ): Promise<RPCResponse> {
        if (!this.shouldUseOmni(peer.identity, peer.connection.string)) {
            // Use httpCall directly to avoid recursion through call()
            return peer.httpCall(request, isAuthenticated, timeoutMs, onTimeout)
        }

        const deadline = Date.now() + timeoutMs
        // The bound HTTP reads this call's reply under. The binary answer is
        // never larger than the same reply as HTTP JSON.
        const bound = peerReplyBound(request, onTimeout.maxResponseBytes)
        let responseBuffer: Buffer | null
        try {
            responseBuffer = await this.sendNodeCall(
                peer,
                request,
                isAuthenticated,
                timeoutMs,
                bound,
            )
        } catch (error) {
            return this.omniFailure(
                peer,
                request,
                isAuthenticated,
                { timeoutMs, deadline, onTimeout },
                error,
            )
        }
        if (responseBuffer === null) {
            // Use httpCall directly to avoid recursion through call()
            return peer.httpCall(request, isAuthenticated, timeoutMs, onTimeout)
        }
        const refusal = decodeOmniErrorReply(responseBuffer)
        if (refusal?.code === 0xf429 && refusal.error === "NODE_CALL byte budget exceeded") {
            return {
                result: 429,
                response: refusal.error,
                require_reply: false,
                extra: { code: "NODE_CALL_BUSY", retryAfterMs: refusal.retryAfterMs ?? 10_000 },
            }
        }
        if (refusal && refusedBeforeHandler(refusal)) {
            return this.omniFailure(
                peer,
                request,
                isAuthenticated,
                { timeoutMs, deadline, onTimeout },
                new PeerRefusedRequestError(refusal.error),
            )
        }
        if (refusal) {
            // The handler ran and failed: an answer, not a transport fault.
            this.noteOmniAnswer(peer.identity)
            return {
                result: 500,
                response: refusal.error,
                require_reply: false,
                extra: { transport: "omni" },
            }
        }
        return this.toRpcResponse(peer, request, responseBuffer, bound)
    }

    /** The peer's raw answer, or null when our node keys are not loaded yet. */
    private async sendNodeCall(
        peer: Peer,
        request: RPCRequest,
        isAuthenticated: boolean,
        timeoutMs: number,
        bound: PeerReplyBound,
    ): Promise<Buffer | null> {
        // For self-calls, always use localhost to avoid going through the
        // public URL — the node may be unreachable from outside under load.
        const tcpConnectionString = peer.isLocalNode
            ? `${this.getTcpProtocol()}://127.0.0.1:${getSharedState.omniConfig.port}`
            : this.omniConnectionString(peer.identity, peer.connection.string)

        const payload = encodeNodeCallRequest({
            method: request.method,
            params: request.params ?? [],
        })

        if (!isAuthenticated) {
            // Catch-up sends unsigned batches, but its own outbound socket can
            // first prove a validator identity to lift the receiver's budget.
            if (request.params?.[0]?.message === "getTxsByHashes") {
                const privateKey = this.getPrivateKey()
                const publicKey = this.getPublicKey()
                if (privateKey && publicKey) {
                    return this.connectionPool.sendWithProof(
                        peer.identity, tcpConnectionString, OmniOpcode.NODE_CALL,
                        payload, privateKey, publicKey, { timeout: timeoutMs, maxReplyBytes: bound.maxBytes },
                    )
                }
            }
            return this.connectionPool.send(
                peer.identity,
                tcpConnectionString,
                OmniOpcode.NODE_CALL,
                payload,
                { timeout: timeoutMs, maxReplyBytes: bound.maxBytes },
            )
        }

        const privateKey = this.getPrivateKey()
        const publicKey = this.getPublicKey()
        if (!privateKey || !publicKey) {
            log.warning(
                "[PeerOmniAdapter] Node keys not available, falling back to HTTP",
            )
            return null
        }
        return this.connectionPool.sendAuthenticated(
            peer.identity,
            tcpConnectionString,
            OmniOpcode.NODE_CALL,
            payload,
            privateKey,
            publicKey,
            { timeout: timeoutMs, maxReplyBytes: bound.maxBytes },
        )
    }

    private toRpcResponse(
        peer: Peer,
        request: RPCRequest,
        responseBuffer: Buffer,
        bound: PeerReplyBound,
    ): RPCResponse {
        let decoded: ReturnType<typeof decodeNodeCallResponse>
        try {
            decoded = decodeNodeCallResponse(responseBuffer, bound.json)
        } catch (error) {
            // The peer has already received and may have acted on the
            // request, so it is not resent over HTTP. Its later calls go
            // over HTTP for the cooldown, as an Omni server whose answers
            // we cannot read is of no use until then.
            log.warning(
                `[PeerOmniAdapter] [${request.method}] unreadable answer from ${peer.identity}: ${error}`,
            )
            this.markHttpPeer(peer.identity)
            return {
                result: 502,
                response: "Malformed Omni answer",
                require_reply: false,
                extra: { code: "EBADMSG", transport: "omni" },
            }
        }

        this.noteOmniAnswer(peer.identity)

        // Any answer proves the peer is alive, as on the HTTP path.
        if (!peer.isLocalNode) {
            PeerManager.getInstance().updatePeerLastSeen(peer.identity)
        }

        return {
            result: decoded.status,
            response: decoded.value,
            require_reply: decoded.requireReply,
            extra: decoded.extra,
        }
    }

    private omniFailure(
        peer: Peer,
        request: RPCRequest,
        isAuthenticated: boolean,
        { timeoutMs, deadline, onTimeout }: {
            timeoutMs: number
            deadline: number
            onTimeout: Pick<CallOptions, "offlineOnTimeout" | "maxResponseBytes">
        },
        error: unknown,
    ): RPCResponse | Promise<RPCResponse> {
        // A slow answer on a live connection is what HTTP reports as a 504.
        // Retrying over HTTP would put the call behind the client traffic
        // Omni exists to avoid, and double its wait. The pool keeps the
        // connection, so the peer stays online: dropping it from the table
        // for one slow answer is what took the shard below quorum under load.
        if (error instanceof ReplyTooLargeError) {
            // The peer answered; its answer was dropped unread. The call is
            // not resent, as over HTTP past the same bound.
            log.warning(
                `[PeerOmniAdapter] [${request.method}] answer from ${peer.identity} refused: ${error.message}`,
            )
            this.noteOmniAnswer(peer.identity)
            return {
                result: 413,
                response: "Peer reply too large",
                require_reply: false,
                extra: { code: "PEER_REPLY_TOO_LARGE", transport: "omni" },
            }
        }
        if (error instanceof RequestTimeoutError) {
            log.warning(
                `[PeerOmniAdapter] [${request.method}] no answer from ${peer.identity} within ${timeoutMs}ms`,
            )
            return omniTimeout()
        }
        // The connection was up, so Omni works for this peer; the peer may
        // already have acted on the request, and resending it over HTTP
        // could deliver it twice. The caller's retry reconnects. Only a peer
        // that said it refused the connection at its cap, before reading it,
        // did not act on the request, so that one falls back to HTTP below.
        if (error instanceof ConnectionLostError && !error.refusedAtCapacity) {
            log.warning(
                `[PeerOmniAdapter] [${request.method}] connection to ${peer.identity} lost: ${error.message}`,
            )
            return {
                result: 503,
                response: "Connection lost",
                require_reply: false,
                extra: { code: "ECONNRESET", transport: "omni" },
            }
        }
        handleError(error, "NETWORK", {
            source: "OmniProtocol PeerAdapter.adaptCall",
        })
        // Check for fatal mode - will exit if OMNI_FATAL=true
        this.handleFatalError(
            error,
            `OmniProtocol failed for peer ${peer.identity}`,
        )

        // Nothing reached the peer: fall back to HTTP
        log.warning(
            `[PeerOmniAdapter] OmniProtocol failed for ${peer.identity}, falling back to HTTP: ` +
                error,
        )

        // Mark peer as HTTP-only to avoid repeated TCP failures. A full
        // pool is this node's state, not the peer's: the next call tries
        // Omni again.
        if (!(error instanceof PoolCapacityError)) {
            this.markHttpPeer(peer.identity)
        }

        // The fallback gets what the failed connect left of the call's
        // budget: a full fresh timeout would outlive callers that stop
        // waiting at that budget, such as the mempool merge.
        const remainingMs = deadline - Date.now()
        if (remainingMs < MIN_HTTP_FALLBACK_MS) {
            return omniTimeout(true)
        }
        // Use httpCall directly to avoid recursion through call(). A timeout
        // on a budget the connect already cut short says nothing about the
        // peer, so it does not take the peer offline.
        return peer.httpCall(request, isAuthenticated, remainingMs, {
            ...onTimeout,
            offlineOnTimeout: false,
        })
    }

    /**
     * Adapt a long-running peer RPC call with retries
     * Currently delegates to standard longCall - OmniProtocol retry logic TBD
     */
    async adaptLongCall(
        peer: Peer,
        request: RPCRequest,
        isAuthenticated = true,
        options?: CallOptions,
    ): Promise<RPCResponse> {
        if (!this.shouldUseOmni(peer.identity, peer.connection.string)) {
            return peer.longCall(request, isAuthenticated, options)
        }

        // REVIEW: For now, delegate to standard longCall
        // Future: Implement OmniProtocol-native retry with connection reuse
        return peer.longCall(request, isAuthenticated, options)
    }
}
