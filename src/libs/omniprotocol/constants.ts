/**
 * OmniProtocol Constants
 *
 * Centralized location for all hardcoded magic numbers and default values
 * used across the OmniProtocol module.
 */

import { OmniOpcode } from "./protocol/opcodes"

// ─────────────────────────────────────────────────────────────────────────────
// Server Defaults (OmniProtocolServer + startup)
// ─────────────────────────────────────────────────────────────────────────────

/** Default listen address for the OmniProtocol server */
export const DEFAULT_SERVER_HOST = "0.0.0.0"

/** Default maximum concurrent connections the server will accept */
export const DEFAULT_SERVER_MAX_CONNECTIONS = 1000

/** Default idle connection timeout in milliseconds (10 minutes) */
export const DEFAULT_SERVER_CONNECTION_TIMEOUT_MS = 10 * 60 * 1000 // 600_000

/** Default auth handshake timeout in milliseconds (5 seconds) */
export const DEFAULT_SERVER_AUTH_TIMEOUT_MS = 5_000

/** Default TCP backlog queue size */
export const DEFAULT_SERVER_BACKLOG = 511

/** Default TCP keepalive initial delay in milliseconds (60 seconds) */
export const DEFAULT_SERVER_KEEPALIVE_INITIAL_DELAY_MS = 60_000

/** Offset added to HTTP port to derive the default OmniProtocol port */
export const OMNI_PORT_OFFSET = 1

// ─────────────────────────────────────────────────────────────────────────────
// TLS Defaults (startup)
// ─────────────────────────────────────────────────────────────────────────────

/** Default TLS mode when no certificate paths are provided */
export const DEFAULT_TLS_MODE = "self-signed" as const

/** Default minimum TLS version */
export const DEFAULT_TLS_MIN_VERSION = "TLSv1.3" as const

// ─────────────────────────────────────────────────────────────────────────────
// Connection Pool Defaults (ConnectionPool)
// ─────────────────────────────────────────────────────────────────────────────

/** Default maximum total connections across all peers */
export const DEFAULT_POOL_MAX_TOTAL_CONNECTIONS = 100

/** Default maximum connections to a single peer */
export const DEFAULT_POOL_MAX_CONNECTIONS_PER_PEER = 2

/** Default idle timeout for pooled connections in milliseconds (10 minutes) */
export const DEFAULT_POOL_IDLE_TIMEOUT_MS = 10 * 60 * 1000 // 600_000

/** Default connection establishment timeout in milliseconds (5 seconds) */
export const DEFAULT_POOL_CONNECT_TIMEOUT_MS = 5_000

/** Default authentication timeout for pooled connections in milliseconds (5 seconds) */
export const DEFAULT_POOL_AUTH_TIMEOUT_MS = 5_000

/** Interval for periodic cleanup of idle/dead pooled connections in milliseconds (1 minute) */
export const POOL_CLEANUP_INTERVAL_MS = 60 * 1000 // 60_000

/**
 * How long a closing connection waits for the peer to finish the TCP close
 * before the socket is destroyed. end() only half-closes: a peer that never
 * sends its FIN would otherwise keep the socket, and everything buffered for
 * it, alive indefinitely.
 */
export const PEER_CLOSE_GRACE_MS = 1_000

/**
 * Largest frame payload an inbound connection may announce before it has
 * authenticated. Auth is carried per message and there is no handshake, so
 * the first frame on a fresh connection is usually a full request and cannot
 * be held to a hello-sized cap. A sender whose first request is larger (a
 * mempool merge batch can reach the 16 MiB frame ceiling) first proves its
 * identity with a small signed ping; see PeerConnection.sendAuthenticated.
 * 4 MiB matches the public HTTP body limit (RPC_MAX_BODY_BYTES), the largest
 * request an unauthenticated caller may make the node buffer; it keeps an
 * unproven socket at a quarter of the 16 MiB frame ceiling.
 */
export const PREAUTH_MAX_PAYLOAD_SIZE = 4 * 1024 * 1024

/**
 * Largest payload a request may carry on the opcodes below, from any peer:
 * they take a query of a few hundred bytes (a height, a hash, an address),
 * so a frame past this is never an honest request, and holding them here
 * keeps an unauthenticated socket from making the node buffer and parse
 * megabytes on an opcode that needs no auth.
 */
export const SMALL_REQUEST_MAX_PAYLOAD_SIZE = 64 * 1024

