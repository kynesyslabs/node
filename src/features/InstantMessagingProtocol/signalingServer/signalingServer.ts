// TODO Once tested, implement blockchain registration for the data we want to store (or the hashes of the data)
// TODO Implement handle@[first_2_chars_of_signing_public_key][mid_2_chars_of_signing_public_key][last_2_chars_of_signing_public_key] as handle and give it back to the peer
// FIXME Offline messaging is not implemented, we need to implement it by storing messages in a database if the peer is offline
// REVIEW Probably need to implement a way to verify the public key of the peer for retrieval purposes (e.g. offline messages)
/**
 * Signaling Server Implementation
 *
 * This module implements a WebSocket-based signaling server that facilitates peer-to-peer
 * communication between multiple clients. The server acts as a central hub for peer
 * discovery and message routing, enabling direct communication between peers.
 *
 * Key Features:
 * - Peer registration with unique client IDs
 * - Peer discovery service
 * - Direct message routing between peers
 * - Automatic peer disconnection handling
 * - Real-time peer status updates
 * - Public key exchange for secure communication
 * - Comprehensive error handling
 *
 * Usage:
 * 1. Start the server:
 *    - Run this file directly: `bun run signalingServer.ts`
 *    - Or import and instantiate: `new SignalingServer(port)`
 *
 * 2. Client Connection Flow:
 *    a. Connect to WebSocket server
 *    b. Register with unique client ID and public key
 *    c. Discover other peers
 *    d. Request peer public keys as needed
 *    e. Send/receive messages to/from specific peers
 *
 * Message Types:
 * - register_challenge: Request a one-time challenge for a bound registration proof
 * - register: Register a new peer with a client ID and public key
 * - discover: Get list of all connected peers
 * - message: Send a message to a specific peer
 * - peer_disconnected: Notification when a peer disconnects
 * - request_public_key: Request a peer's public key
 * - public_key_response: Response containing a peer's public key
 * - error: Error notification with details
 *
 * @module SignalingServer
 */

import { Server } from "bun"
import { AsyncLocalStorage } from "node:async_hooks"
import { Mutex } from "async-mutex"
import { Config } from "@/config"
import { ImPeer } from "./ImPeers"
import { CHAIN_WRITE_BUSY, ChainWriteBudget } from "./chainWriteBudget"
import { rateLimitSubject } from "@/libs/network/middleware/rateLimitSubject"
import { CLIENT_JSON_LIMITS, parseBoundedJson } from "@/libs/network/boundedJson"
import { ImErrorType } from "./types/Errors"
import {
    ImBaseMessage,
    ImRegisterMessage,
    ImDiscoverMessage,
    ImPeerMessage,
    ImPublicKeyRequestMessage,
    clientIdFromSigningKey,
    registrationProofBytes,
} from "./types/IMMessage"
import Transaction from "@/libs/blockchain/transaction"
import Chain from "@/libs/blockchain/chain"
import {
    signedObject,
    SerializedSignedObject,
    ucrypto,
    Cryptography,
    uint8ArrayToHex,
} from "@kynesyslabs/demosdk/encryption"
import Mempool from "@/libs/blockchain/mempool"
import { withNodeTxNonce } from "@/libs/blockchain/nodeTxNonce"

import type { SerializedEncryptedObject } from "@kynesyslabs/demosdk/types"
import Hashing from "@/libs/crypto/hashing"
import { getSharedState } from "@/utilities/sharedState"
import Datasource from "@/model/datasource"
import type { Repository } from "typeorm"
import { OfflineMessage } from "@/model/entities/OfflineMessages"


import { deserializeUint8Array } from "@kynesyslabs/demosdk/utils" // FIXME Import from the sdk once we can
import log from "@/utilities/logger"
import { frameRequestId } from "./requestId"
import { handleError } from "@/errors"
import TxValidatorPool from "@/libs/blockchain/validation/txValidatorPool"
import { PoolBusyError } from "@/libs/blockchain/validation/txValidatorPool.errors"
import {
    INDEX_KEY_MAX_BYTES,
    fitsIndexKey,
    isKeyStorable,
} from "@/libs/blockchain/validation/postgresStorable"
import {
    serializeTransactionContent,
    txSignaturePreimageForPendingBlock,
} from "@/forks"
const MAX_ADVERTISED_KEY_BYTES = 4096

/**
 * SignalingServer class that manages peer connections and message routing
 */
/** The frame being handled, so the errors sent back for it name its request. */
const currentFrame = new AsyncLocalStorage<{ ws: WebSocket; requestId: string }>()

/**
 * Pending messages one recipient may have queued. Sender ids are free, so
 * the per-sender cap alone does not bound a recipient's queue.
 */
const MAX_OFFLINE_MESSAGES_PER_RECIPIENT = 500
/** Pending messages read from the database at once during delivery. */
const OFFLINE_DELIVERY_BATCH = 100

