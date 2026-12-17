/**
 * Application-wide constants.
 *
 * Values that never change at runtime and are not configurable via env vars.
 * For env-based configuration, see src/config/.
 */

// --- Application metadata ---
export const APP_VERSION_NAME = "Oxlong Michael"
export const DEFAULT_SIGNING_ALGORITHM = "ed25519" as const

// --- Consensus / Block timing ---
/** Default block time in seconds (should come from genesis in the future) */
export const DEFAULT_BLOCK_TIME = 10

// --- Peer management ---
/** How often to recheck peers (ms) */
export const PEER_RECHECK_INTERVAL_MS = 10_000
/** A peer not heard from for this long no longer counts as online. */
export const PEER_LIVENESS_WINDOW_MS = 30_000

// --- Cross-chain (XM) scripts ---
/**
 * Most operations one XM script may carry, its operations held in an
 * ordinary object (prototype Object.prototype or null). Each one is an
 * outbound call the entry node makes to another chain before the tx is
 * admitted.
 */
export const MAX_XM_OPERATIONS = 32
/** Longest operation name an XM script may use. */
export const XM_MAX_OPERATION_NAME_LENGTH = 128
/**
 * How long an Aptos submit may take before its outcome is reported as
 * unknown. The node may have taken the transaction even when no answer came.
 */
export const XM_APTOS_SUBMIT_TIMEOUT_MS = 10_000
/** How long an XRPL submit waits for a validated result before it is unknown. */
export const XM_XRPL_SUBMIT_DEADLINE_MS = 30_000

// --- Mempool admission caps ---
// Identical on every validator, so the pool a committee member would drop is
// the pool every other member drops too. They are not env settings on
// purpose: a validator running looser limits would admit txs its peers evict.
/** Most txs the pool holds. */
export const MEMPOOL_MAX_TXS = 10_000
/** Most txs one public mempool read returns; validators read the pool whole. */
export const MEMPOOL_PUBLIC_PAGE_MAX = 100
/**
 * Most bytes of stored tx data the pool holds. Small enough that a full pool,
 * sent with its row fields, fits one merge payload (MERGE_PAYLOAD_MAX_BYTES).
 */
export const MEMPOOL_MAX_BYTES = 8 * 1024 * 1024
/**
 * Most bytes of txs, as sent, one mempool merge request or reply carries.
 * Under the 16 MiB Omni frame with room for the envelope, so an exchange
 * never needs the HTTP fallback, which the peer call timeout may not leave
 * time for.
 */
export const MERGE_PAYLOAD_MAX_BYTES = 12 * 1024 * 1024
/**
 * Most replies one merge exchange reads from a peer's pool: the reply to the
 * last request and the follow-ups it asks for. A pool larger than one reply
 * holds txs other members merged into it; past this many pages the rest
 * comes in the next round, which bounds the work a peer pushes onto this one.
 */
export const MERGE_REPLY_MAX_PAGES = 4
/**
 * Time for one whole merge exchange with a peer: every batch and page. Under
 * the secretary's phase grace, so a member that answers slowly cannot hold
 * honest members past it; a pool cut short here merges next round.
 */
export const MERGE_EXCHANGE_BUDGET_MS = 4_000
/**
 * Merge requests one validator may send us: an honest member sends a few
 * per round (its batches and the pages it asks for), so the burst covers
 * several rounds at once.
 */
export const MERGE_REQUESTS_BURST = 32
export const MERGE_REQUESTS_PER_SEC = 2
/** Merged txs one validator may hand us: two full pools per block time. */
export const MERGE_TXS_BURST = 4 * MEMPOOL_MAX_TXS
export const MERGE_TXS_PER_SEC = MEMPOOL_MAX_TXS / 5
/**
 * Merged tx bytes one validator may hand us, as sent: two full pools per
 * block time, like the tx budget.
 */
export const MERGE_BYTES_BURST = 4 * MEMPOOL_MAX_BYTES
export const MERGE_BYTES_PER_SEC = MEMPOOL_MAX_BYTES / 5
/**
 * Pool bytes past which a peer's merge adds nothing. The merge skips the
 * admission caps so members converge, and an honest pool stays near
 * MEMPOOL_MAX_BYTES (the node's own relay and the txs it merged are exempt
 * from it); four times that is a pool no honest round builds.
 */
