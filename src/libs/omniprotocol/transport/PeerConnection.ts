// REVIEW: PeerConnection - Bidirectional TCP socket wrapper for peer connections
import log from "src/utilities/logger"
import { handleError } from "src/errors"
import { Socket } from "net"
import { EventEmitter } from "events"
import forge from "node-forge"
import { keccak_256 } from "@noble/hashes/sha3.js"
import { FrameTooLargeError, MessageFramer } from "./MessageFramer"
import type { OmniMessageHeader, ParsedOmniMessage } from "../types/message"
import type { AuthBlock } from "../auth/types"
import { SignatureAlgorithm, SignatureMode } from "../auth/types"
import { timestampedSignedData } from "../auth/signedData"
import { getSharedState } from "src/utilities/sharedState"
import { peerSocketLookup } from "src/libs/peer/peerTransport"
import {
    ConnectionState,
    ConnectionStateValue,
    ConnectionStateUtils,
    SequenceIdRange,
    CONNECTION_REPLY_SEQUENCE,
    type ConnectionOrigin,
    type ConnectionOptions,
    type PendingRequest,
    type ConnectionInfo,
    type ParsedConnectionString,
    parseConnectionString,
} from "./types"
import {
    ConnectionTimeoutError,
    RequestTimeoutError,
    SigningError,
    InvalidAuthBlockFormatError,
    ConnectionError,
    ConnectionLostError,
    OmniProtocolError,
    ReplyTooLargeError,
} from "../types/errors"
import {
    ERROR_CODE_UNAUTHORIZED,
    OMNI_MAX_FAILED_AUTH,
    OMNI_MAX_SERVING_PER_CONNECTION,
    OMNI_MAX_SERVING_PER_VALIDATOR_CONNECTION,
    OMNI_MAX_READ_HOLD_MS,
    OMNI_MAX_UNSENT_REPLY_BYTES,
    OMNI_UNSENT_VALIDATOR_CONNECTION_BYTES,
    PEER_CLOSE_GRACE_MS,
    PREAUTH_MAX_PAYLOAD_SIZE,
    UNSIGNED_NODE_CALL_MAX_PAYLOAD_SIZE,
    LATE_ANSWERS_MAX,
    UNSOLICITED_REPLIES_PER_MINUTE,
    CONNECTION_REPLY_MAX_BYTES,
} from "../constants"
import { omniBufferBudget, omniUnsentBudget, partialFrameDeadlineMs } from "./bufferBudget"
import { omniAuthFailures } from "./authFailures"
import { nodeCallBudget, newNodeCallConnectionBucket } from "./nodeCallBudget"
import { dispatchOmniMessage } from "../protocol/dispatcher"
import { OmniOpcode } from "../protocol/opcodes"
import { RateLimiter } from "../ratelimit"
import { ConnectionPool } from "./ConnectionPool"
import { isCapacityRefusal } from "../server/socketCap"

/**
 * Whether the chain lists `identity` as a validator: the staked set and the
 * eligible pool, the rule committee membership uses. A failed lookup is no.
 */
async function lookupValidator(identity: string): Promise<boolean> {
    try {
        const { isMergePeerEligible } = await import(
            "src/libs/consensus/mergePeerEligibility"
        )
        return await isMergePeerEligible(identity)
    } catch (error) {
        log.warning(
            `[PeerConnection] Validator lookup failed for ${identity}: ${error}`,
        )
        return false
    }
}

/**
 * Global sequence ID manager for the node.
 * Ensures unique sequence IDs across all connections,
 * enabling cross-connection response routing.
 * Wraps around when range is exhausted.
 */
class SequenceManager {
    private static outboundSequence: number = SequenceIdRange.OUTBOUND_START

    static next(): number {
        const seq = this.outboundSequence++
        if (this.outboundSequence > SequenceIdRange.OUTBOUND_END) {
            this.outboundSequence = SequenceIdRange.OUTBOUND_START
        }
        return seq
    }
}

/**
 * Search sibling connections for an in-flight request.
 * Used when response arrives on different connection than request was sent.
 */
/**
 * Answers a peer still owes to requests of ours on a connection to it that
 * was lost: it may send them on another connection to us, where they are
 * late answers rather than unsolicited ones. Per peer identity, at most
 * LATE_ANSWERS_MAX each, for at most LOST_ANSWERS_PEERS peers.
 */
const lostAnswers = new Map<string, number>()
const LOST_ANSWERS_PEERS = 1024

function noteLostAnswers(identity: string, count: number): void {
    if (count <= 0) return
    const owed = Math.min((lostAnswers.get(identity) ?? 0) + count, LATE_ANSWERS_MAX)
    lostAnswers.delete(identity)
    if (lostAnswers.size >= LOST_ANSWERS_PEERS) {
        lostAnswers.delete(lostAnswers.keys().next().value!)
    }
    lostAnswers.set(identity, owed)
}

function takeLostAnswer(identity: string): boolean {
    const owed = lostAnswers.get(identity) ?? 0
    if (owed <= 0) return false
    if (owed === 1) lostAnswers.delete(identity)
    else lostAnswers.set(identity, owed - 1)
    return true
}

function findInFlightRequestAcrossConnections(
    peerIdentity: string,
    sequence: number,
    excludeConnection: PeerConnection,
): { connection: PeerConnection; pending: PendingRequest } | undefined {
    let pool: ConnectionPool
    try {
        pool = ConnectionPool.getInstance()
    } catch {
        // Standalone connections have no pool to search.
        return undefined
    }
    const connections = pool.getConnections(peerIdentity)

    for (const conn of connections) {
        if (conn === excludeConnection) continue
        const pending = conn.inFlightRequests.get(sequence)
        if (pending) {
            return { connection: conn, pending }
        }
    }

    return undefined
}

/**
 * PeerConnection manages a single bidirectional TCP connection to a peer node
 *
 * Supports both:
 * - OUTBOUND connections: We initiate TCP connect to remote peer
 * - INBOUND connections: Remote peer connects to us (socket passed to constructor)
 *
 * State machine (numeric scale):
 * - Negative: Terminal states (ERROR, CLOSED, CLOSING)
 * - Zero: UNINITIALIZED (outbound only)
 * - 1-9: Connecting states (CONNECTING, CONNECTED, PENDING_AUTH)
 * - 10+: Usable states (AUTHENTICATED, READY, IDLE)
 *
 * Features:
 * - Bidirectional message handling (can send AND receive requests)
 * - Message framing using MessageFramer for parsing TCP stream
 * - Request-response correlation via sequence IDs (partitioned by origin)
 * - Idle timeout with graceful transition
 * - In-flight request tracking with timeout handling
 */
