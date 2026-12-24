import Chain from "src/libs/blockchain/chain"
import { signatureBytesOf } from "src/libs/blockchain/validation/signatureBytes"
import { countedSignatures } from "src/libs/blockchain/validation/verifyBlock"
import { getBoundCommittee } from "src/libs/consensus/v2/routines/getShard"
import {
    commitLockActive,
    isBlockHash,
    isRound,
    precommitMessage,
} from "src/libs/consensus/v2/commitLock/domain"
import { precommitBook } from "src/libs/consensus/v2/commitLock/votes"
import { checkOwnSignature } from "src/libs/identity/foreignSignature"
import { parseBoundedJson } from "src/libs/network/boundedJson"
import { isForkActive } from "@/forks/forkGates"
import { getSharedState } from "@/utilities/sharedState"
import log from "src/utilities/logger"

import { knownOriginOf } from "./knownOrigins"
import { recordVerdict } from "./metrics"
import { TxRateLimiter } from "./rateLimit"
import {
    PRECOMMIT_MAX_DEPTH,
    PRECOMMIT_MAX_JSON_OVERHEAD,
    PRECOMMIT_SIGNATURE_MAX_LENGTH,
    PRECOMMIT_SIGNER_MAX_LENGTH,
    PRECOMMITS_MAX_BYTES,
    PRECOMMITS_ORIGIN_BURST,
    PRECOMMITS_ORIGIN_RATE_PER_SEC,
    PRECOMMITS_UNVERIFIED_BURST,
    PRECOMMITS_UNVERIFIED_RATE_PER_SEC,
} from "./topics"
import type { GossipVerdict } from "./validators"

/** One committee member's precommit for a committed block. */
export interface PrecommitRecord {
    height: number
    round: number
    hash: string
    signer: string
    signature: string
}

/** Blocks behind the tip whose precommits are still taken in. */
export const PRECOMMIT_HEIGHT_WINDOW = 2
const PENDING_MAX = 256
/** Precommits one signer can have held at a time. */
const PENDING_MAX_PER_SIGNER = 4
const ACCEPTED_PRECOMMITS_MAX = 4096
const IN_FLIGHT_PRECOMMITS_MAX = 128
const CACHE_MAX = 8

type CachedCertificate = { hash: string; round: number | undefined; signatures: Record<string, string> }
type CachedCommittee = { headHash: string | undefined; committee: string[] }

// Verified precommits for the block after our tip, by height, round, hash and signer.
const pending = new Map<string, PrecommitRecord>()
// Logical keys already accepted on gossip, mapped to their height for window pruning.
const acceptedPrecommits = new Map<string, number>()
// Precommits currently being validated, keyed by logical key plus signature.
const inFlightPrecommits = new Set<string>()
const certificateCache = new Map<number, CachedCertificate>()
const committeeCache = new Map<number, CachedCommittee>()

function precommitsLimiter(ratePerSec: number, burst: number): TxRateLimiter {
    return new TxRateLimiter({
        publisherMessages: { ratePerSec: PRECOMMITS_ORIGIN_RATE_PER_SEC, burst: PRECOMMITS_ORIGIN_BURST },
        publisherBytes: {
            ratePerSec: PRECOMMITS_ORIGIN_RATE_PER_SEC * PRECOMMITS_MAX_BYTES,
            burst: PRECOMMITS_ORIGIN_BURST * PRECOMMITS_MAX_BYTES,
        },
        globalMessages: { ratePerSec, burst },
    })
}

let knownOriginLimiter = precommitsLimiter(Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER)
let unknownOriginLimiter = precommitsLimiter(PRECOMMITS_UNVERIFIED_RATE_PER_SEC, PRECOMMITS_UNVERIFIED_BURST)

