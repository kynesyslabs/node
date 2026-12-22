import log from "src/utilities/logger"
import { handleError } from "src/errors"
import { Socket } from "net"
import { EventEmitter } from "events"
import { FrameTooLargeError, MessageFramer } from "../transport/MessageFramer"
import { dispatchOmniMessage } from "../protocol/dispatcher"
import { OmniMessageHeader, ParsedOmniMessage } from "../types/message"
import { RateLimiter } from "../ratelimit"
import {
    ConnectionError,
    InvalidAuthBlockFormatError,
    OmniProtocolError,
} from "../types/errors"
import { ERROR_CODE_UNAUTHORIZED, PREAUTH_MAX_PAYLOAD_SIZE } from "../constants"
import { nodeCallBudget, newNodeCallConnectionBucket } from "../transport/nodeCallBudget"

export type ConnectionState =
    | "PENDING_AUTH" // Waiting for hello_peer
    | "AUTHENTICATED" // hello_peer succeeded
    | "IDLE" // No activity
    | "CLOSING" // Graceful shutdown
    | "CLOSED" // Fully closed

export interface InboundConnectionConfig {
    authTimeout: number
    connectionTimeout: number
    rateLimiter?: RateLimiter
}

/**
 * @deprecated InboundConnection is deprecated and will be removed in a future version.
 * Use PeerConnection from ../transport/PeerConnection instead, which provides unified
 * bidirectional connection handling for both inbound and outbound connections.
 *
 * Migration: Pass an existing socket to PeerConnection constructor to create an inbound connection.
 * PeerConnection supports both receiving messages (via 'request' event) and sending messages
 * (via send/sendAuthenticated methods) on the same connection.
 *
 * InboundConnection handles a single inbound connection from a peer
 * Manages message parsing, dispatching, and response sending
 */
export class InboundConnection extends EventEmitter {
    public socket: Socket
    private connectionId: string
    private framer: MessageFramer
    private state: ConnectionState = "PENDING_AUTH"
    private config: InboundConnectionConfig
    private rateLimiter?: RateLimiter
    private readonly untrustedNodeCallBucket = newNodeCallConnectionBucket()

    private peerIdentity: string | null = null
    // Set once the chain lists the proven identity as a validator: its
    // requests then count on its own identity, not on the source IP it may
    // share (NAT, proxy) with clients that can flood that IP's budget.
    private provenValidator = false
    private createdAt: number = Date.now()
    private lastActivity: number = Date.now()
    private authTimer: NodeJS.Timeout | null = null

    constructor(
        socket: Socket,
        connectionId: string,
        config: InboundConnectionConfig,
    ) {
        super()
        this.socket = socket
        this.connectionId = connectionId
        this.config = config
        this.rateLimiter = config.rateLimiter
        this.framer = new MessageFramer()
        // Same rule as PeerConnection: 4 MiB frames until the chain lists
        // the proven identity as a validator.
        this.framer.setMaxPayloadSize(PREAUTH_MAX_PAYLOAD_SIZE)
        this.framer.capSmallRequests()
        this.framer.setNodeCallAdmission(bytes => {
            return nodeCallBudget.accept(this.socket.remoteAddress || "unknown", this.untrustedNodeCallBucket, bytes)
        })
    }

    /**
     * Start handling connection
     */
    start(): void {
        log.debug(`[InboundConnection] ${this.connectionId} starting`)

        // Setup socket handlers
        this.socket.on("data", (chunk: Buffer) => {
            this.handleIncomingData(chunk)
        })

        this.socket.on("error", (error: Error) => {
            log.error(
                `[InboundConnection] ${this.connectionId} error: ` + error,
            )
            this.emit("error", error)
            this.close()
        })

        this.socket.on("close", () => {
            log.debug(`[InboundConnection] ${this.connectionId} socket closed`)
            this.state = "CLOSED"
            this.emit("close")
        })

        // Start authentication timeout
        this.authTimer = setTimeout(() => {
            if (this.state === "PENDING_AUTH") {
                log.warning(
                    `[InboundConnection] ${this.connectionId} authentication timeout`,
                )
                this.close()
            }
        }, this.config.authTimeout)
    }