export class PeerConnection extends EventEmitter {
    public socket: Socket | null = null
    private framer: MessageFramer = new MessageFramer()
    private _state: ConnectionStateValue
    private _peerIdentity: string
    public connectionString: string
    public parsedConnection: ParsedConnectionString | null = null

    /**
     * Connection origin - who initiated the TCP connection
     * 'outbound': We connected to the peer
     * 'inbound': Peer connected to us
     */
    public readonly origin: ConnectionOrigin
    /** A server at capacity refuses the connection in its first reply. */
    private receivedReply = false
    private refusedAtCapacity = false

    // Request tracking for outbound requests we send
    // Public for cross-connection response routing (fallback lookup)
    public readonly inFlightRequests: Map<number, PendingRequest> = new Map()
    private readonly unmatchedReplyTimes: number[] = []
    /** Requests of ours that timed out, whose answers may still arrive. */
    private lateAnswersExpected = 0

    // Peer requests this node is still answering. Closing the socket loses
    // the answer: the peer's pending request waits on this socket only.
    private servingRequests = 0
    /** Closes the connection when held reads outlast OMNI_MAX_READ_HOLD_MS. */
    private readHoldTimer: NodeJS.Timeout | null = null
    private readHeldAt = 0
    /** Unsent reply bytes this connection has reported to omniUnsentBudget. */
    private unsentCounted = 0
    /** A drain listener is waiting to report the write buffer again. */
    private drainWatched = false

    // Auth blocks from this peer that failed verification (OMNI_MAX_FAILED_AUTH).
    private failedAuth = 0
    // Partial-frame bytes this connection has reported to omniBufferBudget.
    private bufferedCounted = 0
    // Closes the connection when a started frame does not finish in time.
    private partialFrameTimer: NodeJS.Timeout | null = null
    private partialFrameStartedAt = 0
    /** The frame size the running deadline was set for. */
    private partialFrameBytes = 0
    // Whether the chain lists the identity an inbound auth block proved as a
    // validator; set while that first request is still being answered.
    private validatorVerdict: Promise<boolean> | null = null

    /** Looks up whether a proven identity is a validator; replaceable in tests. */
    static validatorLookup: (identity: string) => Promise<boolean> =
        lookupValidator
    /** Time a started frame of a given size has to finish; replaceable in tests. */
    static partialFrameDeadline: (frameBytes: number) => number =
        partialFrameDeadlineMs
    /** How long reads may stay held for unsent replies; replaceable in tests. */
    static readHoldLimitMs = OMNI_MAX_READ_HOLD_MS

    // Timing and lifecycle
    private idleTimer: NodeJS.Timeout | null = null
    private authTimer: NodeJS.Timeout | null = null
    private idleTimeout: number = 10 * 60 * 1000 // 10 minutes default
    private connectTimeout = 5000 // 5 seconds
    private authTimeout = 5000 // 5 seconds
    private connectedAt: number | null = null
    private createdAt: number = Date.now()
    private lastActivity: number = Date.now()

    // Rate limiting (for inbound connections)
    private rateLimiter?: RateLimiter
    private readonly untrustedNodeCallBucket = newNodeCallConnectionBucket()
    // Set once the chain lists the proven identity as a validator: its
    // requests then count on its own identity, not on the source IP it may
    // share (NAT, proxy) with clients that can flood that IP's budget.
    private provenValidator = false

    // Outbound only: settles once the peer has verified an auth block from
    // us on this socket, after which it accepts full-size frames.
    private identityProof: Promise<void> | null = null

    /**
     * Create a new PeerConnection
     *
     * @param peerIdentity Peer public key or identifier (can be temporary for inbound until auth)
     * @param connectionString Connection string (e.g., "tcp://ip:port") - empty for inbound
     * @param socket Optional existing socket for inbound connections
     * @param rateLimiter Rate limiter for the requests the peer sends on this connection
     */
    constructor(
        peerIdentity: string,
        connectionString: string,
        socket?: Socket,
        rateLimiter?: RateLimiter,
    ) {
        super()
        this._peerIdentity = peerIdentity
        this.connectionString = connectionString
        this.rateLimiter = rateLimiter
        // Either side of a connection may send requests; answers travel as 0xff.
        this.framer.capSmallRequests()
        this.framer.setNodeCallAdmission(bytes => {
            return nodeCallBudget.accept(this.remoteIp(), this.untrustedNodeCallBucket, bytes)
        })

        if (socket) {
            // INBOUND connection - socket already connected
            this.origin = "inbound"
            this.socket = socket
            this._state = ConnectionState.PENDING_AUTH
            this.connectedAt = Date.now()
            // Only a proven validator may make us buffer a 16 MiB frame
            // (markProvenValidator); a free key alone does not lift the cap.
            // An answer to a request we sent on any connection to this peer
            // may still be full size.
            this.framer.setMaxPayloadSize(PREAUTH_MAX_PAYLOAD_SIZE)
            this.framer.setLargeFrameAllowance(
                (opcode, sequence) =>
                    opcode === 0xff && this.awaitsResponse(sequence),
            )
            // A peer may answer our request on a connection it opened; the
            // answer is held to that request's bound here too.
            this.framer.setUnwantedReply(
                (sequence, payloadLength) =>
                    sequence !== CONNECTION_REPLY_SEQUENCE &&
                    this.overReplyCap(sequence, payloadLength),
            )
            this.setupSocketHandlers()
            this.startAuthTimeout()
        } else {
            // OUTBOUND connection - will connect later
            this.origin = "outbound"
            this._state = ConnectionState.UNINITIALIZED
            // The peer we dial has proven nothing either: it gets the pre-auth
            // frame cap, and only an answer to a request of ours may be full size.
            this.framer.setMaxPayloadSize(PREAUTH_MAX_PAYLOAD_SIZE)
            this.framer.setLargeFrameAllowance(
                (opcode, sequence) =>
                    opcode === 0xff && sequence !== CONNECTION_REPLY_SEQUENCE && this.awaitsResponse(sequence),
            )
            // An answer no request of ours waits for, or one larger than its
            // request allows, is dropped from its header, before its body is
            // read. The connection reply is the server's capacity refusal: a
            // small first frame, never a later or larger one.
            this.framer.setUnwantedReply((sequence, payloadLength) =>
                sequence === CONNECTION_REPLY_SEQUENCE
                    ? this.receivedReply || payloadLength > CONNECTION_REPLY_MAX_BYTES
                    : !this.awaitsResponse(sequence) || this.overReplyCap(sequence, payloadLength),
            )
        }
    }

    /**
     * Get current peer identity
     */
    get peerIdentity(): string {
        return this._peerIdentity
    }

