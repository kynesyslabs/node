import { getPublicKeyAsync, signAsync } from "@noble/ed25519"
import type { RPCResponse } from "@kynesyslabs/demosdk/types"
import { createHash } from "node:crypto"
import Chain from "src/libs/blockchain/chain"
import { jcsCanonicalize } from "src/libs/crypto/jcs"
import log from "src/utilities/logger"
import { getSharedState } from "src/utilities/sharedState"
import { EnrollmentRegistryMissing, enrollmentSnapshot, readEnrollmentProfile } from "./enrollmentRegistry"
import { answer, refusal } from "./finalityShared"

const DOMAIN = "dacs-enrollment-answer/v1\n"
const MAX_BYTES = 1024 * 1024
const MAX_ENTRIES = 16
const HEX64 = /^[0-9a-f]{64}$/

// Public key of the committed TEST-ONLY-ed25519.json fixture.
const TEST_PUBLIC_KEY = "_ECeCjV3jseKvQXX1Wdz-mVanIPj9bypqEGk-RYuNvE"

// DACS SDK wire/profile.ts, TP1_APPROVED_IDENTITY_RECORD and TESTNET_PROFILE_TP1.
const PROFILE = {
    id: "dacs-testnet-tp1",
    revision: "TP-1",
    base: "d45c0a292006b2fd2e40d2dbe0cd7ed518ad0f20",
    chainIdentity: "d59b54c2f70305e03d3a7e4d469f38295ffe4e4a62cb59b9f887057d0e5ca4bc",
    pinVersion: "dacs-demos-testnet-identity/2026-10-21",
}
const MODULES = {
    CORE: "0.3",
    "DACS-1": "0.7",
    "DACS-2": "0.6",
    "DACS-3": "0.5",
    "DACS-4": "0.8",
    "DACS-5": "0.5",
}

interface ListingPin {
    listingId: string
    version: number
    contentHash: string
}

interface EnrollmentRequest {
    sellerClaim: string
    participantClaim: string
    listingPin: ListingPin
    nonce: string
}

function closed(value: unknown, keys: string[]): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value) &&
        Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key))
}

// Exact matching must agree with the NFC values in the signed bytes.
// Reject alternate spellings and unpaired surrogates before selecting rows.
function nonempty(value: unknown): value is string {
    return typeof value === "string" && value.length > 0 &&
        !/[\ud800-\udfff]/u.test(value) && value === value.normalize("NFC")
}

function hex64(value: unknown): value is string {
    return typeof value === "string" && HEX64.test(value)
}

function validPin(pin: unknown): pin is ListingPin {
    return closed(pin, ["listingId", "version", "contentHash"]) &&
        nonempty(pin.listingId) && pin.listingId.length <= 256 &&
        typeof pin.version === "number" && Number.isSafeInteger(pin.version) && pin.version > 0 &&
        hex64(pin.contentHash)
}

function parseRequest(data: unknown): EnrollmentRequest | null {
    if (!closed(data, ["version", "sellerClaim", "participantClaim", "listingPin", "nonce"])) return null
    const { version, sellerClaim, participantClaim, listingPin, nonce } = data
    if (version !== 1 || !nonempty(sellerClaim) || !nonempty(participantClaim) ||
        !validPin(listingPin) || !hex64(nonce)) return null
    if (Buffer.byteLength(JSON.stringify(data)) > MAX_BYTES) return null
    return { sellerClaim, participantClaim, listingPin: { ...listingPin }, nonce }
}

function matches(value: unknown, expected: Record<string, string>) {
    return closed(value, Object.keys(expected)) &&
        Object.entries(expected).every(([key, text]) => value[key] === text)
}

// Pin the first load (including failure) across concurrent requests. The
// SDK's rig mode changes only the genesis and pin, never the protocol tuple.
let profilePromise: Promise<typeof PROFILE | null> | undefined

async function loadProfile(): Promise<typeof PROFILE | null> {
    const path = process.env.DACS_ENROLLMENT_PROFILE_FILE
    if (!path) return PROFILE
    const value = await readEnrollmentProfile(path).catch(() => null)
    if (!closed(value, Object.keys(PROFILE)) || value.id !== PROFILE.id ||
        value.revision !== PROFILE.revision || value.base !== PROFILE.base ||
        !hex64(value.chainIdentity) || !nonempty(value.pinVersion)) return null
    const { chainIdentity, pinVersion } = value
    if (chainIdentity === PROFILE.chainIdentity
        ? pinVersion !== PROFILE.pinVersion
        : !/^rig\/[0-9a-f]{64}$/.test(pinVersion)) return null

    const profile = { ...PROFILE, chainIdentity, pinVersion }
    const hash = createHash("sha256").update(jcsCanonicalize(profile)).digest("hex")
    log.info(`[getParticipantEnrollmentProof] profile sha256=${hash}`)
    return profile
}

