import log from "src/utilities/logger"
import { OmniProtocolError, UnknownOpcodeError } from "../types/errors"
import {
    HandlerContext,
    ParsedOmniMessage,
    ReceiveContext,
} from "../types/message"
import { getHandler } from "./registry"
import { OmniOpcode } from "./opcodes"
import { SignatureVerifier } from "../auth/verifier"
import { ERROR_CODE_SIGNING, ERROR_CODE_UNAUTHORIZED } from "../constants"

export interface DispatchOptions<TPayload = unknown> {
    message: ParsedOmniMessage<TPayload>
    context: ReceiveContext
    fallbackToHttp: () => Promise<Buffer>
    /**
     * Runs once this message's auth block has verified, before the handler.
     * The connection uses it to adopt an identity only after proof.
     */
    onAuthVerified?: (identity: string) => void | Promise<void>
}

type PeerManagerClass = typeof import("src/libs/peer/PeerManager").default
let peerManager: PeerManagerClass | null = null

/**
 * A verified message refreshes the sender's last-seen time, as the HTTP route
 * does. Without it a peer that talks only over Omni goes quiet in the
 * peerlist and the liveness probe takes it offline. Loaded lazily so the
 * protocol layer does not pull the peer stack in at import time.
 */
async function notePeerAlive(identity: string): Promise<void> {
    try {
        peerManager ??= (await import("src/libs/peer/PeerManager")).default
        peerManager.getInstance().updatePeerLastSeen(identity)
    } catch (error) {
        log.debug(
            `[OmniDispatcher] Could not refresh last-seen for ${identity}: ${error}`,
        )
    }
}

export async function dispatchOmniMessage<TPayload = unknown>(
    options: DispatchOptions<TPayload>,
): Promise<Buffer> {
    const opcode = options.message.header.opcode as OmniOpcode
    const descriptor = getHandler(opcode)

    if (!descriptor) {
        throw new UnknownOpcodeError(opcode)
    }

    // Identity belongs to this message alone. What the connection remembers
    // from earlier traffic proves nothing about this one, so handlers reached
    // through opcodes that do not require auth never see it.
    options.context.peerIdentity = ""
    options.context.isAuthenticated = false

    // Check if handler requires authentication
    if (descriptor.authRequired && !options.message.auth) {
        throw new OmniProtocolError(
            `Authentication required for opcode ${descriptor.name} (0x${opcode.toString(16)})`,
            ERROR_CODE_UNAUTHORIZED,
        )
    }

    if (options.message.auth) {
        // Verify signature. requirePayloadBinding=true: the signature MUST
        // cover the payload — reject non-binding modes like SIGN_PUBKEY
        // (audit C3a). A present-but-invalid auth block is rejected even on
        // opcodes that do not require auth: it is an unproven identity claim.
        const verificationResult = await SignatureVerifier.verify(
            options.message.auth,
            options.message.header,
            options.message.payload as Buffer,
            true,
        )

        if (!verificationResult.valid) {
            throw new OmniProtocolError(
                `Authentication failed for opcode ${descriptor.name}: ${verificationResult.error}`,
                ERROR_CODE_UNAUTHORIZED,
            )
        }

        // Update context with verified identity
        options.context.peerIdentity = verificationResult.peerIdentity!
        options.context.isAuthenticated = true
        await options.onAuthVerified?.(verificationResult.peerIdentity!)
        await notePeerAlive(verificationResult.peerIdentity!)
    }

    // OmniPoint gateways speak HTTP only: on a gated network the user
    // opcodes are served to validators and this host alone.
    const { omniOpcodeGated } = await import("src/libs/network/gateway/omniGate")
    if (await omniOpcodeGated(opcode, options.context)) {
        const { GATEWAY_REQUIRED } = await import("src/libs/network/gateway/gatewayPolicy")
        throw new OmniProtocolError(
            `${GATEWAY_REQUIRED} (opcode ${descriptor.name})`,
            ERROR_CODE_UNAUTHORIZED,
        )
    }

    const handlerContext: HandlerContext<TPayload> = {
        message: options.message,
        context: options.context,
        fallbackToHttp: options.fallbackToHttp,
    }

    try {
        return await descriptor.handler(
            handlerContext as HandlerContext<Buffer>,
        )
    } catch (error) {
        if (error instanceof OmniProtocolError) {
            throw error
        }

        throw new OmniProtocolError(
            `Handler for opcode ${descriptor.name} failed: ${String(error)}`,
            ERROR_CODE_SIGNING,
        )
    }
}
