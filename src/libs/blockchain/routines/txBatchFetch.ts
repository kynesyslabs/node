/**
 * Ask one source for `hashes` in batches of `batchSize`. A getTxsByHashes
 * reply is capped by bytes as well as by count, so a batch can come back as
 * a prefix: whatever a reply leaves out is asked again, first, as long as
 * each reply serves something.
 *
 * `ask` sends one batch and returns the hashes it served (rows the caller
 * has already taken), or null to stop asking this source. A batch that
 * serves none of its hashes is given up, as before the byte cap.
 */
export async function fetchTxsInBatches(
    hashes: readonly string[],
    batchSize: number,
    ask: (batch: string[]) => Promise<Iterable<string> | null>,
): Promise<void> {
    const size = Math.max(1, Math.floor(batchSize))
    const queue = [...new Set(hashes)]
    while (queue.length > 0) {
        const batch = queue.splice(0, size)
        const served = await ask(batch)
        if (served === null) return
        const got = new Set(served)
        const left = batch.filter(hash => !got.has(hash))
        if (left.length > 0 && left.length < batch.length) {
            queue.unshift(...left)
        }
    }
}