export const MERGE_POOL_CEILING_BYTES = 4 * MEMPOOL_MAX_BYTES
/**
 * Full identity proof checks (signature recovery, provider reads) one
 * validator's merges may cost us, and all validators' together. An honest
 * pool carries few identity txs, and most reach us first by gossip or submit;
 * one left over the budget merges in a later round.
 */
export const MERGE_IDENTITY_PROOFS_BURST = 64
export const MERGE_IDENTITY_PROOFS_PER_SEC = 16
export const MERGE_IDENTITY_PROOFS_GLOBAL_BURST = 512
export const MERGE_IDENTITY_PROOFS_GLOBAL_PER_SEC = 128
/**
 * Transactions with no fee debit (identity, d402 and seat transactions,
 * relay batches) that one merge call from a peer verifies; the rest wait for
 * a later exchange. They cost their sender nothing, so without a bound one
 * validator could keep the verifiers busy with them.
 */
export const MERGE_FEE_FREE_TXS_MAX = 512
/** Merge requests from all validators together. */
export const MERGE_REQUESTS_GLOBAL_BURST = 2_000
export const MERGE_REQUESTS_GLOBAL_PER_SEC = 200
/** Most pending txs one sender may hold. */
export const MEMPOOL_MAX_PENDING_PER_SENDER = 64
/**
 * How far past the sender's confirmed nonce an admitted tx may be
 * (`nonceIntegrity`). A gap is allowed so a client can send a batch through
 * several RPCs, but a tx that cannot apply until earlier nonces land must not
 * sit in the pool without bound. Kept well under the per-sender cap, so a
 * sender's own future nonces never lock out the tx that fills the gap.
 */
export const MEMPOOL_MAX_NONCE_AHEAD = 16
/**
 * Most pending txs one sender may hold past the end of its executable chain
 * (the confirmed nonce + 1 and on through its pending nonces): txs that wait
 * on a nonce nobody has sent yet. Enough for a batch sent through several
 * RPCs to arrive out of order.
 */
export const MEMPOOL_MAX_GAPPED_PER_SENDER = 4
/**
 * Most bytes of such waiting txs the pool holds from all senders together.
 * They cannot apply, so they never pay; past this the next one is refused,
 * and they are the first a paying tx evicts.
 */
export const MEMPOOL_MAX_GAPPED_BYTES = MEMPOOL_MAX_BYTES / 8
/** A tx stays valid for this long after its signed timestamp. */
export const MEMPOOL_TX_TTL_MS = 10 * 60 * 1000
/** How far ahead of the node's clock a signed timestamp may be. */
export const MEMPOOL_MAX_FUTURE_SKEW_MS = 5 * 60 * 1000

// --- Block caps (`blockCaps` fork) ---
/**
 * Most txs one block takes from the pool: 100 tx/s at the 10 s block time,
 * and one getTxsByHashes batch (BATCH_SYNC_TX_SIZE), so a member rebuilding
 * a candidate or a node syncing it fetches the block's txs in one call.
 */
export const BLOCK_MAX_TXS = 1_000
/**
 * Most bytes of canonical tx content one block takes. With BLOCK_MAX_TXS
 * signatures of the largest kind beside it, the block's txs still fit one
 * 16 MiB Omni frame.
 */
export const BLOCK_MAX_CONTENT_BYTES = 4 * 1024 * 1024
/**
 * Most bytes of gasless identity tx content one block takes, a quarter of
 * BLOCK_MAX_CONTENT_BYTES: identity work fills no block on its own, and the
 * rest waits in the pool. Holds several of the largest identity txs.
 */
export const BLOCK_MAX_IDENTITY_CONTENT_BYTES = 1024 * 1024
/**
 * Most bytes of one block's transactions, as served with their signatures:
 * one Omni frame. A sync source serving more for a block is not honest.
 */
export const BLOCK_TXS_MAX_BYTES = 16 * 1024 * 1024