function rememberAccepted(key: string, height: number, head: number): void {
    const floor = head - PRECOMMIT_HEIGHT_WINDOW
    for (const [entryKey, entryHeight] of acceptedPrecommits) {
        if (entryHeight < floor) acceptedPrecommits.delete(entryKey)
    }
    acceptedPrecommits.delete(key)
    acceptedPrecommits.set(key, height)
    while (acceptedPrecommits.size > ACCEPTED_PRECOMMITS_MAX) {
        acceptedPrecommits.delete(acceptedPrecommits.keys().next().value)
    }
}

async function blockCertificate(height: number): Promise<CachedCertificate | null> {
    const cached = certificateCache.get(height)
    if (cached) {
        certificateCache.delete(height)
        certificateCache.set(height, cached)
        return cached
    }
    const stored = await Chain.getBlockCertificate(height)
    if (!stored) return null
    const entry: CachedCertificate = {
        hash: stored.hash,
        round: isRound(stored.validation_data?.round) ? stored.validation_data.round : undefined,
        signatures: { ...(stored.validation_data?.signatures ?? {}) },
    }
    certificateCache.set(height, entry)
    if (certificateCache.size > CACHE_MAX) certificateCache.delete(certificateCache.keys().next().value)
    return entry
}

function cacheStoredSignature(height: number, hash: string, signer: string, signature: string): void {
    const cached = certificateCache.get(height)
    if (cached && cached.hash === hash) cached.signatures[signer] = signature
}

async function boundCommittee(parentNumber: number): Promise<string[]> {
    const tipHash =
        parentNumber === getSharedState.lastBlockNumber &&
        typeof getSharedState.lastBlockHash === "string" &&
        getSharedState.lastBlockHash.length > 0
            ? getSharedState.lastBlockHash
            : undefined
    const cached = committeeCache.get(parentNumber)
    if (cached && (tipHash === undefined || cached.headHash === tipHash)) {
        committeeCache.delete(parentNumber)
        committeeCache.set(parentNumber, cached)
        return cached.committee
    }
    const committee = await getBoundCommittee(parentNumber)
    committeeCache.set(parentNumber, { headHash: tipHash, committee })
    if (committeeCache.size > CACHE_MAX) committeeCache.delete(committeeCache.keys().next().value)
    return committee
}

export function isPrecommitRecordShape(value: unknown): value is PrecommitRecord {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return false
    const r = value as Record<string, unknown>
    if (Object.keys(r).length !== 5) return false
    return (
        Object.hasOwn(r, "height") && Number.isSafeInteger(r.height) && (r.height as number) >= 1 &&
        Object.hasOwn(r, "round") && isRound(r.round) &&
        Object.hasOwn(r, "hash") && isBlockHash(r.hash) &&
        Object.hasOwn(r, "signer") && typeof r.signer === "string" && r.signer.length > 0 && r.signer.length <= PRECOMMIT_SIGNER_MAX_LENGTH &&
        Object.hasOwn(r, "signature") && typeof r.signature === "string" && r.signature.length > 0 && r.signature.length <= PRECOMMIT_SIGNATURE_MAX_LENGTH
    )
}

function verdict(result: GossipVerdict, why?: string): { result: GossipVerdict } {
    if (why) log.debug(`[GOSSIP] precommit ${result}: ${why}`)
    recordVerdict("precommits", result)
    return { result }
}

/**
 * Gate for gossiped precommits: size, shape, a height near our tip, a
 * signer in that height's committee and a signature that verifies. A
 * verified signature is added to the stored block if missing, or held until
 * the block lands, and accepted so it is relayed.
 */
