import { holdHeight } from "src/libs/blockchain/routines/blockInHand"
import type { Block } from "@kynesyslabs/demosdk/types"

import {
    getStakedSet,
    getStakedSetHeight,
    isStaked,
} from "src/libs/consensus/stakedSet"
import Hashing from "src/libs/crypto/hashing"
import { serializeBlockContent } from "@/forks"
import { checkKnownBlockOwnSignature, verifyBlock } from "src/libs/blockchain/validation/verifyBlock"
import Chain from "src/libs/blockchain/chain"
import { getSharedState } from "@/utilities/sharedState"
import log from "src/utilities/logger"

import {
    HeightsRecord,
    isCanonicalPubkey,
    isHeightsRecordShape,
    verifyHeightsRecord,
} from "./records"
import {
    BLOCKS_FAILED_EXTRA,
    BLOCKS_MAX_BYTES,
    BLOCKS_ORIGIN_BURST,
    BLOCKS_ORIGIN_RATE_PER_SEC,
    BLOCKS_UNKNOWN_BURST,
    BLOCKS_UNKNOWN_RATE_PER_SEC,
    HEIGHTS_MAX_BYTES,
    HEIGHTS_ORIGIN_BURST,
    HEIGHTS_ORIGIN_RATE_PER_SEC,
    HEIGHTS_PUBKEY_BURST,
    HEIGHTS_PUBKEY_RATE_PER_SEC,
    HEIGHTS_UNVERIFIED_BURST,
    HEIGHTS_UNVERIFIED_RATE_PER_SEC,
    TXS_ACCEPTED_ENVELOPES_MAX,
    TXS_GLOBAL_BURST,
    TXS_GLOBAL_RATE_PER_SEC,
    TXS_MAX_BYTES,
    TXS_JSON_LIMITS,
    TXS_UNKNOWN_ORIGIN_BYTES_BURST,
    TXS_UNKNOWN_ORIGIN_BYTES_PER_SEC,
    TXS_ORIGIN_BURST,
    TXS_ORIGIN_BYTES_BURST,
    TXS_ORIGIN_BYTES_PER_SEC,
    TXS_ORIGIN_RATE_PER_SEC,
    TXS_PUBLISHER_BURST,
    TXS_PUBLISHER_BYTES_BURST,
    TXS_PUBLISHER_BYTES_PER_SEC,
    TXS_PUBLISHER_RATE_PER_SEC,
    TXS_REFERENCE_AHEAD_SLACK,
    TXS_UNVERIFIED_BURST,
    TXS_UNVERIFIED_RATE_PER_SEC,
} from "./topics"
import {
    forgetKnownOrigin,
    hasKnownOrigin,
    knownKeysOfOrigin,
    knownOriginOf,
    rememberKnownOrigin,
} from "./knownOrigins"
import { countTxRateLimited, recordVerdict } from "./metrics"
import { TxRateLimiter } from "./rateLimit"
import type { ValidityData } from "@kynesyslabs/demosdk/types"
import { verifyValidityDataSignature } from "src/libs/blockchain/validation/validityData"
import { type RelayedValidityData, verifyTxRelay } from "src/libs/blockchain/validation/txRelay"
import { parseBoundedJson } from "src/libs/network/boundedJson"
import {
    deepWindowCutoff,
    signedReferenceBlock,
} from "src/libs/blockchain/referenceBlockWindow"

/**
 * The sidecar forwards a message only on "accept", and a "reject" costs the
 * peer that sent it gossipsub score, so "reject" is kept for faults in the
 * message itself that every node sees alike. Results that depend on this
 * node's own state are "ignore".
 */
export type GossipVerdict = "accept" | "reject" | "ignore"

const BLOCK_HEIGHT_WINDOW = 2
const SEQ_LRU_MAX = 2048

// Acceptance gate is the full staked set at local head, NOT the
// block-embedded peerlist — a briefly-offline validator must be able to
// re-announce itself. See src/libs/consensus/stakedSet.ts.
const lastSeq = new Map<string, number>()

function seqIsFresh(pubkey: string, seq: number): boolean {
    const prev = lastSeq.get(pubkey)
    return prev === undefined || seq > prev
}