    /**
     * Update peer identity (used after authentication for inbound connections)
     */
    setPeerIdentity(identity: string): void {
        const oldIdentity = this._peerIdentity
        this._peerIdentity = identity
        if (oldIdentity !== identity) {
            this.emit("identityChanged", { from: oldIdentity, to: identity })
        }
    }

    /**
     * Get current connection state
     */
    getState(): ConnectionStateValue {
        return this._state
    }

    /**
     * Get unique socket identifier that is reproducible on both sides of the connection.
     *
     * The ID is a keccak256 hash of the sorted endpoints (ip:port pairs), ensuring
     * both the client and server compute the same identifier for the same connection.
     *
     * @returns Hex string hash of the socket endpoints, or null if socket not connected
     */
    get socketId(): string | null {
        if (
            !this.socket ||
            !this.socket.localAddress ||
            !this.socket.remoteAddress
        ) {
            return null
        }

        const localEndpoint = `${this.socket.localAddress}:${this.socket.localPort}`
        const remoteEndpoint = `${this.socket.remoteAddress}:${this.socket.remotePort}`

        // Sort endpoints so both sides produce the same hash
        const endpoints = [localEndpoint, remoteEndpoint].sort()
        const data = endpoints.join("|")

        // Hash with keccak256 for a compact, unique identifier
        const hash = keccak_256(Buffer.from(data, "utf8"))
        return Buffer.from(hash).toString("hex")
    }

    /** The identity this connection proved is a validator (see ConnectionPool). */
    markProvenValidator(): void {
        this.provenValidator = true
        this.framer.setMaxPayloadSize(MessageFramer.MAX_PAYLOAD_SIZE)
        this.framer.trustNodeCalls()
    }

    isProvenValidator(): boolean {
        return this.provenValidator
    }

    /**
     * Whether the identity an inbound auth block proved is a validator,
     * once the chain has answered; false before any identity is proven.
     */
    provenValidatorVerdict(): Promise<boolean> {
        return this.validatorVerdict ?? Promise.resolve(this.provenValidator)
    }

    /** Whether `sequence` is a request of ours, on any connection to this peer, still waiting for its answer. */
    private awaitsResponse(sequence: number): boolean {
        return (
            this.inFlightRequests.has(sequence) ||
            findInFlightRequestAcrossConnections(
                this._peerIdentity,
                sequence,
                this,
            ) !== undefined
        )
    }

    /**
     * Check if connection can be used for messaging
     */
    isUsable(): boolean {
        return ConnectionStateUtils.isUsable(this._state)
    }

    /**
     * Check if connection is ready for requests
     */
    isReady(): boolean {
        return this._state === ConnectionState.READY
    }

    /**
     * Establish TCP connection to peer (OUTBOUND only)
     *
     * @param options Connection options (timeout, retries)
     * @returns Promise that resolves when connection is READY
     */
    async connect(options: ConnectionOptions = {}): Promise<void> {
        if (this.origin === "inbound") {
            throw new Error("Cannot call connect() on inbound connection")
        }

        if (
            this._state !== ConnectionState.UNINITIALIZED &&
            this._state !== ConnectionState.CLOSED
        ) {
            throw new Error(
                `Cannot connect from state ${ConnectionStateUtils.getName(
                    this._state,
                )}, must be UNINITIALIZED or CLOSED`,
            )
        }

        this.parsedConnection = parseConnectionString(this.connectionString)
        this.identityProof = null
        this.receivedReply = false
        this.refusedAtCapacity = false
        this.unmatchedReplyTimes.length = 0
        this.lateAnswersExpected = 0
        this.setState(ConnectionState.CONNECTING)

        return new Promise((resolve, reject) => {
            const timeout = options.timeout ?? this.connectTimeout

            const timeoutTimer = setTimeout(() => {
                if (this.socket) {
                    this.socket.removeAllListeners()
                    this.socket.destroy()
                }

                this.setState(ConnectionState.ERROR)
                reject(
                    new ConnectionTimeoutError(
                        `Connection timeout after ${timeout}ms`,
                    ),
                )
            }, timeout)

            this.socket = new Socket()
            this.socket.setKeepAlive(true, 30_000)

            this.socket.on("connect", () => {
                clearTimeout(timeoutTimer)
                this.connectedAt = Date.now()
                this.resetIdleTimer()

                // For outbound, move directly to READY (peer is in our peerlist)
                this.setState(ConnectionState.READY)
                resolve()
            })

            this.setupSocketHandlers()

            this.socket.on("error", (error: Error) => {
                clearTimeout(timeoutTimer)
                this.setState(ConnectionState.ERROR)
                reject(error)
            })

            // Initiate connection
            const lookup = peerSocketLookup()
            this.socket.connect({
                port: this.parsedConnection.port,
                host: this.parsedConnection.host,
                ...(lookup ? { lookup } : {}),
            })
        })
    }

    /**
     * Setup socket event handlers
     */
    private setupSocketHandlers(): void {
        if (!this.socket) return

        this.socket.on("data", (chunk: Buffer) => {
            this.handleIncomingData(chunk)
        })

        this.socket.on("close", () => {
            this.handleSocketClose()
        })

        this.socket.on("error", (error: Error) => {
            log.error(
                `[PeerConnection] ${this._peerIdentity} socket error: ${error}`,
            )
            this.emit("error", error)
        })

        // Configure socket options
        this.socket.setNoDelay(true) // Disable Nagle's algorithm for low latency
    }

    /**
     * Start authentication timeout for inbound connections
     */
    private startAuthTimeout(): void {
        if (this.origin !== "inbound") return

        this.authTimer = setTimeout(() => {
            if (this._state === ConnectionState.PENDING_AUTH) {
                log.warning(
                    `[PeerConnection] ${this._peerIdentity} authentication timeout`,
                )
                this.close()
            }
        }, this.authTimeout)
    }

