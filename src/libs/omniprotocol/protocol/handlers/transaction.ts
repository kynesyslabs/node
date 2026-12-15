// REVIEW: Transaction handlers for OmniProtocol binary communication
import log from "src/utilities/logger"
import { withAdmissionCaller } from "src/libs/network/admissionCaller"
import { OmniHandler, type ReceiveContext } from "../../types/message"
import {
    broadcastSizeRefusal,
    isBroadcast,
    isConfirm,
    isIdentityConfirm,
    normaliseClientIP,
} from "../../../network/rpcRateLimit"
import { decodeJsonRequest } from "../../serialization/jsonEnvelope"
import { encodeResponse, errorResponse, successResponse } from "./utils"
import type { BundleContent } from "@kynesyslabs/demosdk/types"
import type Transaction from "../../../blockchain/transaction"
import type * as bridge from "@kynesyslabs/demosdk/bridge"

interface ExecuteRequest {
    content: BundleContent
}

interface NativeBridgeRequest {
    operation: unknown // bridge.NativeBridgeOperation
}

interface BridgeRequest {
    method: string
    chain: string
    params: unknown[]
}

interface BroadcastRequest {
    content: BundleContent
}

interface ConfirmRequest {
    transaction: Transaction
}

/** Loopback, a whitelisted address, or authenticated as this node's own or the sudo key; false when address is absent. */
async function isLocalOmniRequest({ remoteAddress, isAuthenticated, peerIdentity }: ReceiveContext): Promise<boolean> {
    const { RateLimiter } = await import("../../../network/middleware/rateLimiter")
    if (remoteAddress && RateLimiter.getInstance().isWhitelistedIP(normaliseClientIP(remoteAddress))) return true
    const { getSharedState } = await import("src/utilities/sharedState")
    return Boolean(isAuthenticated && peerIdentity && (peerIdentity === getSharedState.publicKeyHex || peerIdentity === getSharedState.genesisSudoPubkey))
}

/**
 * The 429 answer for a confirmTx over this port once the client's address
 * used up its per-block count for the type, which HTTP shares; null to go on.
 * Loopback, whitelisted addresses and keys, and authenticated validators are
 * exempt,
 * as on HTTP.
 */
async function refuseConfirm(
    context: ReceiveContext,
    identity: boolean,
): Promise<Buffer | null> {
    const { RateLimiter } = await import("../../../network/middleware/rateLimiter")
    const limiter = RateLimiter.getInstance()
    const ip = context.remoteAddress ?? "unknown"
    if (limiter.isWhitelistedIP(normaliseClientIP(ip))) return null
    if (context.isAuthenticated && context.peerIdentity) {
        await limiter.refreshValidatorKeys()
        if (limiter.isTrustedPeerKey(context.peerIdentity)) return null
        if (limiter.isWhitelistedKey(context.peerIdentity)) return null
    }
    if (limiter.admitConfirm(ip, identity)) return null
    return encodeResponse(errorResponse(429, "Rate limit exceeded"))
}

/**
 * The answer for a broadcastTx over this port refused before any work: a
 * payload over the tx topic's limit (413), or once the client's address used
 * up its per-block broadcasts, which HTTP shares (429); null to go on. The
 * same addresses and keys are exempt as for confirms.
 */
async function refuseBroadcast(context: ReceiveContext, bytes: number): Promise<Buffer | null> {
    const oversize = broadcastSizeRefusal(bytes)
    if (oversize) return encodeResponse(errorResponse(413, oversize))
    const { RateLimiter } = await import("../../../network/middleware/rateLimiter")
    const limiter = RateLimiter.getInstance()
    const ip = context.remoteAddress ?? "unknown"
    if (limiter.isWhitelistedIP(normaliseClientIP(ip))) return null
    if (context.isAuthenticated && context.peerIdentity) {
        await limiter.refreshValidatorKeys()
        if (limiter.isTrustedPeerKey(context.peerIdentity)) return null
        if (limiter.isWhitelistedKey(context.peerIdentity)) return null
    }
    if (limiter.admitBroadcast(ip)) return null
    return encodeResponse(errorResponse(429, "Rate limit exceeded"))
}

/**
 * Handler for 0x10 EXECUTE opcode
 *
 * Handles transaction execution (both confirmTx and broadcastTx flows).
 * Wraps the existing manageExecution handler with binary encoding.
 */
