/* LICENSE

© 2026 by KyneSys Labs, licensed under CC BY-NC-ND 4.0

Full license text: https://creativecommons.org/licenses/by-nc-nd/4.0/legalcode
Human readable license: https://creativecommons.org/licenses/by-nc-nd/4.0/

KyneSys Labs: https://www.kynesys.xyz/

*/

/**
 * The shape of a transaction's signed body that the rules reading it assume
 * (`txShapeBinding`). Each rule is a pure function of the body, so admission
 * and every validator applying a block judge it alike.
 */

import { CLIENT_TX_TYPES } from "./txTypes"
import { nestsDeeperThan } from "./postgresStorable"
import { groth16ProofProblem } from "@/features/zk/proof/groth16Shape"
import { pqcAssignPayloadsRefusal } from "@/libs/identity/pqcBounds"
import {
    calculateDataSize,
    STORAGE_PROGRAM_MAX_JSON_DEPTH,
    STORAGE_PROGRAM_MAX_SIZE_BYTES,
    storageCountRefusal,
} from "@/libs/blockchain/gcr/gcr_routines/GCRStorageProgramRoutines"

type TxView = { content?: unknown }

/** The `context` each identity `method` stores its record under. */
export const IDENTITY_METHOD_CONTEXT: ReadonlyMap<string, string> = new Map([
    ["xm_identity_assign", "xm"],
    ["xm_identity_remove", "xm"],
    ["web2_identity_assign", "web2"],
    ["web2_identity_remove", "web2"],
    ["pqc_identity_assign", "pqc"],
    ["pqc_identity_remove", "pqc"],
    ["ud_identity_assign", "ud"],
    ["ud_identity_remove", "ud"],
    ["nomis_identity_assign", "nomis"],
    ["nomis_identity_remove", "nomis"],
    ["humanpassport_identity_assign", "humanpassport"],
    ["humanpassport_identity_remove", "humanpassport"],
    ["ethos_identity_assign", "ethos"],
    ["ethos_identity_remove", "ethos"],
    ["tlsn_identity_assign", "tlsn"],
    ["tlsn_identity_remove", "tlsn"],
    ["zk_commitmentadd", "zk"],
    ["zk_attestationadd", "zk"],
])

/** The keys an identity transaction's payload carries (the SDK's builders). */
const IDENTITY_ENVELOPE_KEYS: ReadonlySet<string> = new Set(["context", "method", "payload"])

/** Whether a removal's payload names nothing: absent, empty, or an empty list or object. */
function isEmptyRemoval(value: unknown): boolean {
    if (value === null || value === undefined || value === "") return true
    if (Array.isArray(value)) return value.length === 0
    if (isPlainObject(value)) return Object.keys(value).length === 0
    return false
}

/** Longest d402 memo: the SDK's is `resourceId:<id> - <description>`. */
export const D402_MEMO_MAX = 1024

const D402_KEYS: ReadonlySet<string> = new Set(["to", "amount", "memo"])
const EMPTY_PAYLOAD_SEAT_TYPES: ReadonlySet<string> = new Set([
    "validatorUnstake",
    "validatorExit",
])
const ACCOUNT = /^0x[0-9a-f]{64}$/
/** Longest validator `connectionUrl`: a host name (253) and a port fit with room for the scheme. */
export const VALIDATOR_CONNECTION_URL_MAX = 300
/** Longest Solana field a stake or challenge carries: a base58 signature is at most 88 characters. */
const SOLANA_FIELD_MAX = 128
/** Longest decimal stake amount: far past any supply, in OS units. */
const STAKE_AMOUNT_MAX = 40
const STAKE_KEYS: ReadonlySet<string> = new Set(["amount", "connectionUrl", "nft"])
const NFT_KEYS: ReadonlySet<string> = new Set(["mint", "owner", "proofTx"])
const CHALLENGE_KEYS: ReadonlySet<string> = new Set(["validator", "evidenceTx", "proofTx"])
/** A positive OS amount a transaction row holds: at most 38 digits. */
const OS_DIGITS = /^[1-9]\d{0,37}$/