// Only a record whose signature verified moves the watermark, so a forged
// record under a validator's key cannot park its real sequences behind it.
function rememberSeq(pubkey: string, seq: number): void {
    lastSeq.set(pubkey, seq)
    if (lastSeq.size > SEQ_LRU_MAX) {
        lastSeq.delete(lastSeq.keys().next().value)
    }
}

/** Message budgets only: the byte buckets never bind at HEIGHTS_MAX_BYTES. */
function heightsLimiter(ratePerSec: number, burst: number, globalRate: number, globalBurst: number) {
    return new TxRateLimiter({
        publisherMessages: { ratePerSec, burst },
        publisherBytes: { ratePerSec: ratePerSec * HEIGHTS_MAX_BYTES, burst: burst * HEIGHTS_MAX_BYTES },
        globalMessages: { ratePerSec: globalRate, burst: globalBurst },
    })
}

const heightsKeyLimiter = heightsLimiter(
    HEIGHTS_PUBKEY_RATE_PER_SEC,
    HEIGHTS_PUBKEY_BURST,
    // Keys are staked and each is bounded on its own: a shared cap would
    // only turn away honest validators once there are enough of them.
    Number.MAX_SAFE_INTEGER,
    Number.MAX_SAFE_INTEGER,
)
const heightsOriginLimiter = heightsLimiter(
    HEIGHTS_ORIGIN_RATE_PER_SEC,
    HEIGHTS_ORIGIN_BURST,
    HEIGHTS_UNVERIFIED_RATE_PER_SEC,
    HEIGHTS_UNVERIFIED_BURST,
)
// Only a staked key's own libp2p identity can send from its known origin
// (gossipsub signs `from`), and the key budget bounds that; no shared cap.
const heightsKnownOriginLimiter = heightsLimiter(
    HEIGHTS_ORIGIN_RATE_PER_SEC,
    HEIGHTS_ORIGIN_BURST,
    Number.MAX_SAFE_INTEGER,
    Number.MAX_SAFE_INTEGER,
)

// Records whose signature already failed: a replay of one is dropped
// without another check, whatever its sequence number.
const FORGED_HEIGHTS_MAX = 2048
const forgedHeights = new Set<string>()

function rememberForged(payload: string): void {
    forgedHeights.add(payload)
    if (forgedHeights.size > FORGED_HEIGHTS_MAX) {
        forgedHeights.delete(forgedHeights.values().next().value)
    }
}

export interface HeightsValidation {
    result: GossipVerdict
    record?: HeightsRecord
}

/**
 * Gate for gossiped heights records: size, shape, a staked key, a fresh
 * sequence, then the key's and the transport origin's budgets before the
 * signature check, as on the tx topic. `origin` is the libp2p peer that
 * signed the gossipsub message; it pays for the check, so a forged record
 * costs the key it claims nothing. Over-budget records are `ignore`.
 */
