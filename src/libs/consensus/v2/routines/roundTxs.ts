import { TRANSACTION_STATUS } from "@/utilities/constants"
import type { MempoolTransaction } from "./mempoolFilters"

/**
 * The transactions of the lists a running round forges from: the one this
 * node judged from its pool and, on a member, the one the secretary
 * released. Their hashes stay pooled, and the rows read for them stay in
 * memory, from the moment a list is made or taken until the round ends:
 * the secretary serves what it listed, and every member forges what it
 * read, whatever the pool takes in or gives up meanwhile.
 */
let held: {
    height: number
    hashes: Set<string>
    rows: Map<string, MempoolTransaction>
} | null = null

/**
 * Keeps `hashes` for the round forging block `height`, with the `rows`
 * read for them. A round of another height starts a new hold.
 */
export function holdRoundTxs(
    height: number,
    hashes: readonly string[],
    rows: readonly MempoolTransaction[] = [],
): void {
    if (held?.height !== height) {
        held = { height, hashes: new Set(), rows: new Map() }
    }
    if (listed.height !== height) listed = { height, hashes: new Set() }
    for (const hash of hashes) {
        held.hashes.add(hash)
        listed.hashes.add(hash)
    }
    for (const row of rows) {
        if (held.hashes.has(row.hash)) held.rows.set(row.hash, row)
    }
}

/**
 * The hashes of every list made or taken here at one height, across its
 * attempts. Unlike the hold it outlives the round: a member reports in the
 * next attempt's first phase what it could not forge of an earlier list, and
 * the secretary judges that report before it makes or takes a list again.
 * Counted in memory, for the height last listed.
 */
let listed = { height: -1, hashes: new Set<string>() }

/** The hashes of the lists made or taken here at `height`, in any attempt. */
export function listedTxHashes(height: number): ReadonlySet<string> {
    return listed.height === height ? listed.hashes : new Set()
}

/** The hashes the round forging block `height` keeps pooled. */
export function roundTxHashes(height: number): Set<string> {
    return new Set(held?.height === height ? held.hashes : [])
}

/**
 * The held rows among `hashes`, each a copy as the pool holds the row:
 * without the verdict this round's own judgement may have written on it
 * (a failed status with its `attrs`), which holds for the list it was
 * judged in and not for another.
 */
export function heldRoundTxs(hashes: readonly string[]): MempoolTransaction[] {
    const rows: MempoolTransaction[] = []
    for (const hash of hashes) {
        const row = held?.rows.get(hash)
        if (!row) continue
        const copy: MempoolTransaction = Object.assign(
            Object.create(Object.getPrototypeOf(row)),
            row,
        )
        if (copy.attrs) {
            delete copy.attrs
            copy.status = TRANSACTION_STATUS.PENDING
        }
        rows.push(copy)
    }
    return rows
}

/** Ends the hold of the round forging block `height`. */
export function endRoundTxs(height: number): void {
    if (held?.height === height) held = null
}

/**
 * The listed transactions committee members reported they could not forge
 * at one height. The secretary leaves them out of the next list it makes at
 * that height; they stay pooled for later blocks. Counted in memory, for
 * the height last reported on.
 */
let untaken = { height: -1, hashes: new Set<string>() }

export function noteUntakenTxs(height: number, hashes: readonly string[]): void {
    if (untaken.height !== height) untaken = { height, hashes: new Set() }
    for (const hash of hashes) untaken.hashes.add(hash)
}

export function untakenTxs(height: number): ReadonlySet<string> {
    return untaken.height === height ? untaken.hashes : new Set()
}

/** Test support: forgets every hold and report. */
export function resetRoundTxs(): void {
    held = null
    listed = { height: -1, hashes: new Set() }
    untaken = { height: -1, hashes: new Set() }
}