function contentOf(tx: TxView): Record<string, unknown> | null {
    const content = tx.content
    return content !== null && typeof content === "object"
        ? (content as Record<string, unknown>)
        : null
}

function payloadOf(content: Record<string, unknown>): unknown {
    const data = content.data
    return Array.isArray(data) ? data[1] : undefined
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return false
    const proto = Object.getPrototypeOf(value)
    return proto === Object.prototype || proto === null
}

/**
 * Why an identity transaction's `context` is not the one its `method` names,
 * or null; null for every other type. The proof is verified by method and
 * the record stored by context, so the two must name one kind of identity.
 * A points award is an identity transaction with no proof, verified by its
 * own rule (`verifyAwardPoints`).
 */
export function identityContextRefusal(tx: TxView): string | null {
    const content = contentOf(tx)
    if (content?.type !== "identity") return null
    if (Array.isArray(content.data) && content.data[0] === "awardPoints") return null
    if (!Array.isArray(content.data) || content.data.length !== 2 || content.data[0] !== "identity") {
        return 'identity data must be ["identity", payload]'
    }
    const payload = payloadOf(content)
    if (!isPlainObject(payload)) return "identity payload must be an object"
    const extra = unknownKey(payload, IDENTITY_ENVELOPE_KEYS)
    if (extra !== null) return `identity payload carries an unknown field ${JSON.stringify(extra)}`
    const { method, context } = payload
    if (typeof method === "string" && method.endsWith("_remove") && isEmptyRemoval(payload.payload)) {
        return `${method} names no identity to remove`
    }
    const expected = typeof method === "string" ? IDENTITY_METHOD_CONTEXT.get(method) : undefined
    if (expected === undefined) {
        return `identity method ${JSON.stringify(method ?? null)} is not accepted`
    }
    if (context !== expected) {
        return `identity method ${method} stores under context "${expected}", not ${JSON.stringify(context ?? null)}`
    }
    return null
}

/**
 * Why a d402 payment's payload is not `{ to, amount, memo? }` as the edits
 * read it, or null; null for every other type. `amount` is a positive whole
 * number (DEM) or a positive OS digit string: a fractional or exponent-form
 * number converts differently across SDK releases, and validators convert it
 * when they regenerate the edits.
 */
export function d402PayloadRefusal(tx: TxView): string | null {
    const content = contentOf(tx)
    if (content?.type !== "d402_payment") return null
    const payload = payloadOf(content)
    if (!isPlainObject(payload)) return "d402 payload must be an object"
    for (const key of Object.keys(payload)) {
        if (!D402_KEYS.has(key)) return `d402 payload carries an unknown field ${JSON.stringify(key)}`
    }
    const { to, amount, memo } = payload
    if (typeof to !== "string" || !ACCOUNT.test(to)) {
        return "d402 payload to must be a lower-case 0x address of 64 hex digits"
    }
    const wholeDem = typeof amount === "number" && Number.isSafeInteger(amount) && amount > 0
    const osDigits = typeof amount === "string" && OS_DIGITS.test(amount)
    if (!wholeDem && !osDigits) {
        return "d402 payload amount must be a positive whole number or a positive digit string of at most 38 digits"
    }
    if (memo !== undefined && (typeof memo !== "string" || memo.length > D402_MEMO_MAX)) {
        return `d402 payload memo must be a string of at most ${D402_MEMO_MAX} characters`
    }
    return null
}

/**
 * Why a client transaction's body lacks a field in the form it is stored and
 * served in, or null. A body without `amount`, or with an object `to`, hashed
 * one way when signed and was stored another; a nonce that is not a number
 * has no place in the block order.
 */
export function bodyFieldsRefusal(tx: TxView): string | null {
    const content = contentOf(tx)
    if (content === null) return "transaction content must be an object"
    if (typeof content.type !== "string" || !CLIENT_TX_TYPES.has(content.type)) return null
    if (typeof content.to !== "string") return "content.to must be a string"
    if (typeof content.from !== "string") return "content.from must be a string"
    if (!Object.hasOwn(content, "amount")) return "content.amount must be present"
    const nonce = content.nonce
    if (typeof nonce !== "number" || !Number.isSafeInteger(nonce) || nonce < 0) {
        return "content.nonce must be a non-negative safe integer"
    }
    return null
}

