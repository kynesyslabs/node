import { DEFAULT_RPC_TIMEOUT_MS } from "./rpcTimeout"
import log from "src/utilities/logger"
import { IPeer, RPCRequest, RPCResponse } from "@kynesyslabs/demosdk/types"
import axios, { AxiosError } from "axios"
import { getSharedState } from "src/utilities/sharedState"
import Cryptography from "../crypto/cryptography"
import { NodeCall } from "../network/manageNodeCall"
import { ucrypto, uint8ArrayToHex } from "@kynesyslabs/demosdk/encryption"
import PeerManager from "./PeerManager"
import { isReplyTooLarge, peerReplyBound, peerReplyLimits } from "./peerReplyLimit"
import { parseBoundedJson } from "../network/boundedJson"
import { PEER_REPLY_SMALL_MAX_BYTES, PEER_REPLY_SMALL_MAX_KEY_NAMES } from "src/utilities/constants"
import { peerTransport } from "./peerTransport"
import { sleep } from "@kynesyslabs/demosdk/utils"
import TxValidatorPool from "../blockchain/validation/txValidatorPool"
import Hashing from "../crypto/hashing"
import {
    AUDIENCE_HEADER,
    RPC_METHOD_HEADER,
    audienceKey,
    BODY_HASH_HEADER,
    httpAuthMessage,
    nextAuthTimestamp,
} from "../network/peerHttpAuth"

export interface SyncData {
    status: boolean
    block: number
    block_hash: string
}

export interface CallOptions {
    /** Protocol selection (default: 'omni' - uses OmniProtocol when enabled, falls back to HTTP) */
    protocol?: "http" | "omni"
    /** Number of retry attempts (default: 3 for longCall) */
    retries?: number
    /** Return the last response if the caller stops before a retry. */
    stopRetry?: () => boolean
    /** Milliseconds between retries (default: 1000) */
    sleepTime?: number
    /** Response codes that don't trigger retry (default: []) */
    allowedCodes?: number[]
    /** Per-attempt answer timeout, HTTP and Omni alike (default: DEFAULT_RPC_TIMEOUT_MS) */
    timeoutMs?: number
    /**
     * Whether an HTTP timeout takes the peer offline (default: true). False
     * for a call on a short budget of the caller's own, whose timeout says
     * little about the peer.
     */
    offlineOnTimeout?: boolean
    /** Largest HTTP answer taken, in bytes; a larger one fails the call (default: none) */
    maxResponseBytes?: number
}

export { DEFAULT_RPC_TIMEOUT_MS }

export default class Peer {
    // connection informations
    public connection: {
        string: string // this is optional and is mostly used for permanent connections
    }
    public identity: string // public key
    // verification informations
    public verification: {
        status: boolean // has been verified against the public key
        message: string // message from the peer at the time of verification
        timestamp: number // timestamp of the verification
    }
    // sync informations // TODO Implement
    public sync: {
        status: boolean // is the peer synced to our last block
        block: number // the last block number we know the peer is synced to
        block_hash: string // the hash of the last block we know the peer is synced to
    }
    // status informations
    public status: {
        online: boolean // is the peer online
        timestamp: number // timestamp of the last online status check
        ready: boolean // is the peer ready to be used (aka 1. synced, 2. verified, 3. online, 4. not in an error state)  // TODO Implement
    }
    // gossip transport binding + self-attested head, learned from signed
    // heights records. Unlike peer.sync this is NOT corroborated against
    // our chain — fast sync's target and the network-ahead check count the
    // height only up to our own head (credibleHeight); claimedHeight and
    // getShard read it as advertised.
    public gossip?: {
        peerId: string
        addrs: string[]
        seq: number
        height?: number
        headHash?: string
    }

    get isLocalNode(): boolean {
        return (
            this.identity ===
            uint8ArrayToHex(getSharedState.keypair.publicKey as Uint8Array)
        )
    }