export async function validateHeightsMessage(
    data: Uint8Array,
    origin = "",
): Promise<HeightsValidation> {
    if (data.length > HEIGHTS_MAX_BYTES) {
        log.debug(`[GOSSIP] heights reject: oversized (${data.length} bytes)`)
        recordVerdict("heights", "reject")
        return { result: "reject" }
    }

    const payload = new TextDecoder().decode(data)
    if (forgedHeights.has(payload)) {
        log.debug("[GOSSIP] heights ignore: replay of a forged record")
        recordVerdict("heights", "ignore")
        return { result: "ignore" }
    }

    let record: unknown
    try {
        record = parseBoundedJson<unknown>(payload)
    } catch {
        log.debug("[GOSSIP] heights reject: payload is not JSON")
        recordVerdict("heights", "reject")
        return { result: "reject" }
    }
    if (!isHeightsRecordShape(record)) {
        log.debug("[GOSSIP] heights reject: malformed record shape")
        recordVerdict("heights", "reject")
        return { result: "reject" }
    }
    // Another spelling of a key would be tracked as another key. Ignored, not
    // rejected: an older node relays such a record without fault of its own.
    if (!isCanonicalPubkey(record.pubkey)) {
        log.debug("[GOSSIP] heights ignore: key not in canonical spelling")
        recordVerdict("heights", "ignore")
        return { result: "ignore" }
    }

    // The staked set is this node's own state.
    if (!(await isStaked(record.pubkey))) {
        log.debug(
            `[GOSSIP] heights ignore: ${record.pubkey} not in staked set (${(await getStakedSet()).size} entries at height ${getStakedSetHeight()})`,
        )
        recordVerdict("heights", "ignore")
        return { result: "ignore" }
    }

    if (!seqIsFresh(record.pubkey, record.seq)) {
        log.debug(
            `[GOSSIP] heights ignore: stale seq ${record.seq} from ${record.pubkey}`,
        )
        recordVerdict("heights", "ignore")
        return { result: "ignore" }
    }

    const keyBudget = heightsKeyLimiter.peek(record.pubkey, data.length)
    if (keyBudget !== "ok") {
        log.debug(`[GOSSIP] heights ignore: ${keyBudget} for ${record.pubkey}`)
        recordVerdict("heights", "ignore")
        return { result: "ignore" }
    }
    const known = origin !== "" && knownOriginOf(record.pubkey) === origin
    const originBudget = (known ? heightsKnownOriginLimiter : heightsOriginLimiter).admit(
        origin || "unknown",
        data.length,
    )
    if (originBudget !== "ok") {
        log.debug(
            `[GOSSIP] heights ignore: origin_${originBudget} for origin ${origin || "unknown"} claiming ${record.pubkey}`,
        )
        recordVerdict("heights", "ignore")
        return { result: "ignore" }
    }

    let unavailable = false
    const verified = await verifyHeightsRecord(record, () => {
        unavailable = true
    })
    if (unavailable) {
        log.debug(
            `[GOSSIP] heights ignore: signature check unavailable for ${record.pubkey}`,
        )
        recordVerdict("heights", "ignore")
        return { result: "ignore" }
    }
    if (!verified) {
        log.debug(
            `[GOSSIP] heights reject: bad signature from ${record.pubkey}`,
        )
        rememberForged(payload)
        recordVerdict("heights", "reject")
        return { result: "reject" }
    }
    const charged = heightsKeyLimiter.admit(record.pubkey, data.length)
    if (charged !== "ok") {
        log.debug(`[GOSSIP] heights ignore: ${charged} for ${record.pubkey}`)
        recordVerdict("heights", "ignore")
        return { result: "ignore" }
    }
    rememberSeq(record.pubkey, record.seq)
    // A relay keeps `from`, so a record sent from its own peerId came from its publisher
    if (origin !== "" && origin === record.peerId) rememberKnownOrigin(record.pubkey, origin)

    log.debug(
        `[GOSSIP] heights accept: ${record.pubkey} at height ${record.height} (seq ${record.seq})`,
    )
    recordVerdict("heights", "accept")
    return { result: "accept", record }
}

export interface BlockValidation {
    result: GossipVerdict
    block?: Block
    /** Only populated after local storage confirms it. */
    knownHash?: string
}

const VERIFIED_BLOCKS_MAX = 2048
const BLOCK_CHECKS_MAX = 128
const verifiedBlocks = new Map<string, true>()
const checkingBlocks = new Set<string>()
export const applyingBlocks = new Set<string>()

export function confirmBlock(hash: string): void {
    verifiedBlocks.delete(hash)
    verifiedBlocks.set(hash, true)
    if (verifiedBlocks.size > VERIFIED_BLOCKS_MAX) {
        verifiedBlocks.delete(verifiedBlocks.keys().next().value)
    }
}

/** Message budgets only: the byte buckets never bind at BLOCKS_MAX_BYTES. */
function blocksLimiter(globalRate: number, globalBurst: number) {
    return new TxRateLimiter({
        publisherMessages: { ratePerSec: BLOCKS_ORIGIN_RATE_PER_SEC, burst: BLOCKS_ORIGIN_BURST },
        publisherBytes: {
            ratePerSec: BLOCKS_ORIGIN_RATE_PER_SEC * BLOCKS_MAX_BYTES,
            burst: (BLOCKS_ORIGIN_BURST + BLOCKS_FAILED_EXTRA) * BLOCKS_MAX_BYTES,
        },
        globalMessages: { ratePerSec: globalRate, burst: globalBurst },
    })
}

