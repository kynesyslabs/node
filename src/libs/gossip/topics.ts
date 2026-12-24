import { TX_MAX_NESTING } from "src/libs/blockchain/validation/postgresStorable"

export const HEIGHTS_TOPIC = "demos/heights/1"
export const BLOCKS_TOPIC = "demos/blocks/1"
export const TXS_TOPIC = "demos/txs/1"
export const PRECOMMITS_TOPIC = "demos/precommits/1"

export const HEIGHTS_MAX_BYTES = 1024
export const BLOCKS_MAX_BYTES = 1024 * 1024 + 4096
/**
 * One ValidityData envelope per message. The largest tx observed on
 * mainnet is ~81 KB (storageProgram with 40 KB of gcr_edits); 256 KB is
 * 3x that with room for the envelope, and a quarter of the block cap so a
 * single tx can never be what makes a block message oversized.
 */
export const TXS_MAX_BYTES = 256 * 1024
// The validity envelope and its data object wrap the transaction.
export const TX_ENVELOPE_DEPTH = TX_MAX_NESTING + 2

/** One precommit per message; a post-quantum signature in hex is under 10 KB. */
export const PRECOMMITS_MAX_BYTES = 16 * 1024
/** Flat five-key precommit object bounds shared by the node and sidecar. */
export const PRECOMMIT_MAX_DEPTH = 1
export const PRECOMMIT_SIGNER_MAX_LENGTH = 256
export const PRECOMMIT_SIGNATURE_MAX_LENGTH = 10 * 1024
export const PRECOMMIT_MAX_JSON_OVERHEAD = 64

/**
 * Accepted tx envelopes remembered for duplicate detection. Entries leave
 * once their reference block falls out of the deep window, which the gate
 * refuses anyway; this is the hard bound under a flood. Past it the oldest
 * reference block is forgotten and envelopes at or below it are ignored.
 */
export const TXS_ACCEPTED_ENVELOPES_MAX = 65_536
/**
 * Blocks a gossiped tx's signed reference block may be ahead of our head
 * and still be passed on: a node one or two blocks behind keeps relaying
 * fresh txs.
 */
export const TXS_REFERENCE_AHEAD_SLACK = 2

export const TOPIC_MAX_BYTES: Readonly<Record<string, number>> = {
    [HEIGHTS_TOPIC]: HEIGHTS_MAX_BYTES,
    [BLOCKS_TOPIC]: BLOCKS_MAX_BYTES,
    [TXS_TOPIC]: TXS_MAX_BYTES,
    [PRECOMMITS_TOPIC]: PRECOMMITS_MAX_BYTES,
}

/**
 * Tx topic limits, sized for ~500 txs per 10 s block network-wide. One
 * popular validator RPC may legitimately front all of it, so per-publisher
 * limits allow the whole expected load on one key with headroom, while a
 * compromised key stays bounded.
 */
export const TXS_PUBLISHER_RATE_PER_SEC = 200
export const TXS_PUBLISHER_BURST = 1000
export const TXS_PUBLISHER_BYTES_PER_SEC = 5 * 1024 * 1024
export const TXS_PUBLISHER_BYTES_BURST = 50 * 1024 * 1024
export const TXS_GLOBAL_RATE_PER_SEC = 1000
export const TXS_GLOBAL_BURST = 2000

/**
 * Budget for signature checks on tx messages, charged to the transport
 * origin (the libp2p peer that signed the gossipsub message) before the
 * publisher's own signature is verified. Bounds the verification work a
 * peer can force with forged envelopes; the claimed publisher is charged
 * only once its signature passes. An honest origin is one publisher, so it
 * gets the publisher budget. The pool-wide cap is twice the admitted
 * global rate, so forgeries have to fill it before honest traffic waits.
 */
export const TXS_ORIGIN_RATE_PER_SEC = TXS_PUBLISHER_RATE_PER_SEC
export const TXS_ORIGIN_BURST = TXS_PUBLISHER_BURST
export const TXS_ORIGIN_BYTES_PER_SEC = TXS_PUBLISHER_BYTES_PER_SEC
export const TXS_ORIGIN_BYTES_BURST = TXS_PUBLISHER_BYTES_BURST
export const TXS_UNVERIFIED_RATE_PER_SEC = 2 * TXS_GLOBAL_RATE_PER_SEC
export const TXS_UNVERIFIED_BURST = 2 * TXS_GLOBAL_BURST