/** Largest NODE_CALL request payload before the sender proves a validator identity. */
export const UNSIGNED_NODE_CALL_MAX_PAYLOAD_SIZE = 256 * 1024
/** Capacity of the per-connection token bucket, refilled over 10 seconds. */
export const UNSIGNED_NODE_CALL_CONNECTION_BYTES = 8 * 1024 * 1024
/** Capacity of the per-IP token bucket, refilled over 10 seconds. */
export const UNSIGNED_NODE_CALL_IP_BYTES = 8 * 1024 * 1024
export const UNSIGNED_NODE_CALL_IP_WINDOW_MS = 10_000
/**
 * Least bytes a request from a peer that is not a proven validator is charged
 * against those buckets, whatever its size: about 200 small requests a
 * second per address.
 */
export const OMNI_REQUEST_MIN_CHARGE_BYTES = 4 * 1024
export const UNSIGNED_NODE_CALL_TRACKED_IPS = 10_000

/**
 * Answers a peer may send on our outbound connection that no request waits
 * for, past the late answers of our timed-out requests, before we close it.
 */
export const UNSOLICITED_REPLIES_PER_MINUTE = 64
/**
 * Largest connection reply (sequence 0) a node we dial may send: the
 * server's capacity refusal is a short JSON error, sent once before anything else.
 */
export const CONNECTION_REPLY_MAX_BYTES = 1024
/** Most timed-out requests per connection whose late answers are not counted. */
export const LATE_ANSWERS_MAX = 256

/** Request opcodes held to SMALL_REQUEST_MAX_PAYLOAD_SIZE. */
export const SMALL_REQUEST_OPCODES: ReadonlySet<number> = new Set([
    OmniOpcode.PING,
    OmniOpcode.HELLO_PEER,
    OmniOpcode.AUTH,
    OmniOpcode.GET_PEERLIST,
    OmniOpcode.GET_PEER_INFO,
    OmniOpcode.GET_NODE_VERSION,
    OmniOpcode.GET_NODE_STATUS,
    OmniOpcode.BRIDGE_GET_TRADE,
    OmniOpcode.GET_BLOCKS,
    OmniOpcode.GET_BLOCK_BY_NUMBER,
    OmniOpcode.GET_BLOCK_BY_HASH,
    OmniOpcode.GET_TX_BY_HASH,
    OmniOpcode.GET_MEMPOOL,
    OmniOpcode.GET_COMMON_VALIDATOR_SEED,
    OmniOpcode.GET_VALIDATOR_TIMESTAMP,
    OmniOpcode.GET_VALIDATOR_PHASE,
    OmniOpcode.GET_BLOCK_TIMESTAMP,
    OmniOpcode.GCR_GET_IDENTITIES,
    OmniOpcode.GCR_GET_WEB2_IDENTITIES,
    OmniOpcode.GCR_GET_XM_IDENTITIES,
    OmniOpcode.GCR_GET_POINTS,
    OmniOpcode.GCR_GET_TOP_ACCOUNTS,
    OmniOpcode.GCR_GET_REFERRAL_INFO,
    OmniOpcode.GCR_VALIDATE_REFERRAL,
    OmniOpcode.GCR_GET_ACCOUNT_BY_IDENTITY,
    OmniOpcode.GCR_GET_ADDRESS_INFO,
    OmniOpcode.GCR_GET_ADDRESS_NONCE,
    OmniOpcode.WEB2_PROXY_REQUEST,
    OmniOpcode.GET_TWEET,
    OmniOpcode.GET_DISCORD_MESSAGE,
    OmniOpcode.GET_DOMAIN_PROOF,
    OmniOpcode.L2PS_GET_PROOF,
    OmniOpcode.L2PS_GET_BATCH_STATUS,
    OmniOpcode.L2PS_GET_PARTICIPATION,
    OmniOpcode.PROTO_VERSION_NEGOTIATE,
    OmniOpcode.PROTO_CAPABILITY_EXCHANGE,
    OmniOpcode.PROTO_PING,
    OmniOpcode.PROTO_DISCONNECT,
    OmniOpcode.PROTO_ERROR,
])

/** Characters of a peer-reported protocol error message the node logs. */
export const PROTO_ERROR_LOGGED_CHARS = 256

/**
 * Auth blocks on one connection that may fail verification before it is
 * closed, whatever its state: a verify is cheap, but not free.
 */
export const OMNI_MAX_FAILED_AUTH = 8

/**
 * Failed auth blocks one source IP may send across all its connections in
 * OMNI_FAILED_AUTH_WINDOW_MS. Past it each further failure closes the
 * connection it came on, so a reconnect buys one verify, not eight.
 */