export class SignalingServer {
    /** Map of connected peers, keyed by their client IDs */
    private peers: Map<string, ImPeer> = new Map()
    private readonly registrationChallenges = new WeakMap<WebSocket, string>()
    private readonly registerMode = Config.getInstance().core.signalingRegisterMode
    private server: Server
    /** Basic DoS protection: track offline message count per sender (reset on successful delivery) */
    private readonly offlineMessageCounts: Map<string, number> = new Map()
    /** Mutex to protect offlineMessageCounts from race conditions */
    // REVIEW: PR Fix #2 - Add mutex for thread-safe count management
    private readonly countMutex: Mutex = new Mutex()
    private readonly MAX_OFFLINE_MESSAGES_PER_SENDER = 100
    /** Paces the node-signed transactions relayed messages become. */
    private readonly chainWrites = new ChainWriteBudget()
    /**
     * UTF-8 bytes a target ID may hold. It becomes the `to` of the message's
     * transaction and keys an `offline_messages` row, both b-tree indexed.
     */
    private readonly MAX_TARGET_ID_BYTES = INDEX_KEY_MAX_BYTES

    /**
     * Creates a new signaling server instance
     * @param port - Port number to listen on (default: 3000)
     * @param clientAddress - The client's address for a connection request.
     *   The node passes the RPC rate limiter's resolver, which reads forwarded
     *   headers only from trusted proxies, so clients behind its Caddy are told
     *   apart. Defaults to the socket's peer address.
     */
    constructor(
        port = 3005,
        clientAddress: (req: Request, server: Server) => string = (req, server) =>
            server.requestIP(req)?.address ?? "unknown",
    ) {
        this.server = Bun.serve({
            port,
            fetch: (req, server) => {
                // The client's address, grouped as the RPC rate limiter
                // groups it, paces the chain writes its messages cause.
                const ip = clientAddress(req, server)
                if (server.upgrade(req, { data: { address: rateLimitSubject(ip) } })) {
                    return undefined
                }
                return new Response("Upgrade failed", { status: 500 })
            },
            websocket: {
                maxPayloadLength: 1024 * 1024,
                message: this.handleMessage.bind(this),
                open: this.handleOpen.bind(this),
                close: this.handleClose.bind(this),
            },
        })

        log.info(`Signaling server running on port ${port}`)
    }

    /**
     * Sends an error message to a WebSocket connection
     * @param ws - The WebSocket to send the error to
     * @param errorType - The type of error that occurred
     * @param details - Additional error details
     */
    private sendError(ws: WebSocket, errorType: ImErrorType, details?: string) {
        log.debug(
            `[IM] Sending an error message: ${errorType}${details ? ` - ${details}` : ""}`,
        )
        const frame = currentFrame.getStore()
        ws.send(
            JSON.stringify({
                type: "error",
                ...(frame?.ws === ws ? { requestId: frame.requestId } : {}),
                payload: {
                    errorType,
                    details,
                    timestamp: new Date().toISOString(),
                },
            }),
        )
    }

    /**
     * Whether a target ID is storable within MAX_TARGET_ID_BYTES
     * @param targetId - The target ID as the client sent it
     */
    private isValidTargetId(targetId: unknown): targetId is string {
        return (
            isKeyStorable(targetId) &&
            fitsIndexKey(targetId, this.MAX_TARGET_ID_BYTES)
        )
    }

    /**
     * Sends the error for a target ID isValidTargetId refuses
     * @param ws - The WebSocket that sent the target ID
     */
    private sendTargetIdError(ws: WebSocket) {
        this.sendError(
            ws,
            ImErrorType.INVALID_MESSAGE,
            `Target ID must be a storable string of at most ${this.MAX_TARGET_ID_BYTES} bytes`,
        )
    }

    /**
     * Handles new WebSocket connections
     * @param ws - The new WebSocket connection
     */
    private handleOpen(ws: WebSocket) {
        this.registrationChallenges.set(ws, "")
        log.info("New peer connected")
    }

    /**
     * Handles peer disconnections and cleanup
     * @param ws - The disconnected WebSocket
     */
    private handleClose(ws: WebSocket) {
        this.registrationChallenges.delete(ws)
        // Find and remove the disconnected peer
        for (const [id, peer] of this.peers.entries()) {
            if (peer.ws === ws) {
                this.peers.delete(id)
                this.broadcastPeerDisconnected(id)
                log.info(`Peer ${id} disconnected`)
                break
            }
        }
    }

    /**
     * Main message handler for all incoming WebSocket messages
     * @param ws - The WebSocket that sent the message
     * @param message - The raw message string
     */
    private async handleMessage(ws: WebSocket, message: string) {
        let data: ImBaseMessage
        try {
            data = parseBoundedJson<ImBaseMessage>(message, CLIENT_JSON_LIMITS)
        } catch (error) {
            log.error("Error handling message:", error)
            this.sendError(
                ws,
                ImErrorType.INTERNAL_ERROR,
                error instanceof Error ? error.message : "Unknown error",
            )
            return
        }
        const requestId = frameRequestId(data)
        if (requestId === undefined) return this.handleFrame(ws, data, message)
        return currentFrame.run({ ws, requestId }, () =>
            this.handleFrame(ws, data, message),
        )
    }