// An origin's own libp2p key signs `from`, so a staked key's known origin is
// that validator itself: bounded on its own, with no shared cap.
let blocksKnownOriginLimiter = blocksLimiter(Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER)
let blocksOriginLimiter = blocksLimiter(BLOCKS_UNKNOWN_RATE_PER_SEC, BLOCKS_UNKNOWN_BURST)

/** Starts the block budgets afresh; tests start each case from full ones. */
export function resetBlockOriginBudgets(): void {
    blocksKnownOriginLimiter = blocksLimiter(Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER)
    blocksOriginLimiter = blocksLimiter(BLOCKS_UNKNOWN_RATE_PER_SEC, BLOCKS_UNKNOWN_BURST)
}

// An origin keeps its own lane only while one of its keys is still staked:
// a key that unstaked must not leave its peer an unmetered block lane.
async function blockOriginLimiter(origin: string): Promise<TxRateLimiter> {
    const keys = knownKeysOfOrigin(origin)
    if (!keys) return blocksOriginLimiter
    const staked = await getStakedSet()
    for (const key of [...keys]) {
        if (!staked.has(key)) forgetKnownOrigin(key)
    }
    return hasKnownOrigin(origin) ? blocksKnownOriginLimiter : blocksOriginLimiter
}

/**
 * Charges a block message to its origin before its payload is parsed: false
 * when the origin is over its budget. A message without an origin (a direct
 * call) is not charged.
 */
async function admitBlockOrigin(origin: string): Promise<boolean> {
    if (!origin) return true
    return (await blockOriginLimiter(origin)).admit(origin, 0) === "ok"
}

/** A block that passed its hash and failed verification costs its origin more. */
async function chargeFailedBlock(origin: string): Promise<void> {
    if (!origin) return
    const limiter = await blockOriginLimiter(origin)
    for (let i = 0; i < BLOCKS_FAILED_EXTRA; i++) limiter.admit(origin, 0)
}

