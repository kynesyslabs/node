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
    isHeightsRecordShape,
    verifyHeightsRecord,
} from "./records"
import {
    BLOCKS_MAX_BYTES,
    HEIGHTS_MAX_BYTES,
    HEIGHTS_ORIGIN_BURST,
    HEIGHTS_ORIGIN_RATE_PER_SEC,
    HEIGHTS_PUBKEY_BURST,
    HEIGHTS_PUBKEY_RATE_PER_SEC,
    HEIGHTS_UNVERIFIED_BURST,
    HEIGHTS_UNVERIFIED_RATE_PER_SEC,
    TXS_GLOBAL_BURST,
    TXS_GLOBAL_RATE_PER_SEC,
    TXS_MAX_BYTES,
    TXS_ORIGIN_BURST,
    TXS_ORIGIN_BYTES_BURST,
    TXS_ORIGIN_BYTES_PER_SEC,
    TXS_ORIGIN_RATE_PER_SEC,
    TXS_PUBLISHER_BURST,
    TXS_PUBLISHER_BYTES_BURST,
    TXS_PUBLISHER_BYTES_PER_SEC,
    TXS_PUBLISHER_RATE_PER_SEC,
    TXS_UNVERIFIED_BURST,
    TXS_UNVERIFIED_RATE_PER_SEC,
} from "./topics"
import { countTxRateLimited, recordVerdict } from "./metrics"
import { TxRateLimiter } from "./rateLimit"
import type { ValidityData } from "@kynesyslabs/demosdk/types"
import { verifyValidityDataSignature } from "src/libs/blockchain/validation/validityData"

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
    // Verified records are bounded per key; the global bucket only caps the sum.
    HEIGHTS_UNVERIFIED_RATE_PER_SEC,
    HEIGHTS_UNVERIFIED_BURST,
)
const heightsOriginLimiter = heightsLimiter(
    HEIGHTS_ORIGIN_RATE_PER_SEC,
    HEIGHTS_ORIGIN_BURST,
    HEIGHTS_UNVERIFIED_RATE_PER_SEC,
    HEIGHTS_UNVERIFIED_BURST,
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
        record = JSON.parse(payload)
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
    const originBudget = heightsOriginLimiter.admit(origin || "unknown", data.length)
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

export async function validateBlockMessage(
    data: Uint8Array,
): Promise<BlockValidation> {
    if (data.length > BLOCKS_MAX_BYTES) {
        log.debug(`[GOSSIP] block reject: oversized (${data.length} bytes)`)
        recordVerdict("blocks", "reject")
        return { result: "reject" }
    }

    let block: Block
    try {
        block = JSON.parse(new TextDecoder().decode(data))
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
        const verdict = await verifyBlock(block)
        if (!verdict.valid) {
            if (verdict.reason?.includes("not found")) {
                log.debug(
                    `[GOSSIP] block ignore: ${verdict.reason} (local lag)`,
                )
            } else {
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

// Charged to the transport origin before the signature check, so a peer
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

// Signatures of envelopes this node accepted recently. The signature covers
// only the envelope's data, so copies that differ in whitespace or carry an
// extra field are new messages to the sidecar but the same envelope here.
const ACCEPTED_TX_ENVELOPES_MAX = 8192
const acceptedTxEnvelopes = new Set<string>()

function rememberTxEnvelope(signature: string): void {
    acceptedTxEnvelopes.add(signature)
    if (acceptedTxEnvelopes.size > ACCEPTED_TX_ENVELOPES_MAX) {
        acceptedTxEnvelopes.delete(acceptedTxEnvelopes.values().next().value)
    }
}

export interface TxValidation {
    result: GossipVerdict
    validityData?: ValidityData
}

/**
 * Gate for gossiped transactions: size, shape, signing algorithm, a staked
 * publisher, the origin's verification budget, the publisher's signature
 * over the envelope, then the publisher's rate budget. Everything about
 * the transaction itself is checked by the mempool ingest step that
 * follows an accept.
 *
 * `origin` is the libp2p peer that signed the gossipsub message, which
 * libp2p has already authenticated; it pays for the signature check so a
 * forged envelope costs the claimed publisher nothing.
 *
 * Over-budget messages are `ignore`, not `reject`, so gossipsub does not
 * penalise an honest but busy publisher.
 */
export async function validateTxMessage(
    data: Uint8Array,
    origin = "",
): Promise<TxValidation> {
    if (data.length > TXS_MAX_BYTES) {
        log.debug(`[GOSSIP] tx reject: oversized (${data.length} bytes)`)
        recordVerdict("txs", "reject")
        return { result: "reject" }
    }
    let parsed: unknown
    try {
        parsed = JSON.parse(new TextDecoder().decode(data))
    } catch {
        log.debug("[GOSSIP] tx reject: payload is not JSON")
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

    // Ignore, not reject: an honest relay forwards whichever copy reached it
    // first, so a second copy is no proof against the peer that sent it.
    if (acceptedTxEnvelopes.has(validityData.signature.data)) {
        log.debug(`[GOSSIP] tx ignore: envelope from ${publisher} already accepted`)
        recordVerdict("txs", "ignore")
        return { result: "ignore" }
    }

    // Both on our algorithm, so the verifier is never handed one it lacks
    if (
        validityData.rpc_public_key.type !== getSharedState.signingAlgorithm ||
        validityData.signature.type !== getSharedState.signingAlgorithm
    ) {
        log.debug(
            `[GOSSIP] tx reject: publisher ${publisher} uses a ${validityData.rpc_public_key.type} key and a ${validityData.signature.type} signature, we use ${getSharedState.signingAlgorithm}`,
        )
        recordVerdict("txs", "reject")
        return { result: "reject" }
    }
    if (!(await isStaked(publisher))) {
        log.debug(
            `[GOSSIP] tx ignore: publisher ${publisher} not in staked set at height ${getStakedSetHeight()}`,
        )
        recordVerdict("txs", "ignore")
        return { result: "ignore" }
    }
    // Check the publisher's budget before paying for the signature check,
    // but charge it only once the signature proves the message is theirs.
    const budget = txRateLimiter.peek(publisher, data.length)
    if (budget !== "ok") {
        log.debug(`[GOSSIP] tx ignore: ${budget} for publisher ${publisher}`)
        countTxRateLimited(budget)
        recordVerdict("txs", "ignore")
        return { result: "ignore" }
    }
    const originBudget = originRateLimiter.admit(origin || "unknown", data.length)
    if (originBudget !== "ok") {
        log.debug(
            `[GOSSIP] tx ignore: origin_${originBudget} for origin ${origin || "unknown"} claiming ${publisher}`,
        )
        countTxRateLimited(`origin_${originBudget}`)
        recordVerdict("txs", "ignore")
        return { result: "ignore" }
    }
    let unavailable = false
    const signed = await verifyValidityDataSignature(validityData, () => {
        unavailable = true
    })
    if (unavailable) {
        log.debug(`[GOSSIP] tx ignore: signature check unavailable for ${publisher}`)
        recordVerdict("txs", "ignore")
        return { result: "ignore" }
    }
    if (!signed) {
        log.debug(`[GOSSIP] tx reject: bad envelope signature from ${publisher}`)
        recordVerdict("txs", "reject")
        return { result: "reject" }
    }
    const charged = txRateLimiter.admit(publisher, data.length)
    if (charged !== "ok") {
        log.debug(`[GOSSIP] tx ignore: ${charged} for publisher ${publisher}`)
        countTxRateLimited(charged)
        recordVerdict("txs", "ignore")
        return { result: "ignore" }
    }
    rememberTxEnvelope(validityData.signature.data)
    recordVerdict("txs", "accept")
    return { result: "accept", validityData }
}