export const handleExecute: OmniHandler<Buffer> = async ({
    message,
    context,
}) => {
    if (
        !message.payload ||
        !Buffer.isBuffer(message.payload) ||
        message.payload.length === 0
    ) {
        return encodeResponse(errorResponse(400, "Missing payload for execute"))
    }
    // A confirmTx or broadcastTx over the tx limit is refused before decoding.
    const oversize = broadcastSizeRefusal(message.payload.length)
    if (oversize) return encodeResponse(errorResponse(413, oversize))

    try {
        const request = decodeJsonRequest<ExecuteRequest>(message.payload)

        if (!request.content) {
            return encodeResponse(errorResponse(400, "content is required"))
        }

        if (isConfirm(request.content)) {
            const refused = await refuseConfirm(
                context,
                isIdentityConfirm(request.content),
            )
            if (refused) return refused
        }
        if (isBroadcast(request.content)) {
            const refused = await refuseBroadcast(context, message.payload.length)
            if (refused) return refused
        }

        const { manageExecution } =
            await import("../../../network/manageExecution")

        // Call existing HTTP handler
        const local = request.content.extra === "confirmTx" && (await isLocalOmniRequest(context))
        // Budgets per source take the socket's address, as the HTTP path takes the client's
        const httpResponse = await withAdmissionCaller(
            { kind: "client", id: context.remoteAddress ?? "unknown" },
            () => manageExecution(request.content, context.peerIdentity, { local }),
        )

        if (httpResponse.result === 200) {
            return encodeResponse(successResponse(httpResponse.response))
        } else {
            return encodeResponse(
                errorResponse(
                    httpResponse.result,
                    "Execution failed",
                    httpResponse.extra,
                ),
            )
        }
    } catch (error) {
        log.error("[handleExecute] Error: " + error)
        return encodeResponse(
            errorResponse(
                500,
                "Internal error",
                error instanceof Error ? error.message : error,
            ),
        )
    }
}

/**
 * Handler for 0x11 NATIVE_BRIDGE opcode
 *
 * Handles native bridge operations for cross-chain transactions.
 * Wraps the existing manageNativeBridge handler with binary encoding.
 */
export const handleNativeBridge: OmniHandler<Buffer> = async ({
    message,
    context,
}) => {
    if (
        !message.payload ||
        !Buffer.isBuffer(message.payload) ||
        message.payload.length === 0
    ) {
        return encodeResponse(
            errorResponse(400, "Missing payload for nativeBridge"),
        )
    }

    try {
        const request = decodeJsonRequest<NativeBridgeRequest>(message.payload)

        if (!request.operation) {
            return encodeResponse(errorResponse(400, "operation is required"))
        }

        const { manageNativeBridge } =
            await import("../../../network/manageNativeBridge")

        // Call existing HTTP handler
        const httpResponse = await manageNativeBridge(
            request.operation as bridge.NativeBridgeOperation,
        )

        if (httpResponse.result === 200) {
            return encodeResponse(successResponse(httpResponse.response))
        } else {
            return encodeResponse(
                errorResponse(
                    httpResponse.result,
                    "Native bridge failed",
                    httpResponse.extra,
                ),
            )
        }
    } catch (error) {
        log.error("[handleNativeBridge] Error: " + error)
        return encodeResponse(
            errorResponse(
                500,
                "Internal error",
                error instanceof Error ? error.message : error,
            ),
        )
    }
}

/**
 * Handler for 0x12 BRIDGE opcode
 *
 * Handles bridge operations (get_trade, execute_trade via Rubic).
 * Wraps the existing manageBridges handler with binary encoding.
 */
export const handleBridge: OmniHandler<Buffer> = async ({
    message,
    context,
}) => {
    if (
        !message.payload ||
        !Buffer.isBuffer(message.payload) ||
        message.payload.length === 0
    ) {
        return encodeResponse(errorResponse(400, "Missing payload for bridge"))
    }

    try {
        const request = decodeJsonRequest<BridgeRequest>(message.payload)

        if (!request.method) {
            return encodeResponse(errorResponse(400, "method is required"))
        }

        if (!request.chain) {
            return encodeResponse(errorResponse(400, "chain is required"))
        }

        const { default: manageBridges } =
            await import("../../../network/manageBridge")

        const bridgePayload = {
            method: request.method,
            chain: request.chain,
            params: request.params || [],
        }

        // Call existing HTTP handler
        const httpResponse = await manageBridges(
            context.peerIdentity,
            bridgePayload,
        )

        if (httpResponse.result === 200) {
            return encodeResponse(successResponse(httpResponse.response))
        } else {
            return encodeResponse(
                errorResponse(
                    httpResponse.result,
                    "Bridge operation failed",
                    httpResponse.extra,
                ),
            )
        }
    } catch (error) {
        log.error("[handleBridge] Error: " + error)
        return encodeResponse(
            errorResponse(
                500,
                "Internal error",
                error instanceof Error ? error.message : error,
            ),
        )
    }
}