export async function validateBlockMessage(
    data: Uint8Array,
    from = "",
): Promise<BlockValidation> {
    if (data.length > BLOCKS_MAX_BYTES) {
        log.debug(`[GOSSIP] block reject: oversized (${data.length} bytes)`)
        recordVerdict("blocks", "reject")
        return { result: "reject" }
    }
    if (!(await admitBlockOrigin(from))) {
        log.debug(`[GOSSIP] block ignore: origin ${from} over its block budget`)
        recordVerdict("blocks", "ignore")
        return { result: "ignore" }
    }

    let block: Block
    try {
        block = parseBoundedJson<Block>(new TextDecoder().decode(data))
    } catch {
        log.debug("[GOSSIP] block reject: payload is not JSON")
        recordVerdict("blocks", "reject")
        return { result: "reject" }
    }
    if (
        block == null ||
        typeof block.number !== "number" ||
        !Number.isInteger(block.number) ||
        block.number < 0 ||
        typeof block.hash !== "string" ||
        block.content == null ||
        block.validation_data?.signatures == null
    ) {
        log.debug("[GOSSIP] block reject: malformed block shape")
        recordVerdict("blocks", "reject")
        return { result: "reject" }
    }

    const head = getSharedState.lastBlockNumber
    if (Math.abs(block.number - head) > BLOCK_HEIGHT_WINDOW) {
        log.debug(
            `[GOSSIP] block ignore: ${block.number} outside window around head ${head}`,
        )
        recordVerdict("blocks", "ignore")
        return { result: "ignore" }
    }

    if (verifiedBlocks.has(block.hash)) {
        // A confirmed hash returns here. Our key was checked on the adopted
        // certificate and on copies seen before confirmation.
        confirmBlock(block.hash)
        recordVerdict("blocks", "ignore")
        return { result: "ignore", knownHash: block.hash }
    }
    if (applyingBlocks.has(block.hash)) {
        recordVerdict("blocks", "ignore")
        return { result: "ignore" }
    }
    const payloadHash = Hashing.sha256Bytes(data)
    if (
        checkingBlocks.has(payloadHash) ||
        checkingBlocks.size >= BLOCK_CHECKS_MAX
    ) {
        recordVerdict("blocks", "ignore")
        return { result: "ignore" }
    }

    // Coalesce only identical payloads; a different certificate can still verify.
    checkingBlocks.add(payloadHash)
    const releaseHeight = block.number === head + 1 ? holdHeight(block.number) : null
    try {
        let expectedHash: string
        try {
            expectedHash = Hashing.sha256(
                serializeBlockContent(block.content, block.number),
            )
        } catch {
            recordVerdict("blocks", "reject")
            return { result: "reject" }
        }
        if (expectedHash !== block.hash) {
            log.debug(
                `[GOSSIP] block reject: hash mismatch (claimed ${block.hash}, recomputed ${expectedHash})`,
            )
            recordVerdict("blocks", "reject")
            return { result: "reject" }
        }

        // Full quorum verification needs the parent block; only possible for
        // heights we can anchor locally. `ignore` (never `reject`) when the
        // failure is our own lag.
        if (block.number > head + 1) {
            log.debug(
                `[GOSSIP] block ignore: ${block.number} ahead of head ${head}, cannot verify quorum yet`,
            )
            recordVerdict("blocks", "ignore")
            return { result: "ignore" }
        }
        const storedBlock = await Chain.getBlockByHash(block.hash)
        if (storedBlock) {
            confirmBlock(block.hash)
            // Any spelling of our key is checked, as verifyBlock checks it:
            // checkKnownBlockOwnSignature returns at once when there is none.
            if (storedBlock.number === block.number) {
                await checkKnownBlockOwnSignature({
                    ...block,
                    number: storedBlock.number,
                    content: storedBlock.content,
                })
            }
            recordVerdict("blocks", "ignore")
            return { result: "ignore", knownHash: block.hash }
        }

        // Past the hash, a verifyBlock refusal can depend on this node's own
        // state, such as the pool or committee it counts signers in: "ignore".
        // That sender's next blocks are not parsed as soon, though.
        const verdict = await verifyBlock(block)
        if (!verdict.valid) {
            if (verdict.reason?.includes("not found")) {
                log.debug(
                    `[GOSSIP] block ignore: ${verdict.reason} (local lag)`,
                )
            } else {
                await chargeFailedBlock(from)
                log.warning(
                    `[GOSSIP] ignoring block ${block.number}: ${verdict.reason}`,
                )
            }
            recordVerdict("blocks", "ignore")
            return { result: "ignore" }
        }
    } catch (e) {
        log.warning(
            `[GOSSIP] block ${block.number} verification threw: ${
                e instanceof Error ? e.message : String(e)
            }`,
        )
        recordVerdict("blocks", "ignore")
        return { result: "ignore" }
    } finally {
        checkingBlocks.delete(payloadHash)
        releaseHeight?.()
    }

    log.debug(
        `[GOSSIP] block accept: ${block.number} (${block.hash}), quorum verified`,
    )
    recordVerdict("blocks", "accept")
    return { result: "accept", block }
}

// ── demos/txs/1 ─────────────────────────────────────────────────────────

const txRateLimiter = new TxRateLimiter({
    publisherMessages: {
        ratePerSec: TXS_PUBLISHER_RATE_PER_SEC,
        burst: TXS_PUBLISHER_BURST,
    },
    publisherBytes: {
        ratePerSec: TXS_PUBLISHER_BYTES_PER_SEC,
        burst: TXS_PUBLISHER_BYTES_BURST,
    },
    globalMessages: {
        ratePerSec: TXS_GLOBAL_RATE_PER_SEC,
        burst: TXS_GLOBAL_BURST,
    },
})

// Charged to the relaying peer before the signature check, so a peer
// cannot force unbounded verification work with forged envelopes.
const originRateLimiter = new TxRateLimiter({
    publisherMessages: {
        ratePerSec: TXS_ORIGIN_RATE_PER_SEC,
        burst: TXS_ORIGIN_BURST,
    },
    publisherBytes: {
        ratePerSec: TXS_ORIGIN_BYTES_PER_SEC,
        burst: TXS_ORIGIN_BYTES_BURST,
    },
    globalMessages: {
        ratePerSec: TXS_UNVERIFIED_RATE_PER_SEC,
        burst: TXS_UNVERIFIED_BURST,
    },
})

// One byte budget all messages authored by unknown peers share.
let unknownOriginLane = newUnknownOriginLane()