    /**
     * Send request and await response (request-response pattern)
     *
     * @param opcode OmniProtocol opcode
     * @param payload Message payload
     * @param options Request options (timeout)
     * @returns Promise resolving to response payload
     */
    async send(
        opcode: number,
        payload: Buffer,
        options: ConnectionOptions = {},
    ): Promise<Buffer> {
        if (this.refusedAtCapacity) {
            throw new ConnectionLostError("Connection refused at capacity", true)
        }
        if (!this.isUsable()) {
            throw new Error(
                `Cannot send message in state ${ConnectionStateUtils.getName(
                    this._state,
                )}, must be AUTHENTICATED or READY`,
            )
        }

        const sequence = SequenceManager.next()
        const timeout = options.timeout ?? 30000 // 30 second default

        return new Promise((resolve, reject) => {
            const timeoutTimer = setTimeout(() => {
                this.inFlightRequests.delete(sequence)
                this.lateAnswersExpected = Math.min(this.lateAnswersExpected + 1, LATE_ANSWERS_MAX)
                reject(
                    new RequestTimeoutError(
                        `Request timeout after ${timeout}ms`,
                    ),
                )
            }, timeout)

            // Store pending request for response correlation
            this.inFlightRequests.set(sequence, {
                resolve,
                reject,
                timer: timeoutTimer,
                sentAt: Date.now(),
                maxReplyBytes: options.maxReplyBytes,
            })

            // Encode and send message
            const header: OmniMessageHeader = {
                version: 1,
                opcode,
                sequence,
                payloadLength: payload.length,
            }

            const messageBuffer = MessageFramer.encodeMessage(header, payload)
            this.socket.write(messageBuffer)

            this.lastActivity = Date.now()
            this.resetIdleTimer()
        })
    }

    /**
     * Send authenticated request and await response
     *
     * @param opcode OmniProtocol opcode
     * @param payload Message payload
     * @param privateKey Ed25519 private key for signing
     * @param publicKey Ed25519 public key for identity
     * @param options Request options (timeout)
     * @returns Promise resolving to response payload
     */
    async sendAuthenticated(
        opcode: number,
        payload: Buffer,
        privateKey: Buffer,
        publicKey: Buffer,
        options: ConnectionOptions = {},
    ): Promise<Buffer> {
        if (this.refusedAtCapacity) {
            throw new ConnectionLostError("Connection refused at capacity", true)
        }
        if (!this.isUsable()) {
            throw new Error(
                `Cannot send message in state ${ConnectionStateUtils.getName(
                    this._state,
                )}, must be AUTHENTICATED or READY`,
            )
        }

        // The peer holds a fresh inbound socket to the pre-auth frame cap
        // until an auth block from it verifies, and auth travels with each
        // request, so a large first request would get the socket closed.
        if (
            this.origin === "outbound" &&
            payload.length > (opcode === OmniOpcode.NODE_CALL
                ? UNSIGNED_NODE_CALL_MAX_PAYLOAD_SIZE : PREAUTH_MAX_PAYLOAD_SIZE) &&
            payload.length <= MessageFramer.MAX_PAYLOAD_SIZE
        ) {
            await this.proveIdentity(privateKey, publicKey, options)
        }

        const sequence = SequenceManager.next()
        const timeout = options.timeout ?? 30000 // 30 second default
        const timestamp = Date.now()

        // Unknown network: a signature without it would verify anywhere.
        const genesisHash = getSharedState.genesisBlockHash
        if (!genesisHash) {
            throw new SigningError(
                "Genesis hash not known yet; refusing to sign Omni auth",
            )
        }

        const dataToSign = timestampedSignedData(
            genesisHash,
            this._peerIdentity,
            opcode,
            sequence,
            timestamp,
            payload,
        )

        // Sign with Ed25519 using node-forge
        let signature: Uint8Array
        try {
            const signatureBuffer = forge.pki.ed25519.sign({
                message: dataToSign,
                privateKey: privateKey as forge.pki.ed25519.NativeBuffer,
            })
            signature = new Uint8Array(signatureBuffer)
        } catch (e) {
            // No cause: handleError prints the cause chain's messages
            throw new SigningError(
                `Ed25519 signing failed (privateKey length: ${
                    privateKey.length
                } bytes) (${e instanceof Error ? "Error" : typeof e})`,
            )
        }

        // Build auth block
        const auth: AuthBlock = {
            algorithm: SignatureAlgorithm.ED25519,
            signatureMode: SignatureMode.SIGN_TIMESTAMPED_PAYLOAD_HASH,
            timestamp,
            identity: publicKey,
            signature: Buffer.from(signature),
        }

        return new Promise((resolve, reject) => {
            const timeoutTimer = setTimeout(() => {
                this.inFlightRequests.delete(sequence)
                this.lateAnswersExpected = Math.min(this.lateAnswersExpected + 1, LATE_ANSWERS_MAX)
                reject(
                    new RequestTimeoutError(
                        `Request timeout after ${timeout}ms`,
                    ),
                )
            }, timeout)

            // Store pending request for response correlation
            this.inFlightRequests.set(sequence, {
                resolve,
                reject,
                timer: timeoutTimer,
                sentAt: Date.now(),
                maxReplyBytes: options.maxReplyBytes,
            })

            // Encode and send message with auth
            const header: OmniMessageHeader = {
                version: 1,
                opcode,
                sequence,
                payloadLength: payload.length,
            }

            const messageBuffer = MessageFramer.encodeMessage(
                header,
                payload,
                auth,
            )
            this.socket.write(messageBuffer)

            this.lastActivity = Date.now()
            this.resetIdleTimer()
        })
    }

    /**
     * Have the peer verify our identity on this socket with a small signed
     * PROTO_PING. A peer that caps pre-auth frames binds the identity as
     * soon as the auth block verifies, before it answers, so a request
     * written after the answer is read under the full frame limit. Older
     * peers have no cap and just answer the ping. Concurrent callers share
     * one ping; a failed one is retried by the next large request.
     */
    proveIdentity(
        privateKey: Buffer,
        publicKey: Buffer,
        options: ConnectionOptions,
    ): Promise<void> {
        if (!this.identityProof) {
            const proof = this.sendAuthenticated(
                OmniOpcode.PROTO_PING,
                Buffer.alloc(0),
                privateKey,
                publicKey,
                options,
            ).then(response => {
                // A refused auth block comes back as a JSON error payload,
                // not as a ping response with status 200.
                if (response.length < 2 || response.readUInt16BE(0) !== 200) {
                    throw new ConnectionError(
                        `Peer ${this._peerIdentity} did not accept our identity proof`,
                    )
                }
            })
            proof.catch(() => {
                if (this.identityProof === proof) {
                    this.identityProof = null
                }
            })
            this.identityProof = proof
        }
        return this.identityProof
    }

    /**
     * Send one-way message (fire-and-forget, no response expected)
     *
     * @param opcode OmniProtocol opcode
     * @param payload Message payload
     */
    sendOneWay(opcode: number, payload: Buffer): void {
        if (!this.isUsable()) {
            throw new Error(
                `Cannot send message in state ${ConnectionStateUtils.getName(
                    this._state,
                )}, must be AUTHENTICATED or READY`,
            )
        }

        const sequence = SequenceManager.next()

        const header: OmniMessageHeader = {
            version: 1,
            opcode,
            sequence,
            payloadLength: payload.length,
        }

        const messageBuffer = MessageFramer.encodeMessage(header, payload)
        this.socket.write(messageBuffer)

        this.lastActivity = Date.now()
        this.resetIdleTimer()
    }

