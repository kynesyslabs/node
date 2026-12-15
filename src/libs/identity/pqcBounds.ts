import { inheritedKeyRefusal } from "./bucketKeys"

/** Accepted PQC identity algorithm names. */
export const PQC_IDENTITY_ALGORITHMS: ReadonlySet<string> = new Set(["falcon", "ml-dsa"])

/** Maximum number of PQC identity entries in one assign transaction. */
export const PQC_IDENTITY_MAX_ENTRIES = 4

/** Maximum character length of a PQC identity address. */
export const PQC_IDENTITY_MAX_ADDRESS_CHARS = 4096

/** Maximum character length of a PQC identity signature. */
export const PQC_IDENTITY_MAX_SIGNATURE_CHARS = 256

/** Maximum number of stored PQC identities per algorithm on one account. */
export const PQC_IDENTITY_MAX_KEYS_PER_ALGORITHM = 16

/** Validates one PQC identity assign entry against the algorithm and field bounds. */
export function pqcAssignEntryRefusal(
    entry: unknown,
    options: { requireTimestamp?: boolean } = {},
): string | null {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
        return "pqc identity entry must be an object"
    }
    const { algorithm, address, signature, timestamp } = entry as Record<string, unknown>
    if (typeof algorithm !== "string" || algorithm.length === 0) {
        return "pqc identity algorithm must be a non-empty string"
    }
    const reserved = inheritedKeyRefusal({ algorithm })
    if (reserved) return reserved
    if (!PQC_IDENTITY_ALGORITHMS.has(algorithm)) {
        return `pqc identity algorithm ${JSON.stringify(algorithm)} is not accepted`
    }
    if (typeof address !== "string" || address.length === 0) {
        return "pqc identity address must be a non-empty string"
    }
    if (address.length > PQC_IDENTITY_MAX_ADDRESS_CHARS) {
        return `pqc identity address is longer than ${PQC_IDENTITY_MAX_ADDRESS_CHARS} characters`
    }
    if (typeof signature !== "string" || signature.length === 0) {
        return "pqc identity signature must be a non-empty string"
    }
    if (signature.length > PQC_IDENTITY_MAX_SIGNATURE_CHARS) {
        return `pqc identity signature is longer than ${PQC_IDENTITY_MAX_SIGNATURE_CHARS} characters`
    }
    if (options.requireTimestamp) {
        if (typeof timestamp !== "number" || !Number.isSafeInteger(timestamp) || timestamp <= 0) {
            return "pqc identity timestamp must be a positive safe integer"
        }
    } else if (
        timestamp !== undefined &&
        (typeof timestamp !== "number" || !Number.isSafeInteger(timestamp) || timestamp <= 0)
    ) {
        return "pqc identity timestamp must be a positive safe integer"
    }
    return null
}

/** Validates a `pqc_identity_assign` payload array against the entry count and field bounds. */
export function pqcAssignPayloadsRefusal(
    payloads: unknown,
    options: { requireTimestamp?: boolean } = {},
): string | null {
    if (!Array.isArray(payloads)) {
        return "pqc identity payload must be an array"
    }
    if (payloads.length === 0) {
        return "pqc identity payload must not be empty"
    }
    if (payloads.length > PQC_IDENTITY_MAX_ENTRIES) {
        return `pqc identity payload has ${payloads.length} entries, more than ${PQC_IDENTITY_MAX_ENTRIES}`
    }
    for (const entry of payloads) {
        const refusal = pqcAssignEntryRefusal(entry, options)
        if (refusal) return refusal
    }
    return null
}