function newUnknownOriginLane(): TxRateLimiter {
    return new TxRateLimiter({
        publisherMessages: { ratePerSec: TXS_UNVERIFIED_RATE_PER_SEC, burst: TXS_UNVERIFIED_BURST },
        publisherBytes: {
            ratePerSec: TXS_UNKNOWN_ORIGIN_BYTES_PER_SEC,
            burst: TXS_UNKNOWN_ORIGIN_BYTES_BURST,
        },
        globalMessages: { ratePerSec: TXS_UNVERIFIED_RATE_PER_SEC, burst: TXS_UNVERIFIED_BURST },
    })
}

export function isValidityDataShape(x: unknown): x is ValidityData {
    if (x === null || typeof x !== "object") return false
    const vd = x as Record<string, unknown>
    const data = vd.data as Record<string, unknown> | undefined
    const sig = vd.signature as Record<string, unknown> | undefined
    const key = vd.rpc_public_key as Record<string, unknown> | undefined
    return (
        data !== undefined &&
        typeof data === "object" &&
        data !== null &&
        typeof data.reference_block === "number" &&
        data.transaction !== null &&
        typeof data.transaction === "object" &&
        typeof (data.transaction as { hash?: unknown }).hash === "string" &&
        sig !== undefined &&
        typeof sig?.data === "string" &&
        typeof sig?.type === "string" &&
        key !== undefined &&
        typeof key?.data === "string" &&
        typeof key?.type === "string"
    )
}

// Envelopes this node accepted, by publisher and tx hash, with the tx's
// signed reference block. The key does not depend on how the message spells
// its signature, padding or extra fields, so a respelled copy is the same
// envelope here. An entry is kept while its reference block is inside the
// deep window; older envelopes are refused before this lookup. Past
// TXS_ACCEPTED_ENVELOPES_MAX the reference block with the fewest blocks left
// in the window is forgotten whole and every envelope at or below it is
// ignored from then on, as the Omni replay cache does with its floors: a
// forgotten envelope is never accepted (and charged to its publisher) again.
const acceptedTxEnvelopes = new Map<string, number>()
const envelopesByReference = new Map<number, Set<string>>()
let forgottenReferenceFloor = Number.NEGATIVE_INFINITY
let envelopeMemoryCap = TXS_ACCEPTED_ENVELOPES_MAX
// Envelopes under validation now, by key and signature: a copy that arrives
// meanwhile is ignored, so one envelope is accepted at most once. The
// signature is part of this key so a forged copy in flight cannot shut out
// the publisher's real one.
const pendingTxEnvelopes = new Set<string>()

// Every node signs with uint8ArrayToHex: 0x and lowercase hex.
const CANONICAL_HEX = /^0x[0-9a-f]+$/

function txEnvelopeKey(validityData: ValidityData): string {
    const publisher = validityData.rpc_public_key.data.toLowerCase().replace(/^0x/, "")
    return `${publisher}:${validityData.data.transaction.hash.toLowerCase()}`
}

function forgetReference(reference: number): void {
    for (const key of envelopesByReference.get(reference) ?? []) {
        acceptedTxEnvelopes.delete(key)
    }
    envelopesByReference.delete(reference)
}

function rememberTxEnvelope(key: string, referenceBlock: number, head: number): void {
    acceptedTxEnvelopes.set(key, referenceBlock)
    let bucket = envelopesByReference.get(referenceBlock)
    if (!bucket) envelopesByReference.set(referenceBlock, (bucket = new Set()))
    bucket.add(key)

    // The window refuses these before the lookup; at most a few dozen
    // reference blocks are live, so walking them is cheap.
    const cutoff = deepWindowCutoff(head)
    for (const reference of [...envelopesByReference.keys()]) {
        if (reference < cutoff) forgetReference(reference)
    }
    while (acceptedTxEnvelopes.size > envelopeMemoryCap) {
        const earliest = Math.min(...envelopesByReference.keys())
        forgetReference(earliest)
        forgottenReferenceFloor = Math.max(forgottenReferenceFloor, earliest)
    }
}

/** Whether an envelope at this reference block may have been forgotten while live. */
function underForgottenFloor(referenceBlock: number): boolean {
    return referenceBlock <= forgottenReferenceFloor
}

// eslint-disable-next-line @typescript-eslint/naming-convention
export function __setTxEnvelopeMemoryCap(cap: number = TXS_ACCEPTED_ENVELOPES_MAX): void {
    envelopeMemoryCap = cap
}