    /**
     * Handles one parsed frame. Errors it sends back on `ws` carry the
     * frame's request id, when it named one.
     */
    private async handleFrame(ws: WebSocket, data: ImBaseMessage, message: string) {
        try {
            //console.log("[IM] Received a message: ", data)
            // Validate message format
            if (!data.type || !data.payload) {
                this.sendError(
                    ws,
                    ImErrorType.INVALID_MESSAGE,
                    "Invalid message format",
                )
                return
            }

            // Check if any response handlers can handle this message
            for (const handler of this.responseHandlers) {
                handler(ws, message)
            }

            switch (data.type) {
                case "register_challenge": {
                    if (!this.registrationChallenges.has(ws)) {
                        this.sendError(ws, ImErrorType.INVALID_MESSAGE, "Registration unavailable")
                        return
                    }
                    const challenge = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex")
                    this.registrationChallenges.set(ws, challenge)
                    ws.send(JSON.stringify({ type: "register_challenge", payload: { challenge } }))
                    break
                }
                case "register": {
                    log.debug("[IM] Received a register message")
                    // Validate the message schema
                    const registerMessage: ImRegisterMessage =
                        data as ImRegisterMessage
                    if (
                        registerMessage.type !== "register" ||
                        !registerMessage.payload.clientId ||
                        !registerMessage.payload.publicKey ||
                        !registerMessage.payload.verification
                    ) {
                        this.sendError(
                            ws,
                            ImErrorType.INVALID_MESSAGE,
                            "Invalid message schema",
                        )
                        return
                    }
                    log.debug("[IM] Register message validated")
                    // Once we have the data, we can use it
                    await this.handleRegister(
                        ws,
                        registerMessage.payload.clientId,
                        registerMessage.payload.publicKey,
                        registerMessage.payload.verification,
                    ) // REVIEW As this is async, is ok not to await it?
                    log.debug("[IM] Register message handled")
                    break
                }
                case "discover":
                    this.handleDiscover(ws)
                    break
                case "message":
                    if (!data.payload.targetId || !data.payload.message) {
                        this.sendError(
                            ws,
                            ImErrorType.INVALID_MESSAGE,
                            "Missing required message fields",
                        )
                        return
                    }
                    if (!this.isValidTargetId(data.payload.targetId)) {
                        this.sendTargetIdError(ws)
                        return
                    }
                    // REVIEW: PR Fix - Await async method to catch errors
                    await this.handlePeerMessage(ws, data.payload)
                    break
                case "request_public_key":
                    if (!data.payload.targetId) {
                        this.sendError(
                            ws,
                            ImErrorType.INVALID_MESSAGE,
                            "Missing target ID",
                        )
                        return
                    }
                    if (!this.isValidTargetId(data.payload.targetId)) {
                        this.sendTargetIdError(ws)
                        return
                    }
                    this.handlePublicKeyRequest(ws, data.payload.targetId)
                    break
                case "debug_question": {
                    // Handle debug message to trigger a question
                    log.debug("[IM] Received debug question request")
                    const senderId = this.getPeerIdByWebSocket(ws)
                    if (!senderId) {
                        this.sendError(
                            ws,
                            ImErrorType.REGISTRATION_REQUIRED,
                            "You must register before sending debug messages",
                        )
                        return
                    }
                    // Send a question to the peer
                    this.sendQuestionToPeer(senderId, {
                        text: "This is a debug question. What is your favorite programming language?",
                    })
                    break
                }
                default:
                    this.sendError(
                        ws,
                        ImErrorType.INVALID_MESSAGE,
                        `Unknown message type: ${data.type}`,
                    )
            }
        } catch (error) {
            log.error("Error handling message:", error)
            this.sendError(
                ws,
                ImErrorType.INTERNAL_ERROR,
                error instanceof Error ? error.message : "Unknown error",
            )
        }
    }