function matchingEntries(rows: unknown[], request: EnrollmentRequest, profile: typeof PROFILE) {
    const entries = []
    for (const row of rows) {
        if (!closed(row, ["sellerClaim", "listingPin", "entry"]) ||
            !nonempty(row.sellerClaim) || !validPin(row.listingPin)) throw new Error("Invalid registry key")
        const { entry, listingPin } = row
        if (!closed(entry, ["claim", "profile", "modules", "evidence", "revoked"]) ||
            !nonempty(entry.claim) || !nonempty(entry.evidence) || typeof entry.revoked !== "boolean" ||
            !matches(entry.profile, profile) || !matches(entry.modules, MODULES)) {
            throw new Error("Invalid enrollment entry")
        }
        if (row.sellerClaim === request.sellerClaim && entry.claim === request.participantClaim &&
            listingPin.listingId === request.listingPin.listingId &&
            listingPin.version === request.listingPin.version &&
            listingPin.contentHash === request.listingPin.contentHash) {
            entries.push(entry)
        }
    }
    return entries
}

export function enrollmentSigningBytes(unsigned: unknown): Buffer {
    return Buffer.from(DOMAIN + jcsCanonicalize(unsigned), "utf8")
}

function unavailable(reason: string): RPCResponse {
    // Log only a fixed code, never the seed, file path or exception.
    log.warning(`[getParticipantEnrollmentProof] ${reason}`)
    return refusal(503, reason)
}

export default async function getParticipantEnrollmentProof(data: unknown): Promise<RPCResponse> {
    const request = parseRequest(data)
    if (!request) return refusal(400, "invalid_enrollment_request")

    const key = process.env.DACS_ENROLLMENT_ATTESTATION_KEY
    if (!key) return unavailable("enrollment_attestation_key_not_configured")
    if (!/^[0-9a-fA-F]{64}$/.test(key)) return unavailable("invalid_enrollment_attestation_key")

    try {
        const seed = Buffer.from(key, "hex")
        const publicKey = Buffer.from(await getPublicKeyAsync(seed))
        if (publicKey.toString("base64url") === TEST_PUBLIC_KEY) {
            return unavailable("enrollment_attestation_test_key")
        }
        const identity = getSharedState.keypair?.publicKey
        if (!(identity instanceof Uint8Array)) return unavailable("enrollment_identity_unavailable")
        if (publicKey.equals(identity)) return unavailable("enrollment_attestation_identity_key")

        const profile = await (profilePromise ??= loadProfile())
        if (!profile) return unavailable("enrollment_profile_unavailable")
        const chainIdentity = getSharedState.genesisBlockHash
        if (!chainIdentity || chainIdentity !== profile.chainIdentity ||
            (await Chain.getGenesisBlockHash().catch(() => null)) !== chainIdentity) {
            return unavailable("enrollment_chain_unavailable")
        }
        const { block, rows } = await enrollmentSnapshot(process.env.DACS_ENROLLMENT_REGISTRY_FILE)
        const height = block?.number
        const blockHash = block?.hash
        if (!Number.isSafeInteger(height) || height < 0 || Object.is(height, -0) || !hex64(blockHash) ||
            (height === 0 && blockHash !== chainIdentity)) return unavailable("enrollment_block_unavailable")

        const entries = matchingEntries(rows, request, profile)
        if (entries.length > MAX_ENTRIES) return unavailable("enrollment_answer_too_large")
        const unsigned = { version: 1, request, chainIdentity, height, blockHash, complete: true, entries }
        const bytes = enrollmentSigningBytes(unsigned)
        // The SDK bounds both the signing input and the entire HTTP reply.
        const reply = answer({ ...unsigned, signature: "" })
        if (bytes.length > MAX_BYTES || Buffer.byteLength(JSON.stringify(reply)) + 86 > MAX_BYTES) {
            return unavailable("enrollment_answer_too_large")
        }
        const signature = await signAsync(bytes, seed)
        return answer({ ...unsigned, signature: Buffer.from(signature).toString("base64url") })
    } catch (error) {
        if (error instanceof EnrollmentRegistryMissing) return unavailable("enrollment_registry_missing")
        return unavailable("enrollment_unavailable")
    }
}