/**
 * Bytes per second all tx messages authored by unknown libp2p peers share,
 * on top of their relaying peer's budget. Only staked publishers' envelopes
 * are accepted, and a staked node is a known origin once its heights record
 * names its peer ID, so this lane carries a validator's first messages and
 * forgeries; a flood under freshly made peer IDs waits here, not in front of
 * the validators' own lane.
 */
export const TXS_UNKNOWN_ORIGIN_BYTES_PER_SEC = 2 * 1024 * 1024
export const TXS_UNKNOWN_ORIGIN_BYTES_BURST = 8 * 1024 * 1024

/**
 * Distinct member names one tx message may use. A message is at most
 * TXS_MAX_BYTES, so this halves the worst parse a near-limit message can
 * force; a node does not publish a tx past it (gossipSizeRefusal), so a
 * message past it is the sender's doing.
 */
export const TXS_MAX_KEY_NAMES = 16384

/** The bounds a tx message is parsed under, as published and as received. */
export const TXS_JSON_LIMITS = Object.freeze({
    maxDepth: TX_ENVELOPE_DEPTH,
    // Each container needs at least two bytes on the wire.
    maxContainers: TXS_MAX_BYTES / 2,
    maxKeyNames: TXS_MAX_KEY_NAMES,
})

/**
 * Gossip messages a node validates at once, per topic. Past the cap a
 * message is ignored instead of queued, so a burst cannot grow the queue
 * without bound or push consensus work back in the validator pool. Tx
 * messages are sized for the expected ~50 tx/s with room for a slow pool;
 * heights for one record per validator per second; blocks arrive one per
 * height.
 */
export const TOPIC_MAX_INFLIGHT: Readonly<Record<string, number>> = {
    [HEIGHTS_TOPIC]: 64,
    [BLOCKS_TOPIC]: 8,
    [TXS_TOPIC]: 256,
    [PRECOMMITS_TOPIC]: 64,
}

/**
 * Heights topic limits. A validator publishes one record per
 * `heightsIntervalMs` (1 s by default), so a key gets five times that. The
 * transport origin pays for each signature check before the record's key
 * does, as on the tx topic; with gossipsub's strict signing the origin is
 * the publishing node itself, so it gets the same budget. A record from the
 * origin a key's last verified record came from pays only those two
 * budgets. Any other origin, free to make, also draws on the pool-wide cap
 * on unverified checks, so a flood under fresh origins never crowds out the
 * validators already heard from.
 */
export const HEIGHTS_PUBKEY_RATE_PER_SEC = 5
export const HEIGHTS_PUBKEY_BURST = 20
export const HEIGHTS_ORIGIN_RATE_PER_SEC = HEIGHTS_PUBKEY_RATE_PER_SEC
export const HEIGHTS_ORIGIN_BURST = HEIGHTS_PUBKEY_BURST
export const HEIGHTS_UNVERIFIED_RATE_PER_SEC = 200
export const HEIGHTS_UNVERIFIED_BURST = 400

/**
 * Precommits topic limits. A committee member publishes one precommit per
 * block, so a transport origin gets a few blocks' worth of a committee's
 * relays in a burst and one committee's worth a second after that.
 */
export const PRECOMMITS_ORIGIN_RATE_PER_SEC = 20
export const PRECOMMITS_ORIGIN_BURST = 100
export const PRECOMMITS_UNVERIFIED_RATE_PER_SEC = 200
export const PRECOMMITS_UNVERIFIED_BURST = 400

/**
 * Blocks topic limits, charged to a message's origin before its payload is
 * parsed. A validator publishes the blocks it commits, about one per block
 * time, so an origin gets one a second after a burst of eight; one whose
 * block passes its hash but fails verification is charged
 * BLOCKS_FAILED_EXTRA more. Origins not known as a staked key's own peer
 * share BLOCKS_UNKNOWN_* as well.
 */
export const BLOCKS_ORIGIN_RATE_PER_SEC = 1
export const BLOCKS_ORIGIN_BURST = 8
export const BLOCKS_FAILED_EXTRA = 4
export const BLOCKS_UNKNOWN_RATE_PER_SEC = 2
export const BLOCKS_UNKNOWN_BURST = 16