    // Creating an empty peer
    constructor(url = "", publicKey = "") {
        this.connection = {
            string: url,
        }
        this.identity = publicKey
        this.verification = {
            status: false,
            message: null,
            timestamp: null,
        }
        this.sync = {
            status: false,
            block: null,
            block_hash: null,
        }
        this.status = {
            online: false,
            timestamp: null,
            ready: false,
        }
    }

    // Importing a peer from an IPeer
    static fromIPeer(peer: IPeer): Peer {
        const peerInstance = new Peer()
        peerInstance.connection = peer.connection
        peerInstance.identity = peer.identity
        peerInstance.verification = peer.verification
        peerInstance.sync = peer.sync
        peerInstance.status = peer.status
        return peerInstance
    }

    // REVIEW Method to make the same call with multiple peers
    static async multiCall(
        request: RPCRequest,
        isAuthenticated = true,
        peers: Peer[],
        timeout = 2000,
    ): Promise<RPCResponse[]> {
        const promises = []
        let responses: RPCResponse[] = []
        for (const peer of peers) {
            promises.push(peer.call(request, isAuthenticated))
        }
        // Waiting for all responses
        const start = Date.now()
        while (Date.now() - start < timeout) {
            responses = await Promise.all(promises)
        }
        if (responses.length !== promises.length) {
            log.warning(
                "[PEER] [MULTI CALL] Timeout reached, some responses were missed",
            )
        }
        return responses
    }

    // Methods to handle the peer

    /**
     * Connect to a peer
     * @returns True if the peer is online, false otherwise
     */
    async connect(): Promise<boolean> {
        log.debug(
            "[PEER] Testing connection to peer: " + this.connection.string,
        )
        let response = await this.call({ method: "ping", params: [] })
        // A ping a failed Omni connect cut short proves nothing either way.
        // That failure put the peer on HTTP for the cooldown, so one more
        // ping gets the whole budget.
        if (response.extra?.inconclusive === true) {
            response = await this.call({ method: "ping", params: [] })
        }
        log.debug(
            "[PEER] [PING] Response: " +
                response.result +
                " - " +
                response.response,
        )
        if (response.result === 200) {
            return true
        } else {
            return false
        }
    }

    // Call with retries on fail
    async longCall(
        request: RPCRequest,
        isAuthenticated = true,
        options?: CallOptions,
    ): Promise<RPCResponse> {
        const retries = options?.retries ?? 3
        const sleepTime = options?.sleepTime ?? 1000
        const allowedCodes = options?.allowedCodes ?? []

        let tries = 0
        let response: RPCResponse | null = null
        while (tries < retries) {
            response = await this.call(request, isAuthenticated, options)
            if (
                response.result === 200 ||
                allowedCodes.includes(response.result)
            ) {
                return response
            }
            tries++
            // Sleep for sleepTime milliseconds before next retry
            if (tries < retries) {
                if (options?.stopRetry?.()) return response
                await sleep(sleepTime)
                if (options?.stopRetry?.()) return response
            }
        }

        const methodString =
            request.params.length > 0
                ? `${request.method}.${request.params[0].method}`
                : request.method
        log.error(
            "[PEER] [LONG CALL] [" +
                this.connection.string +
                "] Max retries reached for method: " +
                methodString +
                " - " +
                JSON.stringify(response),
        )
        return {
            result: 400,
            response: "Max retries reached",
            require_reply: false,
            extra: response,
        }
    }