    /**
     * Send response to an incoming request
     *
     * @param sequence Original request sequence ID
     * @param payload Response payload
     */
    async sendResponse(sequence: number, payload: Buffer): Promise<void> {
        let owner: PeerConnection | null = null

        if (this.socket?.writable) {
            owner = this
        } else {
            // TRY: Find other usable connection to peer
            const pool = ConnectionPool.getInstance()
            const connections = pool.getConnections(this._peerIdentity)

            for (const connection of connections) {
                if (
                    connection.socketId !== this.socketId &&
                    connection.socket?.writable
                ) {
                    owner = connection
                    break
                }
            }
        }

        if (!owner) {
            // INFO: We can't find a connection to peer,
            // RETURN!
            return
        }

        const header: OmniMessageHeader = {
            version: 1,
            opcode: 0xff, // Generic response opcode
            sequence,
            payloadLength: payload.length,
        }

        const messageBuffer = MessageFramer.encodeMessage(header, payload)
        return owner.writeReply(messageBuffer, owner === this ? "primary" : "secondary")
    }

    /**
     * Write a reply on this connection's socket, and apply its backpressure
     * here, on the connection that owns the socket.
     */
    private writeReply(messageBuffer: Buffer, label: "primary" | "secondary"): Promise<void> {
        const socket = this.socket
        return new Promise<void>(resolve => {
            const accepted = socket.write(messageBuffer, error => {
                if (error) {
                    log.warning(
                        `[PeerConnection] Peer: ${this._peerIdentity}, ` +
                            `response write failed on [${label}] socket ${this.socketId}: ${error.message}`,
                    )
                }
                resolve()
            })
            this.afterReplyWrite(socket, accepted)
        })
    }

    /**
     * Account for what a reply write left unsent. Past the unsent budget a
     * connection that is not a proven validator is closed. Past
     * OMNI_MAX_UNSENT_REPLY_BYTES the node stops reading the peer's requests
     * until the replies drain, so a peer that never reads its answers stops
     * at the TCP window instead of growing our write buffer. Reads are held
     * only after a refused write, which guarantees a later `drain`.
     */
    private afterReplyWrite(socket: Socket, accepted: boolean): void {
        if (this.reportUnsent(socket)) return
        if (accepted) return
        this.watchDrain(socket)
        const unsent = socket.writableLength
        if (typeof unsent === "number" && unsent > OMNI_MAX_UNSENT_REPLY_BYTES) {
            this.holdReads(socket)
        }
    }

    /** Report the write buffer to the budget; true when that closed us. */
    private reportUnsent(socket: Socket): boolean {
        const unsent = typeof socket.writableLength === "number" ? socket.writableLength : 0
        const over = omniUnsentBudget.update(this.remoteIp(), this.unsentCounted, unsent)
        this.unsentCounted = unsent
        if (
            this.provenValidator
                ? unsent <= OMNI_UNSENT_VALIDATOR_CONNECTION_BYTES
                : !over
        ) {
            return false
        }
        log.warning(
            `[PeerConnection] ${this._peerIdentity} closed: unsent replies past the budget`,
        )
        this.close().catch(() => {})
        return true
    }

    private watchDrain(socket: Socket): void {
        if (this.drainWatched) return
        this.drainWatched = true
        socket.once("drain", () => {
            this.drainWatched = false
            if (socket.destroyed) return
            this.reportUnsent(socket)
            this.releaseHeldReads(socket)
        })
    }

    private holdReads(socket: Socket): void {
        if (this.readHoldTimer) return
        socket.pause()
        // The peer cannot finish a frame we are not reading, so the frame's
        // deadline stops for the pause and resumes with the time it had left.
        this.readHeldAt = Date.now()
        this.clearPartialFrameTimer(false)
        this.readHoldTimer = setTimeout(() => {
            this.readHoldTimer = null
            log.warning(
                `[PeerConnection] ${this._peerIdentity} closed: replies unread for ${PeerConnection.readHoldLimitMs} ms`,
            )
            this.close().catch(() => {})
        }, PeerConnection.readHoldLimitMs)
        this.readHoldTimer.unref?.()
    }

    private releaseHeldReads(socket: Socket): void {
        if (!this.readHoldTimer) return
        clearTimeout(this.readHoldTimer)
        this.readHoldTimer = null
        if (this.partialFrameBytes > 0) {
            this.partialFrameStartedAt += Date.now() - this.readHeldAt
            this.armPartialFrameTimer()
        }
        socket.resume()
    }

    /**
     * Send error response to an incoming request
     *
     * @param sequence Original request sequence ID
     * @param errorCode Error code (2 bytes)
     * @param errorMessage Error message string
     */
    async sendErrorResponse(
        sequence: number,
        errorCode: number,
        errorMessage: string,
    ): Promise<void> {
        if (!this.socket.writable) {
            log.error(
                "Attempted to send error response to a closed connection, returning!",
            )
            return
        }

        const messageBuffer = Buffer.from(errorMessage, "utf8")
        const payload = Buffer.allocUnsafe(2 + messageBuffer.length)
        payload.writeUInt16BE(errorCode, 0)
        messageBuffer.copy(payload, 2)

        return this.sendResponse(sequence, payload)
    }

    /**
     * Gracefully close the connection
     * Sends proto_disconnect (0xF4) before closing socket
     */
    async close(): Promise<void> {
        if (
            this._state === ConnectionState.CLOSED ||
            this._state === ConnectionState.CLOSING
        ) {
            return
        }

        this.setState(ConnectionState.CLOSING)
        this.releaseBuffered()

        // Clear timers
        if (this.idleTimer) {
            clearTimeout(this.idleTimer)
            this.idleTimer = null
        }
        if (this.authTimer) {
            clearTimeout(this.authTimer)
            this.authTimer = null
        }

        // Reject all pending requests
        this.noteLostRequests()
        for (const [, pending] of this.inFlightRequests) {
            clearTimeout(pending.timer)
            pending.reject(
                new ConnectionLostError("Connection closing", this.refusedAtCapacity),
            )
        }
        this.inFlightRequests.clear()

        // Send proto_disconnect (0xF4) if socket is available and usable
        if (this.socket && this.isUsable()) {
            try {
                this.sendOneWay(0xf4, Buffer.alloc(0))
            } catch {
                // Ignore errors during disconnect
            }
        }

        this.framer.clear()

        // Close socket
        return new Promise(resolve => {
            const socket = this.socket
            if (!socket) {
                this.setState(ConnectionState.CLOSED)
                resolve()
                return
            }

            let settled = false
            const finish = () => {
                if (settled) return
                settled = true
                clearTimeout(forceTimer)
                this.setState(ConnectionState.CLOSED)
                resolve()
            }
            const forceTimer = setTimeout(() => {
                socket.destroy()
                finish()
            }, PEER_CLOSE_GRACE_MS)

            socket.once("close", finish)
            socket.end()
        })
    }