/**
 * Handler for 0x16 BROADCAST opcode
 *
 * Handles transaction broadcast to the network mempool.
 * This is specifically for the broadcastTx flow after validation.
 * Wraps the existing manageExecution handler with binary encoding.
 */
export const handleBroadcast: OmniHandler<Buffer> = async ({
    message,
    context,
}) => {
    if (
        !message.payload ||
        !Buffer.isBuffer(message.payload) ||
        message.payload.length === 0
    ) {
        return encodeResponse(
            errorResponse(400, "Missing payload for broadcast"),
        )
    }
    // Before the payload is decoded
    const refused = await refuseBroadcast(context, message.payload.length)
    if (refused) return refused

    try {
        const request = decodeJsonRequest<BroadcastRequest>(message.payload)

        if (!request.content) {
            return encodeResponse(errorResponse(400, "content is required"))
        }

        // Ensure the content has the broadcastTx extra field
        const broadcastContent = {
            ...request.content,
            extra: "broadcastTx",
        }

        const { manageExecution } =
            await import("../../../network/manageExecution")

        // Call existing HTTP handler with broadcastTx mode
        const httpResponse = await withAdmissionCaller(
            { kind: "client", id: context.remoteAddress ?? "unknown" },
            () => manageExecution(broadcastContent, context.peerIdentity),
        )

        if (httpResponse.result === 200) {
            return encodeResponse(successResponse(httpResponse.response))
        } else {
            return encodeResponse(
                errorResponse(
                    httpResponse.result,
                    "Broadcast failed",
                    httpResponse.extra,
                ),
            )
        }
    } catch (error) {
        log.error("[handleBroadcast] Error: " + error)
        return encodeResponse(
            errorResponse(
                500,
                "Internal error",
                error instanceof Error ? error.message : error,
            ),
        )
    }
}

/**
 * Handler for 0x15 CONFIRM opcode
 *
 * Dedicated transaction validation endpoint (simpler than execute).
 * Takes a Transaction directly and returns ValidityData with gas calculation.
 * This is the clean validation-only endpoint for basic transaction flows.
 */
export const handleConfirm: OmniHandler<Buffer> = async ({
    message,
    context,
}) => {
    if (
        !message.payload ||
        !Buffer.isBuffer(message.payload) ||
        message.payload.length === 0
    ) {
        return encodeResponse(errorResponse(400, "Missing payload for confirm"))
    }
    // A confirmTx or broadcastTx over the tx limit is refused before decoding.
    const oversize = broadcastSizeRefusal(message.payload.length)
    if (oversize) return encodeResponse(errorResponse(413, oversize))

    try {
        const request = decodeJsonRequest<ConfirmRequest>(message.payload)

        if (!request.transaction) {
            return encodeResponse(errorResponse(400, "transaction is required"))
        }

        const refused = await refuseConfirm(
            context,
            isIdentityConfirm({ extra: "confirmTx", data: request.transaction }),
        )
        if (refused) return refused

        const { default: serverHandlers } =
            await import("../../../network/endpointHandlers")

        // Call validation handler directly (confirmTx flow)
        const local = await isLocalOmniRequest(context)
        const validityData = await withAdmissionCaller(
            { kind: "client", id: context.remoteAddress ?? "unknown" },
            () => serverHandlers.handleValidateTransaction(request.transaction, context.peerIdentity, { local }),
        )

        // ValidityData is always returned (with valid=false if validation fails)
        return encodeResponse(successResponse(validityData))
    } catch (error) {
        log.error("[handleConfirm] Error: " + error)
        return encodeResponse(
            errorResponse(
                500,
                "Internal error",
                error instanceof Error ? error.message : error,
            ),
        )
    }
}
