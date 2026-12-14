import { forgeToHex } from "@/libs/crypto/forgeUtils"

/**
 * Helper to normalize pubkey from different formats
 */
export function normalizePubkey(account: string | Uint8Array): string {
    return typeof account === "string" ? account : forgeToHex(account)
}

/**
 * A hex address as accounts are keyed: lowercase. Anything else is returned
 * as it is. For addresses a caller supplies on a read.
 */
/**
 * An account as a lowercase 0x-prefixed key, for comparing accounts that may
 * arrive with or without the prefix or as objects with a hex toString().
 * Empty when there is nothing to read.
 */
export function hexAccountKey(account: unknown): string {
    const raw =
        typeof account === "string"
            ? account
            : (account as { toString?: () => string } | null | undefined)?.toString?.() ?? ""
    if (!raw) return ""
    const lower = raw.toLowerCase()
    return lower.startsWith("0x") ? lower : `0x${lower}`
}

export function foldAddress<T>(address: T): T {
    return typeof address === "string" && /^(0x)?[0-9a-f]+$/i.test(address)
        ? (address.toLowerCase() as T)
        : address
}