    /**
     * Get connection information for monitoring
     */
    getInfo(): ConnectionInfo & {
        origin: ConnectionOrigin
        createdAt: number
    } {
        return {
            peerIdentity: this._peerIdentity,
            connectionString: this.connectionString,
            state: this._state,
            connectedAt: this.connectedAt,
            lastActivity: this.lastActivity,
            inFlightCount: this.inFlightRequests.size,
            origin: this.origin,
            createdAt: this.createdAt,
        }
    }

    /**
     * Get last activity timestamp
     */
    getLastActivity(): number {
        return this.lastActivity
    }

    /**
     * Get created at timestamp
     */
    getCreatedAt(): number {
        return this.createdAt
    }

    /**
     * Handle incoming TCP data
     */
    private handleIncomingData(chunk: Buffer): void {
        // Nothing read after close() is ever handled, and a peer that keeps
        // the socket open must not be able to grow the framer meanwhile.
        if (ConnectionStateUtils.isTerminal(this._state)) {
            return
        }

        this.lastActivity = Date.now()
        this.resetIdleTimer()

        // Add data to framer
        this.framer.addData(chunk)

        let completed = false
        try {
            // Extract all complete messages
            let message = this.framer.extractMessage()
            while (message) {
                completed = true
                this.handleMessage(message).catch(error => {
                    handleError(error, "NETWORK", {
                        source: "OmniProtocol PeerConnection.handleMessage",
                    })
                })
                if (ConnectionStateUtils.isTerminal(this._state)) return
                message = this.framer.extractMessage()
            }
        } catch (error) {
            if (
                error instanceof FrameTooLargeError &&
                    (this._state === ConnectionState.PENDING_AUTH ||
                        error.kind === "nodeCall" ||
                        error.kind === "authBlock" ||
                        // A node we dialled sends us answers, which are
                        // never oversized unless it means to flood us.
                        (this.origin === "outbound" && error.kind === "connection"))
            ) {
                // The rest of an oversized frame cannot be read as new headers.
                log.warning(
                    `[PeerConnection] ${this._peerIdentity} closed: ${error.message}`,
                )
                this.close().catch(() => {})
                return
            }
            handleError(error, "NETWORK", {
                source: "OmniProtocol PeerConnection.handleIncomingData",
            })
            if (error instanceof InvalidAuthBlockFormatError) {
                return
            }
        } finally {
            this.guardPartialFrame(completed)
        }
    }

    /**
     * Report what this connection now holds in partial frames, close it if
     * it takes the node or its IP past the buffer budget (proven validators
     * excepted), and give a started frame a deadline to finish.
     */
    private guardPartialFrame(completed: boolean): void {
        if (ConnectionStateUtils.isTerminal(this._state)) return
        this.framer.releaseSpare()
        const held = this.framer.getBufferSize()
        // The budget counts the memory held, which outlives the frames read.
        const retained = this.framer.getRetainedBytes()
        const over = omniBufferBudget.update(
            this.remoteIp(),
            this.bufferedCounted,
            retained,
        )
        this.bufferedCounted = retained
        if (over && !this.provenValidator) {
            log.warning(
                `[PeerConnection] ${this._peerIdentity} closed: partial frames past the buffer budget`,
            )
            this.close().catch(() => {})
            return
        }

        if (completed || held === 0) this.clearPartialFrameTimer()
        if (held === 0) return
        // The deadline is the frame's, counted from its first byte: a header
        // split across chunks announces its size only once it is whole.
        const frameBytes = this.framer.announcedFrameBytes()
        if (this.partialFrameTimer && frameBytes <= this.partialFrameBytes) return
        if (!this.partialFrameTimer) this.partialFrameStartedAt = Date.now()
        this.clearPartialFrameTimer(false)
        this.partialFrameBytes = frameBytes
        this.armPartialFrameTimer()
    }

    /** Closes the connection if the started frame is not whole by its deadline. */
    private armPartialFrameTimer(): void {
        // Reads held for our own unsent replies: armed again on drain.
        if (this.readHoldTimer) return
        const deadline = PeerConnection.partialFrameDeadline(this.partialFrameBytes)
        const left = Math.max(0, this.partialFrameStartedAt + deadline - Date.now())
        this.partialFrameTimer = setTimeout(() => {
            this.partialFrameTimer = null
            if (this.framer.getBufferSize() === 0) return
            log.warning(
                `[PeerConnection] ${this._peerIdentity} closed: a frame did not finish within ${deadline} ms`,
            )
            this.close().catch(() => {})
        }, left)
        this.partialFrameTimer.unref?.()
    }

    private clearPartialFrameTimer(frameDone = true): void {
        if (this.partialFrameTimer) {
            clearTimeout(this.partialFrameTimer)
            this.partialFrameTimer = null
        }
        if (frameDone) this.partialFrameBytes = 0
    }

    /** Stop counting this connection's partial frames against the budget. */
    private releaseBuffered(): void {
        this.clearPartialFrameTimer()
        if (this.bufferedCounted > 0) {
            omniBufferBudget.update(this.remoteIp(), this.bufferedCounted, 0)
            this.bufferedCounted = 0
        }
        if (this.readHoldTimer) {
            clearTimeout(this.readHoldTimer)
            this.readHoldTimer = null
        }
        if (this.unsentCounted > 0) {
            omniUnsentBudget.update(this.remoteIp(), this.unsentCounted, 0)
            this.unsentCounted = 0
        }
    }

    private remoteIp(): string {
        return this.socket?.remoteAddress || "unknown"
    }

