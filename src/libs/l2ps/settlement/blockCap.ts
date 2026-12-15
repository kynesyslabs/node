/** Proof checks per block stay within about a second of block validation. */
export const MAX_SETTLEMENT_BATCHES_PER_BLOCK = 20

/**
 * The batches a block may settle: the first MAX_SETTLEMENT_BATCHES_PER_BLOCK
 * `l2psBatch` transactions in the order given, which every caller passes in
 * canonical order. The rest are left out by forging and failed by apply.
 */
export function settlementBatchesOverCap<T extends { hash: string; content: { type?: unknown } }>(
    ordered: readonly T[],
): Set<string> {
    const over = new Set<string>()
    let seen = 0
    for (const tx of ordered) {
        if (tx.content?.type !== "l2psBatch") continue
        seen++
        if (seen > MAX_SETTLEMENT_BATCHES_PER_BLOCK) over.add(tx.hash)
    }
    return over
}

/**
 * The batches forging leaves out of a block's seats: first each producer
 * (the batch's `from`) gets up to an even share of the seats, in canonical
 * order, then the seats left go in canonical order. One producer whose
 * batches sort first cannot hold every seat while others wait. `ordered`
 * is in canonical order and holds only batches that can be seated.
 */
export function settlementBatchesOverShare<T extends { hash: string; content: { type?: unknown; from?: unknown } }>(
    ordered: readonly T[],
): Set<string> {
    const batches = ordered.filter(tx => tx.content?.type === "l2psBatch")
    const producerOf = (tx: T) => String(tx.content.from ?? "").toLowerCase()
    const producers = new Set(batches.map(producerOf)).size
    const share = Math.ceil(MAX_SETTLEMENT_BATCHES_PER_BLOCK / Math.max(1, producers))
    const seated = new Set<string>()
    const taken = new Map<string, number>()
    for (const tx of batches) {
        if (seated.size >= MAX_SETTLEMENT_BATCHES_PER_BLOCK) break
        const n = taken.get(producerOf(tx)) ?? 0
        if (n >= share) continue
        taken.set(producerOf(tx), n + 1)
        seated.add(tx.hash)
    }
    for (const tx of batches) {
        if (seated.size >= MAX_SETTLEMENT_BATCHES_PER_BLOCK) break
        seated.add(tx.hash)
    }
    return new Set(batches.filter(tx => !seated.has(tx.hash)).map(tx => tx.hash))
}
