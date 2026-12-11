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