/**
 * Why a storage program payload cannot be stored as sent, or null; null for
 * every other type. Every stored value has a leaf in the storage state root,
 * so data of any encoding, metadata and a granular value nest at most
 * STORAGE_PROGRAM_MAX_JSON_DEPTH deep and hold at most
 * STORAGE_PROGRAM_MAX_OBJECT_MEMBERS object members and
 * STORAGE_PROGRAM_MAX_JSON_VALUES values; binary data is a string;
 * metadata is an object; data and metadata together fit the size cap.
 */
export function storagePayloadRefusal(tx: TxView): string | null {
    const content = contentOf(tx)
    if (content?.type !== "storageProgram") return null
    const payload = payloadOf(content)
    if (!isPlainObject(payload)) return "storage program payload must be an object"
    const { data, metadata, value } = payload
    const encoding = payload.encoding ?? "json"
    if (encoding !== "json" && encoding !== "binary") {
        return "storage program encoding must be json or binary"
    }
    const present = (v: unknown) => v !== undefined && v !== null
    if (encoding === "binary" && present(data) && typeof data !== "string") {
        return "binary storage data must be a base64 string"
    }
    const max = STORAGE_PROGRAM_MAX_JSON_DEPTH
    if (nestsDeeperThan(data, max)) return `storage data nests deeper than ${max} levels`
    if (nestsDeeperThan(value, max)) return `storage value nests deeper than ${max} levels`
    const counts = storageCountRefusal(data, "storage data") ?? storageCountRefusal(value, "storage value")
    if (counts) return counts
    if (!present(metadata)) return null
    if (!isPlainObject(metadata)) return "storage program metadata must be an object"
    if (nestsDeeperThan(metadata, max)) return `storage metadata nests deeper than ${max} levels`
    const metadataCounts = storageCountRefusal(metadata, "storage metadata")
    if (metadataCounts) return metadataCounts
    const dataBytes = present(data)
        ? calculateDataSize(data as Record<string, unknown> | string, encoding)
        : 0
    const bytes = dataBytes + Buffer.byteLength(JSON.stringify(metadata), "utf8")
    if (bytes > STORAGE_PROGRAM_MAX_SIZE_BYTES) {
        return `storage data and metadata take ${bytes} bytes, more than ${STORAGE_PROGRAM_MAX_SIZE_BYTES}`
    }
    return null
}

/**
 * Why a ZK attestation's proof is not a canonical Groth16 proof, or null;
 * null for every other transaction. Apply hands the proof to a library that
 * reads every digit string into a BigInt first, so its shape is judged here,
 * before any block applies it.
 */
export function zkAttestationProofRefusal(tx: TxView): string | null {
    const content = contentOf(tx)
    if (content?.type !== "identity") return null
    const payload = payloadOf(content)
    if (!isPlainObject(payload) || payload.method !== "zk_attestationadd") return null
    const attestations = payload.payload
    if (!Array.isArray(attestations)) return "zk attestation payload must be an array"
    for (const attestation of attestations) {
        const problem = groth16ProofProblem(isPlainObject(attestation) ? attestation.proof : undefined)
        if (problem) return `zk attestation ${problem}`
    }
    return null
}

/**
 * Why a `validatorUnstake` or `validatorExit` transaction's `data` is not
 * `[type, {}]`, or null; null for every other type. Neither carries payload
 * fields.
 */
export function validatorUnstakeExitPayloadRefusal(tx: TxView): string | null {
    const content = contentOf(tx)
    const type = content?.type
    if (typeof type !== "string" || !EMPTY_PAYLOAD_SEAT_TYPES.has(type)) return null
    const data = content!.data
    if (!Array.isArray(data) || data.length !== 2 || data[0] !== type) {
        return `${type} data must be [${JSON.stringify(type)}, {}]`
    }
    const payload = data[1]
    if (!isPlainObject(payload)) return `${type} payload must be an object`
    const keys = Object.keys(payload)
    if (keys.length > 0) {
        return `${type} payload carries an unknown field ${JSON.stringify(keys[0])}`
    }
    return null
}