    // Returning the authenticated call without sending the request
    /** NOTE This method is used to add the public key and the signature to the request
     * This is to ensure that the secretary can identify the sender of the request and validate its signature
     * Example: a request with params like [...params] will become [public_key, ...params, signature]
     */
    async authenticatedCallMaker(request: RPCRequest): Promise<RPCRequest> {
        // Signing our identity to send the request
        const ourPublicKey = (
            await ucrypto.getIdentity(getSharedState.signingAlgorithm)
        ).publicKey
        const hexPublicKey = uint8ArrayToHex(ourPublicKey as Uint8Array)
        const bufferSignature = await TxValidatorPool.getInstance().sign(
            getSharedState.signingAlgorithm,
            new TextEncoder().encode(hexPublicKey),
        )
        const hexSignature = uint8ArrayToHex(bufferSignature.signature)

        // Adding the public key at the beginning of the params
        request.params.unshift(
            getSharedState.signingAlgorithm + ":" + hexPublicKey,
        )
        // Adding the signature at the end of the params
        request.params.push(hexSignature)
        return request
    }

    // Authenticated call
    async authenticatedCall(request: RPCRequest): Promise<RPCResponse> {
        // Generating the authenticated request
        const authenticatedRequest = await this.authenticatedCallMaker(request)
        // Sending the request
        const response = await this.call(authenticatedRequest, true)
        return response
    }

    // Make an arbitrary RPC call (single call, no retries - use longCall for retries)
    async call(
        request: RPCRequest,
        isAuthenticated = true,
        options?: CallOptions,
    ): Promise<RPCResponse> {
        // const protocol = options?.protocol ?? "omni"

        // INFO: If is local peer (us), always use httpCall
        // if (this.isLocalNode || protocol === "http") {
        //     return await this.httpCall(request, isAuthenticated)
        // }
        const onTimeout = { offlineOnTimeout: options?.offlineOnTimeout, maxResponseBytes: options?.maxResponseBytes }

        // Sync asks for HTTP: block batches have no size bound, Omni frames do.
        if (options?.protocol === "http") {
            return await this.httpCall(request, isAuthenticated, options.timeoutMs, onTimeout)
        }

        // Protocol is 'omni' (default): Check if OmniProtocol should be used for this peer
        if (
            getSharedState.isOmniProtocolEnabled &&
            getSharedState.omniAdapter
        ) {
            try {
                return await getSharedState.omniAdapter.adaptCall(
                    this,
                    request,
                    isAuthenticated,
                    options?.timeoutMs,
                    onTimeout,
                )
            } catch (error) {
                // The adapter falls back to HTTP itself where nothing was
                // sent; an error escaping it may follow a delivered request,
                // which an HTTP resend would deliver twice.
                log.error(
                    `[Peer] OmniProtocol adaptCall failed for ${this.identity}: ${error}`,
                )
                return {
                    result: 500,
                    response: "OmniProtocol call failed",
                    require_reply: false,
                    extra: { transport: "omni" },
                }
            }
        }

        // HTTP fallback / default path
        return await this.httpCall(request, isAuthenticated, options?.timeoutMs, onTimeout)
    }

