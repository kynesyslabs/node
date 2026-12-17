/**
 * Bounds on what one account's stored identities may grow to. An identity
 * link pays no gas, so without them one account could grow its row, which
 * every read of the account and every apply of a later link serialises,
 * without end. Honest accounts hold a few dozen links at most.
 */

/** Most identity entries (links of every kind together) one account may hold. */
export const IDENTITY_ACCOUNT_MAX_ENTRIES = 256

/** Most bytes one account's stored identities may take as JSON. */
export const IDENTITY_ACCOUNT_MAX_BYTES = 1024 * 1024

/** The number of stored entries: every element of every list in the tree. */
export function countIdentityEntries(identities: unknown): number {
    let count = 0
    const stack: unknown[] = [identities]
    while (stack.length > 0) {
        const node = stack.pop()
        if (Array.isArray(node)) {
            count += node.length
        } else if (node !== null && typeof node === "object") {
            for (const value of Object.values(node)) stack.push(value)
        }
    }
    return count
}

function jsonBytes(value: unknown): number {
    return Buffer.byteLength(JSON.stringify(value ?? null) ?? "null", "utf8")
}

/**
 * Why an account holding `identities` may not take one more link carrying
 * `data`, or null.
 */
export function identityAccountRefusal(identities: unknown, data: unknown): string | null {
    if (countIdentityEntries(identities) >= IDENTITY_ACCOUNT_MAX_ENTRIES) {
        return `Account already holds ${IDENTITY_ACCOUNT_MAX_ENTRIES} identities`
    }
    if (jsonBytes(identities) + jsonBytes(data) > IDENTITY_ACCOUNT_MAX_BYTES) {
        return `Account identities would exceed ${IDENTITY_ACCOUNT_MAX_BYTES} bytes`
    }
    return null
}
