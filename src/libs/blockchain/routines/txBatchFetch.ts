/**
 * Ask one source for `hashes` in batches of `batchSize`. A getTxsByHashes
 * reply is capped by bytes as well as by count, so a batch can come back as
 * a prefix: whatever a reply leaves out is asked again, first, as long as
 * each reply serves something.
 *
 * `ask` sends one batch and returns the hashes it served (rows the caller
 * has already taken), a retry delay when the source is busy, or null to
 * stop asking this source. A batch that
 * serves none of its hashes is given up, as before the byte cap.
 *
 * `limits.deadline` (epoch ms) and `limits.stop` end the asking early: a
 * source serving one hash per reply would otherwise be re-asked for hours.
 * Returns whether every batch was asked to the end.
 */
export async function fetchTxsInBatches(
    hashes: readonly string[],
    batchSize: number,
    ask: (batch: string[]) => Promise<Iterable<string> | null | { retryAfterMs: number }>,
    limits: { deadline?: number; stop?: () => boolean } = {},
): Promise<boolean> {
    const size = Math.max(1, Math.floor(batchSize))
    const queue = [...new Set(hashes)]
    let busyRetries = 0
    while (queue.length > 0) {
        if (limits.stop?.()) return false
        if (limits.deadline !== undefined && Date.now() >= limits.deadline) return false
        const batch = queue.splice(0, size)
        const served = await ask(batch)
        if (served === null) return false
        if ("retryAfterMs" in served) {
            if (++busyRetries > 3) return false
            queue.unshift(...batch)
            let wait = Math.max(1, Math.min(served.retryAfterMs * 2 ** (busyRetries - 1), 30_000))
            if (limits.stop?.()) return false
            if (limits.deadline !== undefined) {
                const left = limits.deadline - Date.now()
                if (left <= 1) return false
                wait = Math.min(wait, Math.max(1, Math.floor(left / 4)))
            }
            const remaining = wait
            if (remaining <= 0) return false
            // A stop callback can change during backoff; check it in short intervals.
            for (let slept = 0; slept < remaining;) {
                if (limits.stop?.()) return false
                const step = Math.min(100, remaining - slept)
                await new Promise(resolve => setTimeout(resolve, step))
                slept += step
            }
            continue
        }
        busyRetries = 0
        const got = new Set(served)
        const left = batch.filter(hash => !got.has(hash))
        if (left.length > 0 && left.length < batch.length) {
            queue.unshift(...left)
        }
    }
    return true
}

/**
 * How long one sync batch may spend fetching `hashCount` transactions from
 * one source: a minute plus 2 ms a hash (an honest source serves a thousand
 * in well under a second), at most ten minutes.
 */
export function txFetchBudgetMs(hashCount: number): number {
    return Math.min(60_000 + 2 * hashCount, 600_000)
}

/**
 * How long a sync batch's fetch goes on after its fast sync was aborted: an
 * honest batch finishes within it and is applied, a stalling source loses
 * the lock it holds soon after.
 */
export const ABORTED_TX_FETCH_GRACE_MS = 10_000

/**
 * The blocks of a batch the node asked for, in order: numbers from `start`,
 * at most `limit`, each linked to the one before by `previousHash`. Kept up
 * to the first block that breaks the run, so a source cannot append blocks
 * whose made-up transaction lists the node would then fetch.
 */
export function contiguousBatch<
    B extends { number: number; hash: string; content: { previousHash?: string } },
>(blocks: readonly B[], start: number, limit: number): B[] {
    const byNumber = new Map<number, B>()
    for (const block of blocks) {
        if (block && !byNumber.has(block.number)) byNumber.set(block.number, block)
    }
    const run: B[] = []
    for (let n = start; n < start + limit; n++) {
        const block = byNumber.get(n)
        if (!block) break
        const prev = run.at(-1)
        if (prev && block.content?.previousHash !== prev.hash) break
        run.push(block)
    }
    return run
}