    // Single HTTP call (no retry logic - use longCall for retries)
    async httpCall(
        request: RPCRequest,
        isAuthenticated = true,
        timeoutMs = DEFAULT_RPC_TIMEOUT_MS,
        { offlineOnTimeout = true, maxResponseBytes }: { offlineOnTimeout?: boolean; maxResponseBytes?: number } = {},
    ): Promise<RPCResponse> {
        const bound = peerReplyBound(request, maxResponseBytes)
        const replyLimit = bound.maxBytes
        const timestamp = nextAuthTimestamp()
        const timestampReadable = new Date(timestamp).toISOString()
        log.info(
            `[RPC Call] [${request.method}] [${timestampReadable}] Making RPC call to: ${this.connection.string}`,
        )

        const method = request.method
        // Prepare a request with our identity
        let pubkey = ""
        let signature = ""
        // Sent as this exact string so the receiver hashes the bytes we signed.
        const body = JSON.stringify(request)
        const bodyHash = Hashing.sha256(body)
        // The node this request is for, as the signature names it: a request
        // signed for one node is not a request to any other.
        const audience = audienceKey(this.identity ?? "")

        // Unknown network: a signature without it would verify anywhere.
        const genesisHash = getSharedState.genesisBlockHash
        if (isAuthenticated && !genesisHash) {
            log.warning(
                `[RPC Call] [${method}] not sent: genesis hash not known yet`,
            )
            return {
                result: 503,
                response: "Genesis hash not known yet; peer auth unavailable",
                require_reply: false,
                extra: null,
            }
        }

        if (isAuthenticated) {
            const ourPublicKey = (
                await ucrypto.getIdentity(getSharedState.signingAlgorithm)
            ).publicKey
            const hexPublicKey = uint8ArrayToHex(ourPublicKey as Uint8Array)
            pubkey = getSharedState.signingAlgorithm + ":" + hexPublicKey
            const bufferSignature = await TxValidatorPool.getInstance().sign(
                getSharedState.signingAlgorithm,
                new TextEncoder().encode(
                    httpAuthMessage(
                        genesisHash!,
                        pubkey,
                        timestamp,
                        bodyHash,
                        audience,
                    ),
                ),
            )

            signature = uint8ArrayToHex(bufferSignature.signature)
        }

        // REVIEW Using the connection string as the url with the new format
        let connectionUrl = this.connection.string

        // INFO: If the peer is the local node, we use the internal connection string
        if (this.isLocalNode) {
            connectionUrl = getSharedState.connectionString
        }

        // Make the request
        let timeoutId: NodeJS.Timeout | undefined
        try {
            // Create AbortController for connection timeout (covers TCP handshake + HTTP request)
            const abortController = new AbortController()
            const RPC_TIMEOUT_MS = timeoutMs
            timeoutId = setTimeout(() => {
                abortController.abort()
            }, RPC_TIMEOUT_MS)

            const response = await axios.post<ArrayBuffer>(
                connectionUrl,
                body,
                {
                    headers: {
                        "Content-Type": "application/json",
                        "Accept-Encoding": "identity",
                        identity: pubkey,
                        signature,
                        timestamp: timestamp,
                        ...(isAuthenticated
                            ? {
                                  [BODY_HASH_HEADER]: bodyHash,
                                  [AUDIENCE_HEADER]: audience,
                                  [RPC_METHOD_HEADER]: method,
                              }
                            : {}),
                    },
                    timeout: RPC_TIMEOUT_MS,
                    signal: abortController.signal,
                    ...peerReplyLimits(),
                    maxContentLength: replyLimit,
                    ...peerTransport(),
                    decompress: false,
                    responseType: "arraybuffer",
                },
            )

            clearTimeout(timeoutId)
            const encoding = response.headers["content-encoding"]
            if (encoding && String(encoding).trim().toLowerCase() !== "identity") {
                throw new Error("Unsupported peer reply encoding")
            }
            if (response.data.byteLength > replyLimit) {
                return {
                    result: 413,
                    response: "Peer reply too large",
                    require_reply: false,
                    extra: { code: "PEER_REPLY_TOO_LARGE", url: connectionUrl },
                }
            }
            const reply = parseBoundedJson<RPCResponse>(
                new TextDecoder().decode(response.data),
                bound.json,
            )
            log.info(
                `[RPC Call] [${method}] [${timestampReadable}] Response received`,
            )
            if (reply.result === 200) {
                log.info(
                    `[RPC Call] [${method}] [${timestampReadable}] Response OK: ${reply.result}`,
                )
            }

            // Any answer proves the peer is alive.
            if (!this.isLocalNode) {
                PeerManager.getInstance().updatePeerLastSeen(this.identity)
            }

            return reply
        } catch (error) {
            if (timeoutId) {
                clearTimeout(timeoutId)
            }

            // Handle abort/timeout errors
            if (
                axios.isAxiosError(error) &&
                (error.code === "ECONNABORTED" ||
                    error.message === "canceled" ||
                    error.name === "AbortError" ||
                    error.code === "ETIMEDOUT")
            ) {
                log.warn(
                    `[RPC Call] [${method}] [${timestampReadable}] Request timeout/aborted to: ${connectionUrl}`,
                )
                if (offlineOnTimeout) {
                    PeerManager.markPeerOffline(this)
                }

                return {
                    result: 504,
                    response: "Request timeout",
                    require_reply: false,
                    extra: {
                        code: error.code || "ETIMEDOUT",
                        url: connectionUrl,
                        // Tells liveness checks this proves nothing either
                        ...(offlineOnTimeout ? {} : { inconclusive: true }),
                    },
                }
            }

            // The peer answered, so it stays online; the caller treats a
            // non-200 like any failed reply and asks another peer.
            if (isReplyTooLarge(error)) {
                log.warn(
                    `[RPC Call] [${method}] [${timestampReadable}] Reply over the peer limit, dropped: ${connectionUrl}`,
                )
                return {
                    result: 413,
                    response: "Peer reply too large",
                    require_reply: false,
                    extra: { code: "PEER_REPLY_TOO_LARGE", url: connectionUrl },
                }
            }

            if (axios.isAxiosError(error) && error.code === "ERR_INVALID_URL") {
                log.error(
                    `[RPC Call] [${method}] [${timestampReadable}] Invalid peer URL, marking offline: ${connectionUrl}`,
                )
                PeerManager.markPeerOffline(this)

                return {
                    result: 500,
                    response: "Invalid peer URL",
                    require_reply: false,
                    extra: {
                        code: error.code,
                        url: connectionUrl,
                    },
                }
            }

            if (axios.isAxiosError(error) && error.code === "ECONNREFUSED") {
                log.warn(
                    `[RPC Call] [${method}] [${timestampReadable}] Connection refused to: ${connectionUrl}`,
                )
                PeerManager.markPeerOffline(this)

                return {
                    result: 503,
                    response: "Connection refused",
                    require_reply: false,
                    extra: {
                        code: error.code,
                        url: connectionUrl,
                    },
                }
            }

            const errorMsg =
                error instanceof Error ? error.message : String(error)
            log.error(
                `[RPC Call] [${method}] [${timestampReadable}] Error making RPC call: ${errorMsg}`,
            )
            log.error(`[RPC Call] CONNECTION URL: ${connectionUrl}`)

            return {
                result: 500,
                response:
                    error instanceof Error ? error.message : String(error),
                require_reply: false,
                extra: null,
            }
        }
    }

