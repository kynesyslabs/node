import { AsyncLocalStorage } from "node:async_hooks"
import { PUBLIC_READ_PAGE_MAX_BYTES } from "src/utilities/constants"

const callerPageCap = new AsyncLocalStorage<number>()

/**
 * The reply bytes a page read may fill: `full`, or the public cap when the
 * read runs for a caller other than a validator (withCallerPageCap).
 */
export function pageReplyBytes(full: number): number {
    const cap = callerPageCap.getStore()
    return cap === undefined ? full : Math.min(cap, full)
}

/**
 * Runs a page read for the caller `key` (from trustedCallerKey): one not
 * marked `trusted:` fills at most PUBLIC_READ_PAGE_MAX_BYTES of reply.
 */
export function withCallerPageCap<T>(key: string, read: () => Promise<T>): Promise<T> {
    return key.startsWith("trusted:") ? read() : callerPageCap.run(PUBLIC_READ_PAGE_MAX_BYTES, read)
}

/**
 * The keys of the leading rows whose sizes stay within `maxBytes`, in the
 * order given. The first row is always kept, so a page never comes back
 * empty while rows remain and the caller can always advance past it.
 */
export function leadingWithinBytes(
    rows: ReadonlyArray<{ key: unknown; bytes: unknown }>,
    maxBytes: number,
): number[] {
    const keys: number[] = []
    let total = 0
    for (const row of rows) {
        const bytes = Number(row.bytes)
        const size = Number.isFinite(bytes) && bytes > 0 ? bytes : 0
        if (keys.length > 0 && total + size > maxBytes) break
        total += size
        keys.push(Number(row.key))
    }
    return keys
}