// --- ZK proof budget (`zkProofBudget` fork) ---
/**
 * Most ZK attestation proofs one block checks under the `zkProofBudget`
 * fork. An attestation past the limit fails without a proof check and can
 * be sent again. A consensus value: every node counts with the same number,
 * so it changes only with a fork.
 */
export const ZK_PROOF_CHECKS_PER_BLOCK = 8

// --- TLSN presentation budget (`tlsnProofBudget` fork) ---
/**
 * Most TLSNotary presentations one block checks under the `tlsnProofBudget`
 * fork, for its `tlsn_store` and `tlsn_identity_assign` transactions
 * together. The checks go to the block's senders in turns, in an order drawn
 * per block; a transaction granted none fails without a check and can be
 * sent again. A consensus value: every node counts with the same number, so
 * it changes only with a fork.
 */
export const TLSN_PRESENTATION_CHECKS_PER_BLOCK = 8

/**
 * Validator identities guaranteed a committee slot whenever they are
 * eligible and online, placed at the front of the shard in this order so
 * the first online pin acts as secretary (see getShard). Only until
 * `unpinnedCommittee` applies: the testnet's committees depend on them, and
 * a chain launched with that fork at 0 never uses them.
 */
export const PINNED_SHARD_IDENTITIES: readonly string[] = [
    "0x24c664d9ef529f798e979357c6a7a01088226eefe05cfdb77fb42841f771e156",
    "0xc8bc5866fecf583bc1232f04fa54fd2c5a6f7c15b91c517ac60f468cdc0b8c82",
    "0xdad5ae081825bcf93353bb76157ae8368c33fee6fc0f692b85155bb37e4ae0ab",
]

// --- Batch sync ---
export const BATCH_SYNC_BLOCK_SIZE = 100
/** Hashes per getTxsByHashes request (client chunk) and per response (server cap). */
export const BATCH_SYNC_TX_SIZE = 1000
export const BATCH_SYNC_TX_LIMIT = 1000
export const BATCH_SYNC_BLOCK_LIMIT = 100
/**
 * Most bytes of transaction rows one getTxsByHashes reply carries; a reply
 * past it is cut to a prefix and marked truncated, and callers ask again for
 * the rest. Under the 16 MiB Omni frame with room for the envelope.
 */
export const TX_REPLY_MAX_BYTES = 12 * 1024 * 1024
/**
 * Most bytes read of one peer's reply, by call type (`peerReplyBound`). Bulk
 * reads (blocks, transactions, pool merge, L2PS history) carry pages of at
 * most READ_PAGE_MAX_BYTES / TX_REPLY_MAX_BYTES / MERGE_PAYLOAD_MAX_BYTES of
 * rows plus one row past it, with room for JSON over HTTP. Any other call
 * fits one Omni frame. Health and identity calls answer with a few fields.
 */
export const PEER_REPLY_BULK_MAX_BYTES = 32 * 1024 * 1024
export const PEER_REPLY_DEFAULT_MAX_BYTES = 16 * 1024 * 1024
export const PEER_REPLY_SMALL_MAX_BYTES = 1024 * 1024
/** A ping answers "pong"; nothing more is read. */
export const PEER_REPLY_PING_MAX_BYTES = 4 * 1024
/**
 * A peer list holds the online table (validators plus at most 1024 other
 * keys while the set is unknown) at about 0.5 KiB a peer; gossip reads at
 * most MAX_PEERS_PER_LIST of it.
 */
export const PEER_REPLY_PEERLIST_MAX_BYTES = 2 * 1024 * 1024
/**
 * Distinct member names a small-call reply may use. These replies have a
 * fixed shape (the fork schedule is the largest, with one name per fork),
 * so this is far above an honest one and keeps a parse of the cap near the
 * cost of a flat document.
 */
export const PEER_REPLY_SMALL_MAX_KEY_NAMES = 1024
/** Bytes counted per row on top of its content and signatures. */
export const TX_REPLY_ROW_OVERHEAD_BYTES = 1024
/**
 * Stored bytes of the rows one getBlocks or getTransactions page carries.
 * Past it the page ends early (it always holds one row), as getTxsByHashes
 * does at TX_REPLY_MAX_BYTES; the caller asks again from where it ended.
 */