    // INFO Fetch through http get
    async fetch(endpoint: string): Promise<any> {
        // Sanitize the url
        if (endpoint.startsWith("/")) {
            endpoint = endpoint.substring(1)
        }
        if (this.connection.string.endsWith("/")) {
            this.connection.string = this.connection.string.slice(0, -1)
        }
        const url = this.connection.string + "/" + endpoint
        log.info("[Fetch] Making fetch call to: " + url)
        try {
            const response = await axios.get<ArrayBuffer>(url, {
                ...peerReplyLimits(PEER_REPLY_SMALL_MAX_BYTES),
                ...peerTransport(),
                headers: { "Accept-Encoding": "identity" },
                decompress: false,
                responseType: "arraybuffer",
            })
            const encoding = response.headers["content-encoding"]
            if (encoding && String(encoding).trim().toLowerCase() !== "identity") {
                throw new Error("Unsupported peer reply encoding")
            }
            if (response.data.byteLength > PEER_REPLY_SMALL_MAX_BYTES) {
                throw new Error("Peer reply too large")
            }
            return parseBoundedJson(new TextDecoder().decode(response.data), {
                maxKeyNames: PEER_REPLY_SMALL_MAX_KEY_NAMES,
            })
        } catch (e) {
            return {
                status: 0,
                error: e instanceof Error ? e.message : String(e),
            }
        }
    }

    async getInfo(): Promise<any> {
        return await this.fetch("info")
    }
}
