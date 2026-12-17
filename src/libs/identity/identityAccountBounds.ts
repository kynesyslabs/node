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

/** The size of one account's stored identities: entries and bytes as JSON. */
export interface IdentityAccountSize {
    entries: number
    bytes: number
}

export function identityAccountSize(identities: unknown): IdentityAccountSize {
    return {
        entries: countIdentityEntries(identities),
        bytes: Buffer.byteLength(JSON.stringify(identities ?? null) ?? "null", "utf8"),
    }
}

/**
 * Why an edit that took the stored identities from `before` to `after` may
 * not stand, or null. Only growth past a bound is refused: an upsert that
 * replaces a record in place, or any change that shrinks an account already
 * past a bound, still applies.
 */
export function identityAccountGrowthRefusal(
    before: IdentityAccountSize,
    after: IdentityAccountSize,
): string | null {
    if (after.entries > IDENTITY_ACCOUNT_MAX_ENTRIES && after.entries > before.entries) {
        return `Account identities would exceed ${IDENTITY_ACCOUNT_MAX_ENTRIES} entries`
    }
    if (after.bytes > IDENTITY_ACCOUNT_MAX_BYTES && after.bytes > before.bytes) {
        return `Account identities would exceed ${IDENTITY_ACCOUNT_MAX_BYTES} bytes`
    }
    return null
}