    /**
     * Handles peer registration with a client ID and public key
     * @param ws - The WebSocket connection to register
     * @param clientId - The unique identifier for the peer
     * @param publicKey - The peer's public key as Uint8Array
     */
    private async handleRegister(
        ws: WebSocket,
        clientId: string,
        publicKey: Uint8Array,
        proof: SerializedSignedObject,
    ) {
        try {
            if (!this.registrationChallenges.has(ws)) {
                this.sendError(ws, ImErrorType.INVALID_MESSAGE, "Registration unavailable")
                return
            }
            if (typeof clientId !== "string" || clientId.length === 0) {
                this.sendError(ws, ImErrorType.INVALID_MESSAGE, "Invalid client ID")
                return
            }
            if (this.peers.has(clientId)) {
                this.sendError(
                    ws,
                    ImErrorType.CLIENT_ID_TAKEN,
                    `Client ID ${clientId} is already taken`,
                )
                return
            }

            // Validate public key format
            // Transform the public key to a Uint8Array
            if (
                !(Array.isArray(publicKey) || publicKey instanceof Uint8Array) ||
                publicKey.length === 0 ||
                publicKey.length > MAX_ADVERTISED_KEY_BYTES
            ) {
                this.sendError(
                    ws,
                    ImErrorType.INVALID_PUBLIC_KEY,
                    "Invalid public key format",
                )
                return
            }
            for (let i = 0; i < publicKey.length; i++) {
                if (!Object.hasOwn(publicKey, i) || !Number.isInteger(publicKey[i]) || publicKey[i] < 0 || publicKey[i] > 255) {
                    this.sendError(ws, ImErrorType.INVALID_PUBLIC_KEY, "Invalid public key format")
                    return
                }
            }
            const publicKeyUint8Array = new Uint8Array(publicKey)

            const challenge = this.registrationChallenges.get(ws)
            if (!challenge && this.registerMode === "strict") {
                this.sendError(ws, ImErrorType.INVALID_PROOF, "Registration challenge required")
                return
            }

            // Deserialize the proof
            const deserializedProof: signedObject = {
                algorithm: proof.algorithm,
                signature: deserializeUint8Array(proof.serializedSignedData),
                publicKey: deserializeUint8Array(proof.serializedPublicKey),
                message: deserializeUint8Array(proof.serializedMessage),
            }

            const signingPublicKey = deserializedProof.publicKey
            if (this.registerMode === "strict" &&
                (deserializedProof.algorithm !== "ed25519" || signingPublicKey.length !== 32)) {
                this.sendError(ws, ImErrorType.INVALID_PROOF, "Invalid proof")
                return
            }
            const signingKeyId = clientIdFromSigningKey(signingPublicKey)
            const matches = (expected: Uint8Array) =>
                deserializedProof.message.length === expected.length &&
                deserializedProof.message.every((byte, i) => byte === expected[i])
            const newProof = !!challenge && matches(registrationProofBytes(clientId, publicKeyUint8Array, challenge))
            const legacyProof = matches(publicKeyUint8Array)
            const matchesSigningKey = clientId === signingKeyId || (legacyProof && clientId.toLowerCase() === signingKeyId)
            if (/^0x[0-9a-f]+$/i.test(clientId) && clientId.length === signingKeyId.length && !matchesSigningKey) {
                this.sendError(ws, ImErrorType.INVALID_PROOF, "Client ID does not match signing key")
                return
            }
            if (clientId.length > 256 && !matchesSigningKey) {
                this.sendError(ws, ImErrorType.INVALID_MESSAGE, "Client ID is too long")
                return
            }
            if (!newProof && !legacyProof) {
                this.sendError(
                    ws,
                    ImErrorType.INVALID_PROOF,
                    "Proof does not match public key",
                )
                return
            }
            if (legacyProof && this.registerMode === "strict") {
                this.sendError(ws, ImErrorType.INVALID_PROOF, "Legacy registration proof disabled in strict mode")
                return
            }

            // Validate the proof. Any client may send one, so it waits
            // behind the same cap as an HTTP request's signature check.
            let verified: boolean
            try {
                verified = await TxValidatorPool.getInstance().verifyUnlessBusy(deserializedProof)
            } catch (error) {
                if (!(error instanceof PoolBusyError)) throw error
                this.sendError(ws, ImErrorType.INTERNAL_ERROR, "Node busy, retry later")
                return
            }

            if (!verified) {
                this.sendError(ws, ImErrorType.INVALID_PROOF, "Invalid proof")
                return
            }
            if (newProof && clientId !== signingKeyId) {
                this.sendError(ws, ImErrorType.INVALID_PROOF, "Client ID does not match signing key")
                return
            }
            if (this.registrationChallenges.get(ws) !== challenge) {
                this.sendError(ws, ImErrorType.INVALID_PROOF, "Registration challenge expired")
                return
            }
            // Another registration may have completed while verification ran.
            // Keep the occupied-ID check and insertion in the same synchronous turn.
            if (this.peers.has(clientId)) {
                this.sendError(
                    ws,
                    ImErrorType.CLIENT_ID_TAKEN,
                    `Client ID ${clientId} is already taken`,
                )
                return
            }
            this.registrationChallenges.delete(ws)
            this.peers.set(clientId, {
                id: clientId,
                ws,
                publicKey: publicKeyUint8Array,
                signingPublicKey,
                deliverQueued: newProof,
                keyBound: matchesSigningKey,
            })
            log.info(`Peer registered with ID: ${clientId}`)

            // Send confirmation to the registering peer
            ws.send(
                JSON.stringify({
                    type: "register",
                    payload: { success: true, clientId },
                }),
            )

            await this.deliverOfflineMessages(ws, clientId)
        } catch (error) {
            log.error("Registration error:", error)
            this.sendError(
                ws,
                ImErrorType.INTERNAL_ERROR,
                "Failed to complete registration",
            )
        }
    }

    /**
     * Handles peer discovery requests
     * @param ws - The WebSocket requesting peer discovery
     */
    private handleDiscover(ws: WebSocket) {
        try {
            const peerList = Array.from(this.peers.keys())
            ws.send(
                JSON.stringify({
                    type: "discover",
                    payload: { peers: peerList },
                }),
            )
        } catch (error) {
            log.error("Discovery error:", error)
            this.sendError(
                ws,
                ImErrorType.INTERNAL_ERROR,
                "Failed to retrieve peer list",
            )
        }
    }