export async function validatePrecommitMessage(
    data: Uint8Array,
    origin = "",
): Promise<{ result: GossipVerdict }> {
    if (data.length > PRECOMMITS_MAX_BYTES) {
        return verdict("reject", `oversized (${data.length} bytes)`)
    }
    let record: unknown
    try {
        record = parseBoundedJson<unknown>(new TextDecoder().decode(data), {
            maxDepth: PRECOMMIT_MAX_DEPTH,
            maxContainers: 1,
        })
    } catch {
        return verdict("reject", "payload is not bounded JSON")
    }
    if (!isPrecommitRecordShape(record)) {
        return verdict("reject", "malformed record shape")
    }
    if (
        data.length >
        Buffer.byteLength(JSON.stringify(record)) + PRECOMMIT_MAX_JSON_OVERHEAD
    ) {
        return verdict("reject", "excess payload padding")
    }
    const { height, round, hash, signer, signature } = record
    const algorithm = getSharedState.signingAlgorithm
    if (
        typeof algorithm === "string" &&
        signatureBytesOf(algorithm, signature) === null
    ) {
        return verdict("reject", "malformed signature for signing algorithm")
    }

    const head = getSharedState.lastBlockNumber
    if (height > head + 1 || height < head - PRECOMMIT_HEIGHT_WINDOW) {
        return verdict("ignore", `${height} outside window around head ${head}`)
    }
    if (!commitLockActive(height)) {
        return verdict("ignore", `commitLock is not active at ${height}`)
    }
    const key = `${height}:${round}:${hash}:${signer}`
    const inFlightKey = `${key}:${signature}`
    if (
        acceptedPrecommits.has(key) ||
        pending.has(key) ||
        inFlightPrecommits.has(inFlightKey) ||
        inFlightPrecommits.size >= IN_FLIGHT_PRECOMMITS_MAX
    ) {
        return verdict("ignore")
    }

    const known = origin !== "" && knownOriginOf(signer) === origin
    const budget = (known ? knownOriginLimiter : unknownOriginLimiter).admit(
        origin || "unknown",
        data.length,
    )
    if (budget !== "ok") {
        return verdict("ignore", `origin_${budget} for origin ${origin || "unknown"}`)
    }

    inFlightPrecommits.add(inFlightKey)
    try {
        return await admitPrecommit(record, key, head)
    } finally {
        inFlightPrecommits.delete(inFlightKey)
    }
}

async function admitPrecommit(
    record: PrecommitRecord,
    key: string,
    head: number,
): Promise<{ result: GossipVerdict }> {
    const { height, round, hash, signer, signature } = record
    let committee: string[]
    try {
        committee = await boundCommittee(height - 1)
    } catch (e) {
        return verdict(
            "ignore",
            `no committee for ${height}: ${e instanceof Error ? e.message : String(e)}`,
        )
    }
    if (!committee.includes(signer)) {
        return verdict("reject", `${signer} is not in the committee of ${height}`)
    }

    const stored = height <= head ? await blockCertificate(height) : null
    if (height <= head) {
        if (!stored || stored.hash !== hash || stored.round !== round) {
            return verdict("ignore", `not our block ${height}`)
        }
    }
    const held = stored?.signatures[signer]
    if (held !== undefined && held !== signature) {
        return verdict("ignore", `another signature from ${signer} on block ${height}`)
    }

    const unverified: string[] = []
    const counted = await countedSignatures(
        precommitMessage(height, round, hash),
        { [signer]: signature },
        new Set([signer]),
        isForkActive("canonicalSigners", height),
        unverified,
    )
    if (unverified.length > 0) {
        return verdict("ignore", `signature check unavailable for ${signer}`)
    }
    if (counted.size === 0) {
        return verdict("reject", `bad signature from ${signer}`)
    }
    // Our key signing a block this process never signed means a second copy
    // of the key; the check stops our signing, and the signature goes nowhere.
    const ownKey = getSharedState.publicKeyHex
    if (typeof ownKey === "string" && signer.toLowerCase() === ownKey.toLowerCase()) {
        const own = checkOwnSignature({ number: height, hash, timestamp: round })
        if (own.kind !== "ours") {
            return verdict("ignore", `our key signed block ${height} outside this process`)
        }
    }

    if (acceptedPrecommits.has(key) || pending.has(key)) {
        return verdict("ignore")
    }

    if (stored) {
        if (
            held === undefined &&
            (await Chain.addBlockSignature(height, hash, signer, signature))
        ) {
            cacheStoredSignature(height, hash, signer, signature)
            log.info(`[GOSSIP] added ${signer}'s precommit to block ${height}`)
        }
        rememberAccepted(key, height, head)
        return verdict("accept")
    }

    if (pending.size >= PENDING_MAX) return verdict("ignore", "pending set is full")
    let heldForSigner = 0
    for (const r of pending.values()) if (r.signer === signer) heldForSigner++
    if (heldForSigner >= PENDING_MAX_PER_SIGNER) {
        return verdict("ignore", `${signer} has too many precommits held`)
    }
    pending.set(key, record)
    rememberAccepted(key, height, head)
    // The block can have landed while the signature was being checked.
    if (getSharedState.lastBlockNumber >= height) await storePending(height)
    return verdict("accept")
}

