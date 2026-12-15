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
 * The batches forging leaves out of a block's seats. Producers (the batch's
 * `from`) take turns, one seat per turn, each seating its batches in
 * canonical order, until the seats run out. The first turn rotates with
 * `height`, so with more producers than seats the ones whose keys sort last
 * are not the ones left out at every block. `ordered` is in canonical order
 * and holds only batches that can be seated.
 */
export function settlementBatchesOverShare<T extends { hash: string; content: { type?: unknown; from?: unknown } }>(
    ordered: readonly T[],
    height: number,
): Set<string> {
    const batches = ordered.filter(tx => tx.content?.type === "l2psBatch")
    const queues = new Map<string, T[]>()
    for (const tx of batches) {
        const producer = String(tx.content.from ?? "").toLowerCase()
        queues.set(producer, [...(queues.get(producer) ?? []), tx])
    }
    const turns = [...queues.values()]
    const start = turns.length > 0 ? Math.abs(Math.trunc(height)) % turns.length : 0
    const rotated = [...turns.slice(start), ...turns.slice(0, start)]
    const seated = new Set<string>()
    for (let round = 0; seated.size < MAX_SETTLEMENT_BATCHES_PER_BLOCK; round++) {
        const turn = rotated.filter(queue => round < queue.length)
        if (turn.length === 0) break
        for (const queue of turn) {
            if (seated.size >= MAX_SETTLEMENT_BATCHES_PER_BLOCK) break
            seated.add(queue[round].hash)
        }
    }
    return new Set(batches.filter(tx => !seated.has(tx.hash)).map(tx => tx.hash))
}