    /**
     * Handle a complete decoded message - bidirectional demultiplexing
     *
     * Determines if message is:
     * 1. A RESPONSE to our outbound request (resolve pending promise)
     * 2. An incoming REQUEST from peer (dispatch to handler)
     */
    private async handleMessage(message: ParsedOmniMessage): Promise<void> {
        const { header, payload, auth } = message

        if (message.budgetRejected) {
            await this.sendResponse(header.sequence, Buffer.from(JSON.stringify({
                error: "NODE_CALL byte budget exceeded", code: 0xf429,
                retryAfterMs: nodeCallBudget.retryAfterMs(this.remoteIp(), this.untrustedNodeCallBucket, header.payloadLength),
            })))
            return
        }

        if (message.unsolicited) {
            const owner = this.pendingRequest(header.sequence)
            if (owner && this.overReplyCap(header.sequence, header.payloadLength)) {
                const { connection, pending } = owner
                clearTimeout(pending.timer)
                connection.inFlightRequests.delete(header.sequence)
                pending.reject(new ReplyTooLargeError(header.payloadLength, pending.maxReplyBytes!))
                return
            }
            return this.noteUnsolicitedReply()
        }

        if (header.opcode === 0xff) {
            const firstReply = !this.receivedReply
            this.receivedReply = true
            if (this._state === ConnectionState.PENDING_AUTH) {
                // A rerouted answer can follow the first request before verification finishes.
                if (this.servingRequests > 0) return this.discardUnmatchedReply()
                return this.rejectPendingAuthReply()
            }
            if (header.sequence === CONNECTION_REPLY_SEQUENCE) {
                // A refusing server never reads requests, even if we already wrote one.
                if (
                    this.origin === "outbound" &&
                    firstReply &&
                    isCapacityRefusal(payload as Buffer)
                ) {
                    this.refusedAtCapacity = true
                    return this.close()
                }
                return this.discardUnmatchedReply()
            }

            const pending = this.inFlightRequests.get(header.sequence)
            if (pending) {
                // This is a response - resolve the pending request
                clearTimeout(pending.timer)
                this.inFlightRequests.delete(header.sequence)
                pending.resolve(payload as Buffer)
                return
            }

            // Fallback: Check sibling connections for cross-connection response routing
            // This handles the case where request was sent on connection A but response arrives on connection B
            const crossConnection = findInFlightRequestAcrossConnections(
                this._peerIdentity,
                header.sequence,
                this,
            )
            if (crossConnection) {
                const { connection, pending: crossPending } = crossConnection
                clearTimeout(crossPending.timer)
                connection.inFlightRequests.delete(header.sequence)
                crossPending.resolve(payload as Buffer)
                log.debug(
                    `[PeerConnection] ${this._peerIdentity} resolved cross-connection response for sequence ${header.sequence}`,
                )
                return
            }

            return this.discardUnmatchedReply()
        }

        // Otherwise, it's an incoming REQUEST - dispatch to handler
        await this.handleIncomingRequest(header, payload as Buffer, auth, !!message.largeUntrustedNodeCall)
    }

    /**
     * An answer on our outbound connection that no request waits for. A late
     * answer to a request of ours that timed out is expected; past those, a
     * peer that keeps sending them (64 a minute) is disconnected.
     */
    /** Whether the answer to our request `sequence` is larger than it allows. */
    private overReplyCap(sequence: number, payloadLength: number): boolean {
        const max = this.pendingRequest(sequence)?.pending.maxReplyBytes
        return max !== undefined && payloadLength > max
    }

    /** Our request `sequence` waiting for its answer, on this or another connection to this peer. */
    private pendingRequest(
        sequence: number,
    ): { connection: PeerConnection; pending: PendingRequest } | undefined {
        const pending = this.inFlightRequests.get(sequence)
        if (pending) return { connection: this, pending }
        return findInFlightRequestAcrossConnections(this._peerIdentity, sequence, this)
    }

    private noteUnsolicitedReply(): Promise<void> | void {
        if (this.lateAnswersExpected > 0) {
            this.lateAnswersExpected--
            return
        }
        if (takeLostAnswer(this._peerIdentity)) return
        const now = performance.now()
        const times = this.unmatchedReplyTimes
        while (times.length && times[0] <= now - 60_000) times.shift()
        if (times.push(now) >= UNSOLICITED_REPLIES_PER_MINUTE) return this.close()
    }

    /** Requests of ours this connection loses, whose answers may come on another one. */
    private noteLostRequests(): void {
        // Only an identity this connection proved, or the one we dialled
        if (this._peerIdentity === "pending") return
        noteLostAnswers(this._peerIdentity, this.inFlightRequests.size)
    }

    private discardUnmatchedReply(): Promise<void> | void {
        // On a connection we dialled, late answers to our timed-out requests
        // are expected; past those the peer is held to the unsolicited limit.
        if (this.origin === "outbound") return this.noteUnsolicitedReply()
        // Late or rerouted answers can arrive in bursts after a timeout or disconnect.
        if (this.provenValidator) return

        const now = performance.now()
        const times = this.unmatchedReplyTimes
        while (times.length && times[0] <= now - 60_000) times.shift()
        if (times.push(now) >= 64) return this.close()
    }

    private rejectPendingAuthReply(): Promise<void> {
        const ip = this.remoteIp()
        this.rateLimiter?.checkIPRequest(ip)
        omniAuthFailures.note(ip)
        this.failedAuth++
        return this.close()
    }