export const OMNI_FAILED_AUTH_PER_IP = 32
export const OMNI_FAILED_AUTH_WINDOW_MS = 10_000
/** Source IPs the failed-auth counts track at once; the oldest are dropped. */
export const OMNI_FAILED_AUTH_TRACKED_IPS = 10_000

/**
 * Requests one connection may have in its handlers at once. Past it a
 * request is answered "too many requests" without being dispatched. A
 * proven validator gets more room for consensus bursts.
 */
export const OMNI_MAX_SERVING_PER_CONNECTION = 32
export const OMNI_MAX_SERVING_PER_VALIDATOR_CONNECTION = 256

/**
 * Reply bytes a connection may have waiting in its write buffer before the
 * node stops reading that peer's requests until they drain.
 */
export const OMNI_MAX_UNSENT_REPLY_BYTES = 8 * 1024 * 1024

/**
 * How long reads may stay held for unsent replies. A peer that has not read
 * its replies by then is closed: holding also stops its partial-frame
 * deadline, so without this a peer could keep both buffers pinned.
 */
export const OMNI_MAX_READ_HOLD_MS = 30_000

/**
 * Unsent reply bytes across all connections, and across the connections of
 * one IP. A connection that is not a proven validator and takes either past
 * its budget is closed.
 */
export const OMNI_UNSENT_BUDGET_BYTES = 256 * 1024 * 1024
export const OMNI_UNSENT_BUDGET_PER_IP_BYTES = 32 * 1024 * 1024

/**
 * Unsent reply bytes one proven validator's connection may hold. It is
 * outside the shared budgets above so other peers cannot get it closed, but
 * a validator that stops reading its replies is closed past this.
 */
export const OMNI_UNSENT_VALIDATOR_CONNECTION_BYTES = 64 * 1024 * 1024

/**
 * A frame that has started arriving must finish within this time, or at
 * this rate for a large frame (whichever is longer), or the connection is
 * closed: a partial frame is held in memory until it completes.
 */
export const OMNI_PARTIAL_FRAME_MIN_MS = 10_000
export const OMNI_PARTIAL_FRAME_MIN_BYTES_PER_SECOND = 256 * 1024

/**
 * Bytes of partial frames held across all Omni connections, and across the
 * connections of one IP. A connection that is not a proven validator and
 * takes either past its budget is closed.
 */
export const OMNI_BUFFER_BUDGET_BYTES = 256 * 1024 * 1024
export const OMNI_BUFFER_BUDGET_PER_IP_BYTES = 32 * 1024 * 1024

// ─────────────────────────────────────────────────────────────────────────────
// Rate Limiter Defaults (RateLimiter)
// ─────────────────────────────────────────────────────────────────────────────

/** Default maximum connections allowed per IP address */
export const DEFAULT_MAX_CONNECTIONS_PER_IP = 10

/** Default maximum requests per second per IP address */
export const DEFAULT_MAX_REQUESTS_PER_SECOND_PER_IP = 100

/** Default maximum requests per second per authenticated identity */
export const DEFAULT_MAX_REQUESTS_PER_SECOND_PER_IDENTITY = 200

/** Default sliding window duration in milliseconds (1 second) */
export const DEFAULT_RATE_LIMIT_WINDOW_MS = 1_000

/** Default time-to-live for rate limit entries in milliseconds (1 minute) */
export const DEFAULT_RATE_LIMIT_ENTRY_TTL_MS = 60_000

/** Default interval for cleaning up expired rate limit entries in milliseconds (10 seconds) */
export const DEFAULT_RATE_LIMIT_CLEANUP_INTERVAL_MS = 10_000

/** Duration an IP/identity is blocked after exceeding rate limits in milliseconds (1 minute) */
export const RATE_LIMIT_BLOCK_DURATION_MS = 60_000

/**
 * Lowest per-IP connection limit applied to a private or loopback source
 * address. Rootless Docker and Docker's userland proxy hand every inbound
 * socket to the node with the bridge gateway as its source, so all peers of
 * the network count as one address there.
 */
export const OMNI_MIN_CONNECTIONS_PER_PRIVATE_IP = 256

/**
 * Requests one client (an IPv4 address or an IPv6 /64) may make in a day,
 * the HTTP RPC's daily POST quota. Proven validators are not counted.
 */
export const OMNI_DAILY_REQUESTS_PER_CLIENT = 200_000
export const OMNI_DAILY_WINDOW_MS = 86_400_000
/** Clients whose daily count is kept; past it the oldest window is dropped. */
export const OMNI_DAILY_MAX_TRACKED_CLIENTS = 100_000