    /**
     * Handle incoming TCP data
     */
    private async handleIncomingData(chunk: Buffer): Promise<void> {
        this.lastActivity = Date.now()

        // Add to framer
        this.framer.addData(chunk)

        try {
            // Extract all complete messages
            let message = this.framer.extractMessage()
            while (message) {
                await this.handleMessage(message)
                if (this.state === "CLOSING" || this.state === "CLOSED") return
                message = this.framer.extractMessage()
            }
        } catch (error) {
            if (error instanceof FrameTooLargeError) {
                this.close().catch(() => {})
                this.socket.destroy()
                return
            }
            handleError(error, "NETWORK", { source: "OmniProtocol InboundConnection.handleIncomingData" })
            if (error instanceof InvalidAuthBlockFormatError) {
                return
            }
        }
    }

    /**
     * Handle a complete decoded message
     */
    private async handleMessage(message: ParsedOmniMessage): Promise<void> {
        if (message.budgetRejected) {
            await this.sendResponse(message.header.sequence, Buffer.from(JSON.stringify({
                error: "NODE_CALL byte budget exceeded", code: 0xf429,
                retryAfterMs: nodeCallBudget.retryAfterMs(this.socket.remoteAddress || "unknown", this.untrustedNodeCallBucket, message.header.payloadLength),
            })))
            return
        }
        // REVIEW: Debug logging for peer identity tracking
        log.debug(
            `[InboundConnection] ${
                this.connectionId
            } received opcode 0x${message.header.opcode.toString(16)}`,
        )
        log.debug(
            `[InboundConnection] state=${this.state}, peerIdentity=${
                this.peerIdentity || "null"
            }`,
        )
        if (message.auth) {
            log.debug(
                `[InboundConnection] auth.identity=${
                    message.auth.identity
                        ? "0x" + message.auth.identity.toString("hex")
                        : "null"
                }`,
            )
        }

        // Check rate limits
        if (this.rateLimiter) {
            const ipAddress = this.socket.remoteAddress || "unknown"

            // Check IP-based rate limit
            let ipResult: { allowed: boolean; reason?: string; daily?: boolean } = this.provenValidator
                ? { allowed: true }
                : this.rateLimiter.checkIPRequest(ipAddress)
            // A validator sharing an address with a client that spent the
            // day's budget must still be able to prove itself: a request whose
            // auth block names a validator skips the daily budget, and the
            // dispatcher refuses it below unless the signature holds.
            if (!ipResult.allowed && ipResult.daily && message.auth && await this.namesValidator(message.auth.identity)) {
                ipResult = { allowed: true }
            }
            if (!ipResult.allowed) {
                log.warning(
                    `[InboundConnection] ${this.connectionId} IP rate limit exceeded: ${ipResult.reason}`,
                )
                // Send error response
                await this.sendErrorResponse(
                    message.header.sequence,
                    0xf429, // Too Many Requests
                    ipResult.reason || "Rate limit exceeded",
                )
                return
            }

            // Check identity-based rate limit (if authenticated)
            if (this.peerIdentity) {
                const identityResult = this.rateLimiter.checkIdentityRequest(
                    this.peerIdentity,
                )
                if (!identityResult.allowed) {
                    log.warning(
                        `[InboundConnection] ${this.connectionId} identity rate limit exceeded: ${identityResult.reason}`,
                    )
                    // Send error response
                    await this.sendErrorResponse(
                        message.header.sequence,
                        0xf429, // Too Many Requests
                        identityResult.reason || "Rate limit exceeded",
                    )
                    return
                }
            }
        }

        try {
            // Dispatch to handler
            const responsePayload = await dispatchOmniMessage({
                message,
                context: {
                    peerIdentity: this.peerIdentity || "unknown",
                    connectionId: this.connectionId,
                    remoteAddress: this.socket.remoteAddress || "unknown",
                    isAuthenticated: this.state === "AUTHENTICATED",
                    isProvenValidator: async () => this.provenValidator,
                },
                fallbackToHttp: async () => {
                    throw new Error(
                        "HTTP fallback not available on server side",
                    )
                },
                onAuthVerified: async identity => {
                    await this.adoptVerifiedIdentity(identity)
                    if (message.largeUntrustedNodeCall && message.header.payloadLength > PREAUTH_MAX_PAYLOAD_SIZE && !this.provenValidator) {
                        throw new OmniProtocolError("Large NODE_CALL requires an eligible validator", ERROR_CODE_UNAUTHORIZED)
                    }
                },
            })

            // Send response back to client
            await this.sendResponse(message.header.sequence, responsePayload)
        } catch (error) {
            handleError(error, "NETWORK", { source: "OmniProtocol InboundConnection.handleMessage" })

            if (error instanceof ConnectionError) {
                log.error(
                    `[InboundConnection] ${this.connectionId} handler error: ` +
                        error,
                )
                this.emit("error", error)
                return
            }

            log.error(
                `[InboundConnection] ${this.connectionId} handler error: ` +
                    error,
            )

            // Send error response
            const errorPayload = Buffer.from(
                JSON.stringify({
                    error: String(error),
                    ...(error instanceof OmniProtocolError ? { code: error.code } : {}),
                }),
            )
            await this.sendResponse(message.header.sequence, errorPayload)

            // A block that fails verification on a connection that has not
            // proven who it is ends the connection. A missing block only
            // gets the error, so a peer with a skewed clock can retry.
            if (
                message.auth &&
                error instanceof OmniProtocolError &&
                error.code === ERROR_CODE_UNAUTHORIZED &&
                this.state === "PENDING_AUTH"
            ) {
                await this.close()
            }
        }
    }