/** Moves the held precommits for block `height` into it and drops older ones. */
async function storePending(height: number): Promise<void> {
    const due = [...pending].filter(([, r]) => r.height <= height)
    if (due.length === 0) return
    for (const [key] of due) pending.delete(key)
    const stored = await blockCertificate(height)
    if (!stored) return
    for (const [, r] of due) {
        if (
            r.height !== height ||
            r.hash !== stored.hash ||
            r.round !== stored.round
        ) {
            continue
        }
        if (await Chain.addBlockSignature(height, r.hash, r.signer, r.signature)) {
            cacheStoredSignature(height, r.hash, r.signer, r.signature)
            log.info(`[GOSSIP] added ${r.signer}'s precommit to block ${height}`)
        }
    }
}

interface StoredBlock {
    number: number
    hash: string
    validation_data?: { signatures?: Record<string, unknown>; round?: unknown } | null
}

/** Our precommit for `block` from the vote book, if we cast one. */
export function ownPrecommit(block: StoredBlock): string | undefined {
    const round = block.validation_data?.round
    if (!commitLockActive(block.number) || !isRound(round)) return undefined
    return precommitBook.precommitsFor(block.number, round, block.hash)[
        getSharedState.publicKeyHex
    ]
}

/**
 * Called once a block is stored: adds the precommits held for it, then
 * publishes our own precommit `signature` for it, adding it to our copy if
 * missing.
 */
export async function onBlockStored(block: StoredBlock, signature?: string): Promise<void> {
    try {
        await shareBlockPrecommits(block, signature ?? ownPrecommit(block))
    } catch (e) {
        log.warning(
            `[GOSSIP] precommits of block ${block.number} not shared: ${e instanceof Error ? e.message : String(e)}`,
        )
    }
}

async function shareBlockPrecommits(
    block: StoredBlock,
    signature: string | undefined,
): Promise<void> {
    certificateCache.delete(block.number)
    committeeCache.delete(block.number)
    await storePending(block.number)

    const round = block.validation_data?.round
    if (signature === undefined || !isRound(round)) return
    const signer = getSharedState.publicKeyHex
    if (block.validation_data?.signatures?.[signer] === undefined) {
        if (await Chain.addBlockSignature(block.number, block.hash, signer, signature)) {
            cacheStoredSignature(block.number, block.hash, signer, signature)
        }
    }
    const { GossipManager } = await import("./GossipManager")
    if (!GossipManager.isEnabled()) return
    await GossipManager.getInstance().publishPrecommit({
        height: block.number,
        round,
        hash: block.hash,
        signer,
        signature,
    })
}

// eslint-disable-next-line @typescript-eslint/naming-convention
export function __resetPrecommitGossip(): void {
    pending.clear()
    acceptedPrecommits.clear()
    inFlightPrecommits.clear()
    certificateCache.clear()
    committeeCache.clear()
    knownOriginLimiter = precommitsLimiter(Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER)
    unknownOriginLimiter = precommitsLimiter(PRECOMMITS_UNVERIFIED_RATE_PER_SEC, PRECOMMITS_UNVERIFIED_BURST)
}