/** Default duration for manual blocks via blockKey() in milliseconds (1 hour) */
export const DEFAULT_MANUAL_BLOCK_DURATION_MS = 3_600_000

// ─────────────────────────────────────────────────────────────────────────────
// Server Connection Manager Defaults
// ─────────────────────────────────────────────────────────────────────────────

/** Interval for periodic cleanup of dead/idle server connections in milliseconds (1 minute) */
export const SERVER_CLEANUP_INTERVAL_MS = 60_000

// ─────────────────────────────────────────────────────────────────────────────
// Base Adapter Defaults
// ─────────────────────────────────────────────────────────────────────────────

/** Default HTTP port when none is specified in a URL */
export const DEFAULT_HTTP_PORT = 80

// ─────────────────────────────────────────────────────────────────────────────
// Protocol Config Defaults (types/config.ts - ConnectionPoolConfig extras)
// ─────────────────────────────────────────────────────────────────────────────

/** Default maximum concurrent requests per peer connection */
export const DEFAULT_MAX_CONCURRENT_REQUESTS = 100

/** Default maximum total concurrent requests across all connections */
export const DEFAULT_MAX_TOTAL_CONCURRENT_REQUESTS = 1_000

/** Default number of failures before circuit breaker trips */
export const DEFAULT_CIRCUIT_BREAKER_THRESHOLD = 5

/** Default circuit breaker cooldown timeout in milliseconds (30 seconds) */
export const DEFAULT_CIRCUIT_BREAKER_TIMEOUT_MS = 30_000

// ─────────────────────────────────────────────────────────────────────────────
// Protocol Config Defaults (types/config.ts - MigrationConfig)
// ─────────────────────────────────────────────────────────────────────────────

/** Default fallback timeout for migration mode in milliseconds (1 second) */
export const DEFAULT_MIGRATION_FALLBACK_TIMEOUT_MS = 1_000

/** How long a peer stays HTTP-only after an OmniProtocol failure (1 minute) */
export const DEFAULT_HTTP_FALLBACK_COOLDOWN_MS = 60_000

/** Ceiling of the cooldown, which doubles with each failure in a row (10 minutes) */
export const MAX_HTTP_FALLBACK_COOLDOWN_MS = 600_000

/**
 * Least time left of a call for its HTTP fallback after a failed Omni
 * connect. A healthy peer under client load can need a few hundred ms over
 * HTTP; a shorter fallback would only add load to its RPC port and fail.
 */
export const MIN_HTTP_FALLBACK_MS = 500

// ─────────────────────────────────────────────────────────────────────────────
// Protocol Config Defaults (types/config.ts - ProtocolRuntimeConfig)
// ─────────────────────────────────────────────────────────────────────────────

/** OmniProtocol version number */
export const OMNI_PROTOCOL_VERSION = 0x01

/** Default timeout for standard protocol operations in milliseconds (3 seconds) */
export const DEFAULT_PROTOCOL_TIMEOUT_MS = 3_000

/** Default timeout for long-running protocol calls in milliseconds (10 seconds) */
export const DEFAULT_PROTOCOL_LONG_CALL_TIMEOUT_MS = 10_000

/** Default maximum payload size in bytes (10 MB) */
export const DEFAULT_MAX_PAYLOAD_SIZE = 10 * 1024 * 1024

// ─────────────────────────────────────────────────────────────────────────────
// Error Codes (types/errors.ts)
// ─────────────────────────────────────────────────────────────────────────────

/** Error code for unknown/unrecognized opcode */
export const ERROR_CODE_UNKNOWN_OPCODE = 0xf000

/** Error code for signing failures */
export const ERROR_CODE_SIGNING = 0xf001

/** Error code for connection errors */
export const ERROR_CODE_CONNECTION = 0xf002

/** Error code for connection timeout */
export const ERROR_CODE_CONNECTION_TIMEOUT = 0xf003

/** Error code for authentication failures */
export const ERROR_CODE_AUTHENTICATION = 0xf004

/** Error code for pool capacity exceeded */
export const ERROR_CODE_POOL_CAPACITY = 0xf005

/** Error code for invalid auth block format */
export const ERROR_CODE_INVALID_AUTH_BLOCK_FORMAT = 0xf006

/** Error code for unauthorized requests (missing or invalid authentication) */
export const ERROR_CODE_UNAUTHORIZED = 0xf401