    /**
     * Handles message routing between peers
     * @param ws - The WebSocket sending the message
     * @param payload - Message payload containing target ID and message content
     */
    private async handlePeerMessage(
        ws: WebSocket,
        payload: {
            targetId: string
            message: SerializedEncryptedObject
        },
    ) {
        try {
            const senderId = this.getPeerIdByWebSocket(ws)
            if (!senderId) {
                this.sendError(
                    ws,
                    ImErrorType.REGISTRATION_REQUIRED,
                    "You must register before sending messages",
                )
                return
            }

            // Check if target peer exists BEFORE blockchain write (prevent DoS)
            const targetPeer = this.peers.get(payload.targetId)

            if (!targetPeer) {
                if (this.registerMode !== "strict" || !/^0x[0-9a-f]{64}$/.test(payload.targetId)) {
                    this.sendError(ws, ImErrorType.PEER_NOT_FOUND, "Recipient is offline and cannot receive queued messages")
                    return
                }
                // Store as offline message if target is not online
                // REVIEW: PR Fix #3 #5 - Store to database first (easier to rollback), then blockchain (best-effort)
                // REVIEW: PR Fix #2 - Removed redundant rate limit check; storeOfflineMessage has authoritative check with mutex
                // Admitted before the row, so a refused message writes nothing
                const lease = this.admitChainWrite(ws, senderId)
                if (!lease) return
                try {
                    await this.queueOfflineMessage(ws, senderId, payload)
                } finally {
                    lease.release()
                }
                return
            }

            // REVIEW: PR Fix #5 - Make blockchain storage mandatory for online path consistency
            // Create blockchain transaction for online message
            const lease = this.admitChainWrite(ws, senderId)
            if (!lease) return
            try {
                await this.storeMessageOnBlockchain(senderId, payload.targetId, payload.message)
            } catch (error) {
                handleError(error, "NETWORK", { source: "signaling server" })
                this.sendError(ws, ImErrorType.INTERNAL_ERROR, "Failed to store message")
                return  // Abort on blockchain failure for audit trail consistency
            } finally {
                lease.release()
            }

            // Forward the message to the target peer
            targetPeer.ws.send(
                JSON.stringify({
                    type: "message",
                    payload: {
                        message: payload.message,
                        fromId: senderId,
                        // False: the sender chose its ID, it is not its key
                        fromKeyBound: this.peers.get(senderId)?.keyBound === true,
                    },
                }),
            )
        } catch (error) {
            log.error("Message routing error:", error)
            this.sendError(
                ws,
                ImErrorType.INTERNAL_ERROR,
                "Failed to route message",
            )
        }
    }

    /**
     * Handles requests for a peer's public key
     * @param ws - The WebSocket requesting the public key
     * @param targetId - The ID of the peer whose public key is requested
     */
    private handlePublicKeyRequest(ws: WebSocket, targetId: string) {
        try {
            const targetPeer = this.peers.get(targetId)
            if (!targetPeer) {
                this.sendError(
                    ws,
                    ImErrorType.PEER_NOT_FOUND,
                    `Target peer ${targetId} not found`,
                )
                return
            }

            // Send the public key to the requesting peer
            ws.send(
                JSON.stringify({
                    type: "public_key_response",
                    payload: {
                        peerId: targetId,
                        publicKey: Array.from(targetPeer.publicKey),
                        // False: whoever registered the ID first chose it,
                        // so this key need not be its holder's
                        keyBound: targetPeer.keyBound,
                    },
                }),
            )
        } catch (error) {
            log.error("Public key request error:", error)
            this.sendError(
                ws,
                ImErrorType.INTERNAL_ERROR,
                "Failed to retrieve public key",
            )
        }
    }

    /**
     * Sends a question to a specific peer
     * @param peerId - The ID of the peer to send the question to
     * @param question - The question to send
     */
    private sendQuestionToPeer(peerId: string, question: any): void {
        try {
            const peer = this.peers.get(peerId)
            if (!peer) {
                log.error(`Target peer ${peerId} not found`)
                return
            }

            const questionId = crypto.randomUUID()

            // Send the question to the peer
            peer.ws.send(
                JSON.stringify({
                    type: "server_question",
                    payload: {
                        questionId,
                        question,
                    },
                }),
            )

            log.debug(`Question sent to peer ${peerId} with ID ${questionId}`)
        } catch (error) {
            log.error("Error sending question to peer:", error)
        }
    }

    // Temporary storage for response handlers
    private responseHandlers: Set<(ws: WebSocket, message: string) => void> =
        new Set()

    // Add a response handler
    private addResponseHandler(
        handler: (ws: WebSocket, message: string) => void,
    ): void {
        this.responseHandlers.add(handler)
    }

    // Remove a response handler
    private removeResponseHandler(
        handler: (ws: WebSocket, message: string) => void,
    ): void {
        this.responseHandlers.delete(handler)
    }

    /**
     * Retrieves the peer ID associated with a WebSocket connection
     * @param ws - The WebSocket to look up
     * @returns The peer ID or undefined if not found
     */
    private getPeerIdByWebSocket(ws: WebSocket): string | undefined {
        for (const [id, peer] of this.peers.entries()) {
            if (peer.ws === ws) {
                return id
            }
        }
        return undefined
    }

    /**
     * Broadcasts a peer disconnection event to all connected peers
     * @param disconnectedId - The ID of the disconnected peer
     */
    private broadcastPeerDisconnected(disconnectedId: string) {
        try {
            const message = JSON.stringify({
                type: "peer_disconnected",
                payload: { peerId: disconnectedId },
            })

            for (const peer of this.peers.values()) {
                peer.ws.send(message)
            }
        } catch (error) {
            log.error("Broadcast error:", error)
            // Don't send error here as the peer is already disconnected
        }
    }

