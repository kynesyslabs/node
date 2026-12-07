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
export function foldAddress<T>(address: T): T {
    return typeof address === "string" && /^(0x)?[0-9a-f]+$/i.test(address)
        ? (address.toLowerCase() as T)
        : address
}