    /**
     * Binds the connection to the identity a verified auth block proved.
     * Called by the dispatcher after the signature checks out, never from the
     * unverified claim in the block.
     */
    private async adoptVerifiedIdentity(identity: string): Promise<void> {
        if (this.peerIdentity) {
            return
        }

        this.peerIdentity = identity
        this.state = "AUTHENTICATED"
        const validator = this.markIfValidator(identity)

        if (this.authTimer) {
            clearTimeout(this.authTimer)
            this.authTimer = null
        }

        this.emit("authenticated", identity)
        log.info(
            `[InboundConnection] ${this.connectionId} authenticated via auth block as ${identity}`,
        )
        await validator
    }

    /**
     * Keys are free, so a proven identity alone keeps the per-IP limit; only
     * one the chain lists as a validator is moved off it. Same rule as the
     * connection pool's slot release.
     */
    private async namesValidator(publicKey: Buffer): Promise<boolean> {
        try {
            const { isMergePeerEligible } = await import(
                "src/libs/consensus/mergePeerEligibility"
            )
            return await isMergePeerEligible("0x" + publicKey.toString("hex"))
        } catch {
            return false
        }
    }

    private async markIfValidator(identity: string): Promise<void> {
        try {
            const { isMergePeerEligible } = await import(
                "src/libs/consensus/mergePeerEligibility"
            )
            this.provenValidator = await isMergePeerEligible(identity)
            if (this.provenValidator) {
                this.framer.setMaxPayloadSize(MessageFramer.MAX_PAYLOAD_SIZE)
                this.framer.trustNodeCalls()
            }
        } catch (error) {
            log.warning(
                `[InboundConnection] ${this.connectionId} validator lookup failed for ${identity}, keeping the per-IP limit: ${error instanceof Error ? error.message : String(error)}`,
            )
        }
    }

    /**
     * Send response message back to client
     */
    private async sendResponse(
        sequence: number,
        payload: Buffer,
    ): Promise<void> {
        const header: OmniMessageHeader = {
            version: 1,
            opcode: 0xff, // Generic response opcode
            sequence,
            payloadLength: payload.length,
        }

        const messageBuffer = MessageFramer.encodeMessage(header, payload)

        if (!this.socket.writable) {
            throw new ConnectionError(
                "Inbound connection socket is not writable",
            )
        }

        return new Promise((resolve, reject) => {
            this.socket.write(messageBuffer, error => {
                if (error) {
                    log.error(
                        `[InboundConnection] ${this.connectionId} write error: ` +
                            error,
                    )
                    reject(error)
                } else {
                    resolve()
                }
            })
        })
    }

    /**
     * Send error response
     */
    private async sendErrorResponse(
        sequence: number,
        errorCode: number,
        errorMessage: string,
    ): Promise<void> {
        // Create error payload: 2 bytes error code + error message
        const messageBuffer = Buffer.from(errorMessage, "utf8")
        const payload = Buffer.allocUnsafe(2 + messageBuffer.length)
        payload.writeUInt16BE(errorCode, 0)
        messageBuffer.copy(payload, 2)

        return this.sendResponse(sequence, payload)
    }

    /**
     * Close connection gracefully
     */
    async close(): Promise<void> {
        if (this.state === "CLOSED" || this.state === "CLOSING") {
            return
        }

        this.state = "CLOSING"

        if (this.authTimer) {
            clearTimeout(this.authTimer)
            this.authTimer = null
        }

        return new Promise(resolve => {
            this.socket.once("close", () => {
                this.state = "CLOSED"
                resolve()
            })
            this.socket.end()
        })
    }

    getState(): ConnectionState {
        return this.state
    }

    getLastActivity(): number {
        return this.lastActivity
    }

    getCreatedAt(): number {
        return this.createdAt
    }

    getPeerIdentity(): string | null {
        return this.peerIdentity
    }
}