    /**
     * Keeps a message to an offline account: an `offline_messages` row, then
     * its chain transaction; the row is rolled back if the write fails.
     */
    private async queueOfflineMessage(
        ws: WebSocket,
        senderId: string,
        payload: { targetId: string; message: SerializedEncryptedObject },
    ) {
        let messageId: string
        try {
            // @ts-ignore - We know this returns a string ID now
            messageId = await this.storeOfflineMessage(senderId, payload.targetId, payload.message) as unknown as string
        } catch (error) {
            handleError(error, "NETWORK", { source: "signaling server" })
            // REVIEW: PR Fix #2 - Provide specific error message for rate limit
            const errorMsg = error instanceof Error ? error.message : String(error)
            if (errorMsg?.includes("has reached the offline message limit")) {
                this.sendError(
                    ws,
                    ImErrorType.INTERNAL_ERROR,
                    `The recipient's offline queue is full (${MAX_OFFLINE_MESSAGES_PER_RECIPIENT} messages). Please wait for recipient to come online.`,
                )
            } else if (errorMsg?.includes("exceeded offline message limit")) {
                this.sendError(
                    ws,
                    ImErrorType.INTERNAL_ERROR,
                    `Offline message limit reached (${this.MAX_OFFLINE_MESSAGES_PER_SENDER} messages). Please wait for recipient to come online.`,
                )
            } else {
                this.sendError(ws, ImErrorType.INTERNAL_ERROR, "Failed to store offline message")
            }
            return
        }

        // REVIEW: PR Fix - CodeRabbit Issue #1 - Make blockchain storage mandatory for audit trail consistency
        // Then store to blockchain (mandatory for audit trail consistency with online path)
        try {
            await this.storeMessageOnBlockchain(senderId, payload.targetId, payload.message)
        } catch (error) {
            handleError(error, "NETWORK", { source: "signaling server" })
            // Rollback DB storage
            if (messageId) {
                await this.rollbackOfflineMessage(messageId, senderId)
            }
            this.sendError(ws, ImErrorType.INTERNAL_ERROR, "Failed to store offline message")
            return  // Abort on blockchain failure for audit trail consistency
        }
        // REVIEW: PR Fix #11 - Use proper success message instead of error for offline storage
        ws.send(JSON.stringify({
            type: "message_queued",
            payload: {
                targetId: payload.targetId,
                status: "offline",
                message: "Message stored for offline delivery",
            },
        }))
    }

    /**
     * A lease for one chain write by this sender over this connection, or
     * null after telling the sender the node is busy.
     */
    private admitChainWrite(ws: WebSocket, senderId: string) {
        const address = (ws as unknown as { data?: { address?: string } }).data?.address ?? "unknown"
        const lease = this.chainWrites.admit(senderId, address)
        if (!lease) this.sendError(ws, ImErrorType.INTERNAL_ERROR, CHAIN_WRITE_BUSY)
        return lease
    }

    /**
     * Stores a message on the blockchain
     *
     * REVIEW: PR Fix #6 - Authentication Architecture
     *
     * Current Implementation: Node Signing
     * - Node signs transactions with its own private key
     * - Provides: Tamper detection, integrity verification
     * - Limitations: No sender authentication, no non-repudiation
     *
     * Recommended Implementation: Sender Signing
     * - Clients sign messages with their private key before sending
     * - Server verifies sender signature instead of creating one
     * - Provides: True authentication, non-repudiation, sender accountability
     *
     * Migration Path:
     * 1. Add 'signature' field to ImPeerMessage payload (types/IMMessage.ts)
     * 2. Update client SDK to sign messages before sending
     * 3. Add signature verification in handlePeerMessage()
     * 4. Deprecate node signing in favor of verified sender signatures
     *
     * @param senderId - The ID of the sender
     * @param targetId - The ID of the target recipient
     * @param message - The encrypted message content
     */
    private async storeMessageOnBlockchain(senderId: string, targetId: string, message: SerializedEncryptedObject) {
        // The nonce comes from the node's account and pool, not a counter
        // that a restart resets to 0 below the account nonce.
        return await withNodeTxNonce(async nonce => {
            const nodeIdentity = getSharedState.publicKeyHex
            if (!nodeIdentity) {
                throw new Error("[Signaling Server] Node public key not available for message persistence")
            }

            const timestamp = Date.now()
            const transaction = new Transaction()
            transaction.content = {
                type: "instantMessaging",
                from: nodeIdentity,
                to: targetId,
                from_ed25519_address: nodeIdentity,
                amount: 0,
                data: ["instantMessaging", { senderId, targetId, message, timestamp }] as any,
                gcr_edits: [],
                nonce,
                timestamp,
                transaction_fee: {
                    network_fee: 0,
                    rpc_fee: 0,
                    additional_fee: 0,
                    // DEM-665: IM signaling tx is signed client-side;
                    // a validating node populates rpc_address during
                    // confirmTransaction (P6).
                    rpc_address: null,
                },
            }
            transaction.status = ""

            // REVIEW: P2 — fork-aware serialization for IM tx hash. Fetch
            // the chain head once and reuse it as the mempool reference so
            // gating and reference block stay consistent.
            const referenceBlock = await Chain.getLastBlockNumber()
            // Signed with the rest of the content, as for a client's transaction.
            Object.assign(transaction.content, { reference_block: referenceBlock })
            transaction.hash = Hashing.sha256(
                serializeTransactionContent(transaction.content, referenceBlock),
            )
            const signature = await TxValidatorPool.getInstance().sign(
                getSharedState.signingAlgorithm,
                txSignaturePreimageForPendingBlock(transaction.hash),
            )
            transaction.signature = {
                type: getSharedState.signingAlgorithm,
                data: uint8ArrayToHex(signature.signature),
            } as any

            // Add to mempool
            // REVIEW: PR Fix #13 - Add error handling for blockchain storage consistency
            try {
                const { error } = await Mempool.addTransaction({
                    ...transaction,
                    reference_block: referenceBlock,
                })
                if (error) {
                    throw new Error(error)
                }
            } catch (error) {
                handleError(error, "NETWORK", { source: "signaling server" })
                throw error // Rethrow to be caught by caller's error handling
            }
        })
    }