// eslint-disable-next-line @typescript-eslint/naming-convention
export function __resetTxEnvelopes(): void {
    acceptedTxEnvelopes.clear()
    envelopesByReference.clear()
    forgottenReferenceFloor = Number.NEGATIVE_INFINITY
    pendingTxEnvelopes.clear()
    unknownOriginLane = newUnknownOriginLane()
}

export interface TxValidation {
    result: GossipVerdict
    validityData?: ValidityData
    /** Ignored for a reference block outside the window: the relaying peer pays extra for it. */
    stale?: true
}

/**
 * Gate for gossiped transactions: size, shape, an approving verdict in
 * canonical signature text, a reference block inside the deep window, not
 * seen before, signing algorithm, a staked publisher, the origin's
 * verification budget, the publisher's signature over the envelope, then
 * the publisher's rate budget. Everything else about the transaction is
 * checked by the mempool ingest step that follows an accept.
 *
 * `origin` is the libp2p peer that signed the gossipsub message, and
 * `source` the connected peer that relayed it, both authenticated by libp2p.
 * The source pays for the parse and the signature check, so a forged
 * envelope costs the claimed publisher nothing; an origin anyone could make
 * up, one no staked key's heights record named, also draws on one byte
 * budget all such origins share.
 *
 * Over-budget messages are `ignore`, not `reject`, so gossipsub does not
 * penalise an honest but busy publisher.
 */
export async function validateTxMessage(
    data: Uint8Array,
    origin = "",
    source = "",
): Promise<TxValidation> {
    if (data.length > TXS_MAX_BYTES) {
        log.debug(`[GOSSIP] tx reject: oversized (${data.length} bytes)`)
        recordVerdict("txs", "reject")
        return { result: "reject" }
    }
    // IPC supplies the transport peers. The staked key is inside the envelope.
    // Charged before the parse, which is the cost a sender imposes here.
    const sourceBudget = originRateLimiter.admit(source || origin || "unknown", data.length)
    if (sourceBudget !== "ok") {
        countTxRateLimited(`origin_${sourceBudget}`)
        recordVerdict("txs", "ignore")
        return { result: "ignore" }
    }
    if (!hasKnownOrigin(origin)) {
        const lane = unknownOriginLane.admit("unknown", data.length)
        if (lane !== "ok") {
            countTxRateLimited(`unknown_origin_${lane}`)
            recordVerdict("txs", "ignore")
            return { result: "ignore" }
        }
    }
    if (txRateLimiter.preflight() !== "ok") {
        countTxRateLimited("global_rate")
        recordVerdict("txs", "ignore")
        return { result: "ignore" }
    }
    let parsed: unknown
    try {
        parsed = parseBoundedJson<unknown>(new TextDecoder().decode(data), TXS_JSON_LIMITS)
    } catch (e) {
        log.debug(`[GOSSIP] tx reject: ${e instanceof Error ? e.message : String(e)}`)
        recordVerdict("txs", "reject")
        return { result: "reject" }
    }
    if (!isValidityDataShape(parsed)) {
        log.debug("[GOSSIP] tx reject: malformed validity data shape")
        recordVerdict("txs", "reject")
        return { result: "reject" }
    }
    const validityData = parsed
    const publisher = validityData.rpc_public_key.data

    // A publisher signs its refusals too; only an approval goes on the topic.
    if (validityData.data.valid !== true) {
        log.debug(`[GOSSIP] tx reject: envelope from ${publisher} does not approve its tx`)
        recordVerdict("txs", "reject")
        return { result: "reject" }
    }
    if (!CANONICAL_HEX.test(validityData.signature.data)) {
        log.debug(`[GOSSIP] tx reject: non-canonical signature text from ${publisher}`)
        recordVerdict("txs", "reject")
        return { result: "reject" }
    }

    // Ignore: the window moves with our head, which may lag the sender's.
    const head = getSharedState.lastBlockNumber ?? 0
    const referenceBlock = signedReferenceBlock(validityData.data.transaction)
    // A transaction without a signed reference block is the sender's doing.
    if (referenceBlock === null) {
        log.debug(`[GOSSIP] tx reject: no signed reference block from ${publisher}`)
        recordVerdict("txs", "reject")
        return { result: "reject" }
    }
    if (
        referenceBlock < deepWindowCutoff(head) ||
        referenceBlock > head + TXS_REFERENCE_AHEAD_SLACK
    ) {
        log.debug(
            `[GOSSIP] tx ignore: reference block ${String(referenceBlock)} outside the window at ${head}`,
        )
        recordVerdict("txs", "ignore")
        return { result: "ignore", stale: true }
    }

    // Ignore, not reject: an honest relay forwards whichever copy reached it
    // first, so a second copy is no proof against the peer that sent it.
    const key = txEnvelopeKey(validityData)
    const pendingKey = `${key}:${validityData.signature.data}`
    if (
        acceptedTxEnvelopes.has(key) ||
        pendingTxEnvelopes.has(pendingKey) ||
        underForgottenFloor(referenceBlock)
    ) {
        log.debug(`[GOSSIP] tx ignore: envelope from ${publisher} already seen`)
        recordVerdict("txs", "ignore")
        return { result: "ignore" }
    }
    pendingTxEnvelopes.add(pendingKey)
    try {
        const verdict = await checkTxEnvelope(validityData, data.length)
        if (verdict.result === "accept") {
            rememberTxEnvelope(key, referenceBlock, head)
        }
        recordVerdict("txs", verdict.result)
        return verdict
    } finally {
        pendingTxEnvelopes.delete(pendingKey)
    }
}