export const READ_PAGE_MAX_BYTES = 12 * 1024 * 1024
/**
 * The page byte cap for a caller other than a validator or this node, on
 * every page read (blocks, transactions, history, pool, L2PS history), on
 * RPC and OmniProtocol alike. A page still holds one row past it.
 */
export const PUBLIC_READ_PAGE_MAX_BYTES = 2 * 1024 * 1024

// --- Rate limiting defaults ---
export const RATE_LIMIT_DEFAULT_MAX_REQUESTS = 2000
export const RATE_LIMIT_DEFAULT_WINDOW_MS = 60_000
export const RATE_LIMIT_POST_MAX_REQUESTS = 200_000
export const RATE_LIMIT_POST_WINDOW_MS = 86_400_000
/** GET routes outside the rate limiter's path map: storage-program and zk reads. */
export const RATE_LIMIT_GET_MAX_REQUESTS = 600
export const RATE_LIMIT_GET_WINDOW_MS = 60_000
/** Failed request-signature checks a source may make before it is blocked. */
export const RATE_LIMIT_AUTH_FAILURE_MAX_REQUESTS = 60
export const RATE_LIMIT_AUTH_FAILURE_WINDOW_MS = 60_000
/** Reads of /public_logs and /diagnostics: each serves log file tails. */
export const RATE_LIMIT_PUBLIC_LOGS_MAX_REQUESTS = 6
export const RATE_LIMIT_PUBLIC_LOGS_WINDOW_MS = 60_000
export const RATE_LIMIT_TX_PER_BLOCK = 4
/**
 * confirmTx calls of any other type one /64 may make per block. A confirm
 * costs the same validation whether or not the tx is ever sent, so each
 * type is limited; identity confirms keep RATE_LIMIT_TX_PER_BLOCK.
 */
export const RATE_LIMIT_CONFIRMS_PER_BLOCK = 200
/**
 * broadcastTx calls one /64 may make per block, on their own count: each
 * follows a confirm, and is hashed and verified before it is refused.
 */
export const RATE_LIMIT_BROADCASTS_PER_BLOCK = 200
/**
 * What a broadcastTx body may carry past its envelope (the RPC frame around
 * it) while gossip is on: an envelope over TXS_MAX_BYTES is never published,
 * so a larger body is refused before it is parsed into work.
 */
export const BROADCAST_BODY_SLACK_BYTES = 16 * 1024
/** How long an IP stays blocked after it exceeds a rate limit. */
export const RATE_LIMIT_DEFAULT_BLOCK_DURATION_MS = 60_000
/** Most per-source rate-limit counters held at once. */
export const RATE_LIMIT_MAX_TRACKED_COUNTERS = 50_000
/**
 * Signature checks one source may have running at once. A request is
 * charged only after its check, so without this one source sending
 * together could fill the shared verify lane past its budget.
 */
export const RATE_LIMIT_VERIFIES_IN_FLIGHT = 16
/** The same for requests that claim a validator or whitelisted key. */
export const RATE_LIMIT_EXEMPT_VERIFIES_IN_FLIGHT = 64

/**
 * Storage Program reads (getStorageProgram*, searchStoragePrograms, proofs)
 * running at once across all callers. Each holds a database connection while
 * it matches the reader against ACLs, and the pool is shared with block
 * apply, so a burst from many addresses waits in a short queue and past it
 * is told the node is busy.
 */
export const STORAGE_READS_MAX_CONCURRENT = 4
export const STORAGE_READS_MAX_QUEUE = 32
export const STORAGE_READS_ACQUIRE_TIMEOUT_MS = 2000

/**
 * Outside confirmTx validations (HTTP and OmniProtocol) running at once
 * across all callers. Each parses, hashes and simulates a body of up to the
 * tx request limit; past the queue a caller is told the node is busy. The
 * node's own confirms do not wait here.
 */
export const TX_CONFIRMS_MAX_CONCURRENT = 8
export const TX_CONFIRMS_MAX_QUEUE = 64
export const TX_CONFIRMS_ACQUIRE_TIMEOUT_MS = 3000