    /**
     * Handle an incoming request from peer
     * Performs authentication, rate limiting, and dispatches to appropriate handler
     */
    private async handleIncomingRequest(
        header: OmniMessageHeader,
        payload: Buffer,
        auth: AuthBlock | null,
        largeUntrustedNodeCall: boolean,
    ): Promise<void> {
        // Requests past the cap are answered without running a handler, on
        // inbound and outbound connections alike.
        const maxServing = this.provenValidator
            ? OMNI_MAX_SERVING_PER_VALIDATOR_CONNECTION
            : OMNI_MAX_SERVING_PER_CONNECTION
        if (this.servingRequests >= maxServing) {
            await this.sendErrorResponse(
                header.sequence,
                0xf429,
                "Too many requests in flight on this connection",
            )
            return
        }

        // A reply in the same read can arrive while validator eligibility is pending.
        this.servingRequests++
        try {
            // Check rate limits (on inbound and outbound connections alike)
            if (this.rateLimiter) {
                const ipAddress = this.socket?.remoteAddress || "unknown"

                // Check IP-based rate limit
                let ipResult: { allowed: boolean; reason?: string; daily?: boolean } = this.provenValidator
                    ? { allowed: true }
                    : this.rateLimiter.checkIPRequest(ipAddress)
                // A validator sharing an address with a client that spent the
                // day's budget must still be able to prove itself: a request whose
                // auth block names a validator skips the daily budget, and the
                // dispatcher refuses it below unless the signature holds.
                if (
                    !ipResult.allowed && ipResult.daily && auth &&
                    await PeerConnection.validatorLookup("0x" + auth.identity.toString("hex")).catch(() => false)
                ) {
                    ipResult = { allowed: true }
                }
                if (!ipResult.allowed) {
                    log.warning(
                        `[PeerConnection] ${this._peerIdentity} IP rate limit exceeded: ${ipResult.reason}`,
                    )
                    await this.sendErrorResponse(
                        header.sequence,
                        0xf429, // Too Many Requests
                        ipResult.reason || "Rate limit exceeded",
                    )
                    return
                }

                // Check identity-based rate limit
                if (this.isUsable()) {
                    const identityResult = this.rateLimiter.checkIdentityRequest(
                        this._peerIdentity,
                    )
                    if (!identityResult.allowed) {
                        log.warning(
                            `[PeerConnection] ${this._peerIdentity} identity rate limit exceeded: ${identityResult.reason}`,
                        )
                        await this.sendErrorResponse(
                            header.sequence,
                            0xf429,
                            identityResult.reason || "Rate limit exceeded",
                        )
                        return
                    }
                }
            }

            // Dispatch to handler
            const responsePayload = await dispatchOmniMessage({
                message: { header, payload, auth },
                context: {
                    peerIdentity: this._peerIdentity,
                    connectionId: `${this.socket?.remoteAddress}:${this.socket?.remotePort}`,
                    remoteAddress: this.socket?.remoteAddress || "unknown",
                    isAuthenticated: this.isUsable(),
                    isProvenValidator: () => this.provenValidatorVerdict(),
                },
                fallbackToHttp: async () => {
                    throw new Error(
                        "HTTP fallback not available on server side",
                    )
                },
                onAuthVerified: async identity => {
                    await this.adoptVerifiedIdentity(identity)
                    if (largeUntrustedNodeCall && header.payloadLength > PREAUTH_MAX_PAYLOAD_SIZE && !this.provenValidator) {
                        throw new OmniProtocolError("Large NODE_CALL requires an eligible validator", ERROR_CODE_UNAUTHORIZED)
                    }
                },
            })

            // Send response
            await this.sendResponse(header.sequence, responsePayload)
        } catch (error) {
            if (error instanceof ConnectionError) {
                log.error(
                    `[PeerConnection] ${this._peerIdentity} handler error: ${error}`,
                )
                this.emit("error", error)
                return
            }

            log.error(
                `[PeerConnection] ${this._peerIdentity} handler error: ${error}`,
            )

            handleError(error, "NETWORK", { source: "PeerConnection.handler" })
            // Send error response
            // The code tells the caller whether a handler ran: a refusal at
            // authentication did not act on the request, so it may resend it.
            const errorPayload = Buffer.from(
                JSON.stringify({
                    error: error instanceof Error ? error.message : String(error),
                    ...(error instanceof OmniProtocolError ? { code: error.code } : {}),
                }),
            )
            await this.sendResponse(header.sequence, errorPayload)

            // A block that fails verification on a connection that has not
            // proven who it is ends the connection, and so do repeated
            // failures on any connection, or any failure once its address
            // is past its budget across connections. A missing block only
            // gets the error, so a peer with a skewed clock can retry.
            if (
                auth &&
                error instanceof OmniProtocolError &&
                error.code === ERROR_CODE_UNAUTHORIZED
            ) {
                const addressOver = omniAuthFailures.note(this.remoteIp())
                if (
                    this._state === ConnectionState.PENDING_AUTH ||
                    ++this.failedAuth >= OMNI_MAX_FAILED_AUTH ||
                    addressOver
                ) {
                    await this.close()
                }
            }
        } finally {
            this.servingRequests--
        }
    }

    /** Waiting for a reply from the peer, or still answering one of its requests. */
    hasPendingWork(): boolean {
        return this.inFlightRequests.size > 0 || this.servingRequests > 0
    }

    /**
     * Binds an inbound connection to the identity a verified auth block
     * proved. Called by the dispatcher after the signature checks out, never
     * from the unverified claim in the block.
     */
    private async adoptVerifiedIdentity(identity: string): Promise<void> {
        // Only peer-dialled sockets can become trusted here. Honest NODE_CALL
        // requests use their own outbound sockets, not sockets we dialled.
        if (this._state !== ConnectionState.PENDING_AUTH) {
            return
        }

        this.setPeerIdentity(identity)
        this.setState(ConnectionState.READY)

        if (this.authTimer) {
            clearTimeout(this.authTimer)
            this.authTimer = null
        }

        // Asked before the request that proved the identity is answered, so
        // a validator that proves itself with a small signed request
        // (sendAuthenticated) finds the full frame cap when it sends more.
        this.validatorVerdict = PeerConnection.validatorLookup(identity)
        this.emit("authenticated", identity)
        log.info(
            `[PeerConnection] ${this._peerIdentity} authenticated via auth block`,
        )
        if (await this.validatorVerdict) this.markProvenValidator()
    }

    /**
     * Handle socket close event
     */
    private handleSocketClose(): void {
        if (this.idleTimer) {
            clearTimeout(this.idleTimer)
            this.idleTimer = null
        }
        if (this.authTimer) {
            clearTimeout(this.authTimer)
            this.authTimer = null
        }

        // Reject all pending requests
        this.noteLostRequests()
        for (const [, pending] of this.inFlightRequests) {
            clearTimeout(pending.timer)
            pending.reject(new ConnectionLostError("Connection closed", this.refusedAtCapacity))
        }
        this.inFlightRequests.clear()
        this.framer.clear()
        this.releaseBuffered()

        if (
            this._state !== ConnectionState.CLOSING &&
            this._state !== ConnectionState.CLOSED
        ) {
            this.setState(ConnectionState.CLOSED)
        }

        this.emit("close")
    }

    /**
     * Reset idle timeout timer
     */
    private resetIdleTimer(): void {
        if (this.idleTimer) {
            clearTimeout(this.idleTimer)
        }

        this.idleTimer = setTimeout(() => {
            if (this.isUsable() && this.inFlightRequests.size === 0) {
                this.setState(ConnectionState.IDLE)
                this.emit("idle")
            }
        }, this.idleTimeout)
    }

    /**
     * Transition to new state with validation
     */
    private setState(newState: ConnectionStateValue): void {
        const oldState = this._state

        // if (!ConnectionStateUtils.canTransition(oldState, newState)) {
        //     log.warning(
        //         `[PeerConnection] Invalid state transition: ${ConnectionStateUtils.getName(
        //             oldState,
        //         )} → ${ConnectionStateUtils.getName(newState)}`,
        //     )
        //     return
        // }

        this._state = newState

        if (oldState !== newState) {
            log.debug(
                `[PeerConnection] ${
                    this._peerIdentity
                } state: ${ConnectionStateUtils.getName(
                    oldState,
                )} → ${ConnectionStateUtils.getName(newState)}`,
            )
            this.emit("stateChange", { from: oldState, to: newState })
        }
    }
}