/** The publisher, budget and signature checks of `validateTxMessage`. */
async function checkTxEnvelope(
    validityData: ValidityData,
    size: number,
): Promise<TxValidation> {
    const publisher = validityData.rpc_public_key.data

    // Both on our algorithm, so the verifier is never handed one it lacks
    if (
        validityData.rpc_public_key.type !== getSharedState.signingAlgorithm ||
        validityData.signature.type !== getSharedState.signingAlgorithm
    ) {
        log.debug(
            `[GOSSIP] tx reject: publisher ${publisher} uses a ${validityData.rpc_public_key.type} key and a ${validityData.signature.type} signature, we use ${getSharedState.signingAlgorithm}`,
        )
        return { result: "reject" }
    }
    if (!(await isStaked(publisher))) {
        log.debug(
            `[GOSSIP] tx ignore: publisher ${publisher} not in staked set at height ${getStakedSetHeight()}`,
        )
        return { result: "ignore" }
    }
    // Check the publisher's budget before paying for the signature check,
    // but charge it only once the signature proves the message is theirs.
    const budget = txRateLimiter.peek(publisher, size)
    if (budget !== "ok") {
        log.debug(`[GOSSIP] tx ignore: ${budget} for publisher ${publisher}`)
        countTxRateLimited(budget)
        return { result: "ignore" }
    }
    let unavailable = false
    const signed = await verifyValidityDataSignature(validityData, () => {
        unavailable = true
    })
    if (unavailable) {
        log.debug(`[GOSSIP] tx ignore: signature check unavailable for ${publisher}`)
        return { result: "ignore" }
    }
    if (!signed) {
        log.debug(`[GOSSIP] tx reject: bad envelope signature from ${publisher}`)
        return { result: "reject" }
    }
    // The confirm step signs the envelope before the broadcast checks run;
    // only the relay signature says they passed (see txRelay). Missing on an
    // older node's envelope: ignored, not held against the peer, and the tx
    // still reaches the committee by the mempool merge.
    if ((validityData as RelayedValidityData).relay_signature === undefined) {
        log.debug(`[GOSSIP] tx ignore: no relay signature from ${publisher}`)
        return { result: "ignore" }
    }
    const relayed = await verifyTxRelay(validityData, () => {
        unavailable = true
    })
    if (unavailable) {
        log.debug(`[GOSSIP] tx ignore: relay signature check unavailable for ${publisher}`)
        return { result: "ignore" }
    }
    if (!relayed) {
        log.debug(`[GOSSIP] tx reject: bad relay signature from ${publisher}`)
        return { result: "reject" }
    }
    const charged = txRateLimiter.admit(publisher, size)
    if (charged !== "ok") {
        log.debug(`[GOSSIP] tx ignore: ${charged} for publisher ${publisher}`)
        countTxRateLimited(charged)
        return { result: "ignore" }
    }
    return { result: "accept", validityData }
}