    /**
     * Stores a message in the database for offline delivery
     *
     * REVIEW: PR Fix #6 - Same authentication architecture issue as storeMessageOnBlockchain()
     * See storeMessageOnBlockchain() documentation for full details on recommended sender signing approach.
     *
     * @param senderId - The ID of the sender
     * @param targetId - The ID of the target recipient
     * @param message - The encrypted message content
     */
    private async storeOfflineMessage(senderId: string, targetId: string, message: SerializedEncryptedObject) {
        // REVIEW: PR Fix #2 - Use mutex to prevent rate limit bypass via race conditions
        // Acquire lock before checking/modifying count to ensure atomic operation
        return await this.countMutex.runExclusive(async () => {
            // REVIEW: PR Fix #9 - Defensive rate limiting check (in case method is called from other locations)
            const currentCount = this.offlineMessageCounts.get(senderId) || 0
            if (currentCount >= this.MAX_OFFLINE_MESSAGES_PER_SENDER) {
                throw new Error(`Sender ${senderId} has exceeded offline message limit (${this.MAX_OFFLINE_MESSAGES_PER_SENDER})`)
            }

            const db = await Datasource.getInstance()
            const offlineMessageRepository = db.getDataSource().getRepository(OfflineMessage)

            const queued = await offlineMessageRepository.count({
                where: { recipientPublicKey: targetId, status: "pending" },
            })
            if (queued >= MAX_OFFLINE_MESSAGES_PER_RECIPIENT) {
                throw new Error(`Recipient has reached the offline message limit (${MAX_OFFLINE_MESSAGES_PER_RECIPIENT})`)
            }

            // REVIEW: PR Fix - Use deterministic key ordering for consistent hashing
            const timestamp = Date.now()
            const messageContent = JSON.stringify({
                message,      // Keys in alphabetical order
                senderId,
                targetId,
                timestamp,
            })
            const messageHash = Hashing.sha256(messageContent)

            // NOTE: Future improvement - will be replaced with sender signature verification once client-side signing is implemented
            // Current: Sign with node's private key for integrity (not authentication)
            // REVIEW: PR Fix #14 - Add null safety check for private key access (location 2/3)
            if (!getSharedState.identity?.ed25519?.privateKey) {
                throw new Error("[Signaling Server] Private key not available for offline message signing")
            }

            const signature = Cryptography.sign(messageHash, getSharedState.identity.ed25519.privateKey)

            const offlineMessage = offlineMessageRepository.create({
                recipientPublicKey: targetId,
                senderPublicKey: senderId,
                messageHash,
                encryptedContent: message,
                signature: Buffer.from(signature).toString("base64"),
                // REVIEW: PR Fix #9 - timestamp is string type to match TypeORM bigint behavior
                timestamp: Date.now().toString(),
                status: "pending",
            })

            await offlineMessageRepository.save(offlineMessage)

            // REVIEW: PR Fix #9 - Increment count after successful save
            this.offlineMessageCounts.set(senderId, currentCount + 1)

            return offlineMessage.id
        })
    }

    /**
     * Rolls back an offline message storage operation (used when blockchain write fails)
     * @param messageId - The ID of the message to delete
     * @param senderId - The ID of the sender to decrement count for
     */
    private async rollbackOfflineMessage(messageId: string, senderId: string) {
        await this.countMutex.runExclusive(async () => {
            try {
                const db = await Datasource.getInstance()
                const offlineMessageRepository = db.getDataSource().getRepository(OfflineMessage)
                await offlineMessageRepository.delete(messageId)

                const currentCount = this.offlineMessageCounts.get(senderId) || 0
                this.offlineMessageCounts.set(senderId, Math.max(0, currentCount - 1))
                if (this.offlineMessageCounts.get(senderId) === 0) {
                    this.offlineMessageCounts.delete(senderId)
                }
                log.debug(`[Signaling Server] Rolled back offline message ${messageId} for sender ${senderId}`)
            } catch (error) {
                log.error(`[Signaling Server] Failed to rollback offline message ${messageId}:`, error)
            }
        })
    }