// /identities is an expensive full-table read; throttle it far below the
// default GET allowance (per-IP) and cap how many can run at once (global).
export const RATE_LIMIT_IDENTITIES_MAX_REQUESTS = 30
export const RATE_LIMIT_IDENTITIES_WINDOW_MS = 60_000
/** Max concurrent /identities executions across ALL callers. */
export const IDENTITIES_MAX_CONCURRENT = 3
/** Max callers allowed to wait for a free /identities slot before a fast 503. */
export const IDENTITIES_MAX_QUEUE = 12
/** How long a queued /identities caller waits for a slot before a 503. */
export const IDENTITIES_ACQUIRE_TIMEOUT_MS = 2_000
/** Default page size when /identities is called without a valid ?limit. */
export const IDENTITIES_DEFAULT_LIMIT = 100
/** Hard cap on the /identities page size so one request can't dump the table. */
export const IDENTITIES_MAX_LIMIT = 1000

/** Most TLSNotary presentation checks broadcasts run at once here; more are refused and can be resent. Not a consensus value. */
export const TLSN_BROADCAST_CHECKS_AT_ONCE = 2
/** Most hashes kept in each record of TLSNotary broadcasts refused (for good, until the tip moves); the oldest goes first. */
export const TLSN_REFUSED_BROADCASTS_KEPT = 4096

/** Most ZK attestation pairings admission has waiting on or running in the verifier at once; more are refused and can be resent. Not a consensus value. */
export const ZK_ADMISSION_PAIRINGS_AT_ONCE = 2
/** ZK attestation pairings admission starts per second on average (one takes 20-30 ms of the main thread), with ZK_ADMISSION_PAIRING_BURST at once. Not a consensus value. */
export const ZK_ADMISSION_PAIRINGS_PER_SECOND = 4
export const ZK_ADMISSION_PAIRING_BURST = 8
/**
 * The share of those pairings each source may take: one RPC client address or
 * one gossip peer starts at most ZK_ADMISSION_PAIRINGS_PER_CALLER_PER_SECOND,
 * with a burst of ZK_ADMISSION_PAIRING_CALLER_BURST. Not a consensus value.
 */
export const ZK_ADMISSION_PAIRINGS_PER_CALLER_PER_SECOND = 1
export const ZK_ADMISSION_PAIRING_CALLER_BURST = 3
/**
 * Pairings per second (burst ZK_ADMISSION_PEER_PAIRING_BURST) kept for
 * attestations relayed by gossip peers, apart from those sent to this node's
 * RPC, so clients of this node cannot take the checks of attestations sent
 * to other nodes. Not a consensus value.
 */
export const ZK_ADMISSION_PEER_PAIRINGS_PER_SECOND = 2
export const ZK_ADMISSION_PEER_PAIRING_BURST = 4
/** Most sources whose share is tracked; the least recent goes first. */
export const ZK_ADMISSION_CALLERS_KEPT = 4096
/** Most attestations kept as refused by their pairing at the tip; the oldest goes first. */
export const ZK_REFUSED_ATTESTATIONS_KEPT = 4096

/** Localhost IPs that always bypass rate limiting */
export const LOCALHOST_IPS = [
    "127.0.0.1",
    "::1",
    "::ffff:127.0.0.1",
] as const

export const TRANSACTION_STATUS = {
    CONFIRMED: "confirmed" as const,
    FAILED: "failed" as const,
    PENDING: "pending" as const,
} as const

export type TransactionStatus = typeof TRANSACTION_STATUS[keyof typeof TRANSACTION_STATUS]

// --- File defaults ---
export const TWITTER_COOKIE_FILE = "twitter_cookies.json"
/** Node-wide bytes of attested web2 responses kept for reuse at broadcast. */
export const WEB2_ATTESTED_RETAIN_MAX_BYTES = 256 * 1024 * 1024
/** How long the body of an attested web2 response is kept for its broadcast. */
export const WEB2_ATTESTED_RETAIN_MS = 120_000
/** Attested responses one web2 session keeps for broadcast; the oldest goes first. */
export const WEB2_ATTESTED_PER_SESSION = 8