function isPresent(value: unknown): boolean {
    return value !== undefined && value !== null
}

function boundedString(value: unknown, max: number): boolean {
    return typeof value === "string" && value.length > 0 && value.length <= max
}

function unknownKey(value: Record<string, unknown>, allowed: ReadonlySet<string>): string | null {
    return Object.keys(value).find(key => !allowed.has(key)) ?? null
}

/**
 * Why a `validatorStake` or `validatorChallenge` transaction's `data` is not
 * `[type, payload]` with only the fields that type reads, each a bounded
 * string, or null; null for every other type. A stake's `connectionUrl` is
 * stored for the validator and served to every reader of the validator list.
 */
export function validatorStakeChallengePayloadRefusal(tx: TxView): string | null {
    const content = contentOf(tx)
    const type = content?.type
    if (type !== "validatorStake" && type !== "validatorChallenge") return null
    const data = content!.data
    if (!Array.isArray(data) || data.length !== 2 || data[0] !== type) {
        return `${type} data must be [${JSON.stringify(type)}, payload]`
    }
    const payload = data[1]
    if (!isPlainObject(payload)) return `${type} payload must be an object`
    if (type === "validatorChallenge") {
        const extra = unknownKey(payload, CHALLENGE_KEYS)
        if (extra !== null) return `validatorChallenge payload carries an unknown field ${JSON.stringify(extra)}`
        if (typeof payload.validator !== "string" || !ACCOUNT.test(payload.validator)) {
            return "validatorChallenge validator must be a lowercase 0x-prefixed 32-byte address"
        }
        for (const field of ["evidenceTx", "proofTx"] as const) {
            if (!boundedString(payload[field], SOLANA_FIELD_MAX)) {
                return `validatorChallenge ${field} must be a string of 1 to ${SOLANA_FIELD_MAX} characters`
            }
        }
        return null
    }
    const extra = unknownKey(payload, STAKE_KEYS)
    if (extra !== null) return `validatorStake payload carries an unknown field ${JSON.stringify(extra)}`
    if (!boundedString(payload.amount, STAKE_AMOUNT_MAX)) {
        return `validatorStake amount must be a string of 1 to ${STAKE_AMOUNT_MAX} characters`
    }
    if (isPresent(payload.connectionUrl) && (
        typeof payload.connectionUrl !== "string" ||
        Buffer.byteLength(payload.connectionUrl, "utf8") > VALIDATOR_CONNECTION_URL_MAX
    )) {
        return `validatorStake connectionUrl must be a string of at most ${VALIDATOR_CONNECTION_URL_MAX} bytes`
    }
    if (isPresent(payload.nft)) {
        const nft = payload.nft
        if (!isPlainObject(nft)) return "validatorStake nft must be an object"
        const nftExtra = unknownKey(nft, NFT_KEYS)
        if (nftExtra !== null) return `validatorStake nft carries an unknown field ${JSON.stringify(nftExtra)}`
        for (const field of NFT_KEYS) {
            if (!boundedString(nft[field], SOLANA_FIELD_MAX)) {
                return `validatorStake nft.${field} must be a string of 1 to ${SOLANA_FIELD_MAX} characters`
            }
        }
    }
    return null
}

/** Checks a `pqc_identity_assign` payload against the PQC algorithm, field, and entry count bounds. */
export function pqcAssignPayloadRefusal(tx: TxView): string | null {
    const content = contentOf(tx)
    if (content?.type !== "identity") return null
    const payload = payloadOf(content)
    if (!isPlainObject(payload) || payload.method !== "pqc_identity_assign") return null
    return pqcAssignPayloadsRefusal(payload.payload)
}

/** Why `tx` is refused under `txShapeBinding`, or null. */
export function txShapeRefusal(tx: TxView): string | null {
    return (
        bodyFieldsRefusal(tx) ??
        identityContextRefusal(tx) ??
        d402PayloadRefusal(tx) ??
        validatorUnstakeExitPayloadRefusal(tx) ??
        validatorStakeChallengePayloadRefusal(tx) ??
        storagePayloadRefusal(tx) ??
        zkAttestationProofRefusal(tx) ??
        pqcAssignPayloadRefusal(tx)
    )
}