    /**
     * Retrieves offline messages for a specific recipient
     * @param recipientId - The ID of the recipient
     * @returns Array of offline messages
     */
    private async getOfflineMessages(recipientId: string): Promise<OfflineMessage[]> {
        const db = await Datasource.getInstance()
        const offlineMessageRepository = db.getDataSource().getRepository(OfflineMessage)

        // REVIEW: PR Fix #10 - Add chronological ordering for message delivery
        return await offlineMessageRepository.find({
            where: { recipientPublicKey: recipientId, status: "pending" },
            order: { timestamp: "ASC", id: "ASC" },
            take: OFFLINE_DELIVERY_BATCH,
        })
    }

    /**
     * Sends one batch in order and marks each sent message; stops at the
     * first failure so later messages are not delivered before it.
     * @returns how many messages were sent
     */
    private async sendOfflineBatch(
        ws: WebSocket,
        peerId: string,
        batch: OfflineMessage[],
        offlineMessageRepository: Repository<OfflineMessage>,
        senderCounts: Map<string, number>,
    ): Promise<number> {
        let sent = 0
        for (const msg of batch) {
            // REVIEW: PR Fix #7 - Check WebSocket readyState before sending to prevent silent failures
            if (ws.readyState !== WebSocket.OPEN) {
                log.info(`[NETWORK] WebSocket not open for ${peerId}, stopping delivery`)
                break
            }

            try {
                ws.send(JSON.stringify({
                    type: "message",
                    payload: {
                        message: msg.encryptedContent,
                        fromId: msg.senderPublicKey,
                        timestamp: Number(msg.timestamp),
                    },
                }))

                // REVIEW: PR Fix #7 #10 - Mark as "sent" (not "delivered") since WebSocket.send() doesn't guarantee receipt
                if (ws.readyState !== WebSocket.OPEN) break
                await offlineMessageRepository.update(msg.id, { status: "sent" })
                sent++
                senderCounts.set(msg.senderPublicKey, (senderCounts.get(msg.senderPublicKey) || 0) + 1)
            } catch (error) {
                // Break on first failure to maintain message ordering; undelivered
                // messages are retried when the peer reconnects
                handleError(error, "NETWORK", { source: "signaling server" })
                break
            }
        }
        return sent
    }

    /**
     * Delivers offline messages to a peer when they come online
     *
     * REVIEW: PR Fix #6 - Transactional message delivery with error handling
     * Only marks messages as delivered after successful WebSocket send to prevent message loss
     * Breaks on first failure to maintain message ordering and prevent partial delivery
     *
     * @param ws - The WebSocket connection of the peer
     * @param peerId - The ID of the peer
     */
    private async deliverOfflineMessages(ws: WebSocket, peerId: string) {
        const peer = this.peers.get(peerId)
        if (!peer || peer.ws !== ws || peer.deliverQueued !== true) return

        // Get DB/repository once before loop for better performance
        const db = await Datasource.getInstance()
        const offlineMessageRepository = db.getDataSource().getRepository(OfflineMessage)

        let sentCount = 0
        const senderCounts = new Map<string, number>()

        // One batch at a time: a sent message leaves the pending set, so the
        // next read starts after it. Stop at a short batch or a failed send;
        // the queue cap bounds the rounds.
        const rounds = Math.ceil(MAX_OFFLINE_MESSAGES_PER_RECIPIENT / OFFLINE_DELIVERY_BATCH) + 1
        for (let round = 0; round < rounds; round++) {
            const batch = await this.getOfflineMessages(peerId)
            const sent = await this.sendOfflineBatch(ws, peerId, batch, offlineMessageRepository, senderCounts)
            sentCount += sent
            if (sent < batch.length || batch.length < OFFLINE_DELIVERY_BATCH) break
        }

        // REVIEW: PR Fix #9 - Reset offline message counts for senders after successful delivery
        if (sentCount > 0) {
            // REVIEW: PR Fix #2 - Use mutex to prevent lost updates during concurrent deliveries
            for (const [senderId, count] of senderCounts.entries()) {
                await this.countMutex.runExclusive(async () => {
                    const currentCount = this.offlineMessageCounts.get(senderId) || 0
                    const newCount = Math.max(0, currentCount - count)
                    if (newCount === 0) {
                        this.offlineMessageCounts.delete(senderId)
                    } else {
                        this.offlineMessageCounts.set(senderId, newCount)
                    }
                })
            }
            log.info(`[NETWORK] Sent ${sentCount} offline messages to ${peerId}`)
        }
    }

    /**
     * Disconnects the server and cleans up resources
     */
    public disconnect(): void {
        // Close all peer connections
        for (const peer of this.peers.values()) {
            try {
                peer.ws.close()
            } catch (error) {
                log.error("Error closing peer connection:", error)
            }
        }

        // Clear the peers map
        this.peers.clear()

        // Stop the server
        this.server.stop()

        log.info("Signaling server disconnected")
    }
}

// Create and start the signaling server if this file is run directly
if (import.meta.main) {
    const signalingServer = new SignalingServer(3005)
}
