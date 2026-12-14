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
 * What this node could not forge of a list at one height. Reported to the
 * secretary in the last phase of that attempt and again in the first phase
 * of the next, so a new secretary hears of it before it lists. Counted in
 * memory, for the height last noted.
 */
let ownUntaken = { height: -1, hashes: new Set<string>() }

export function noteOwnUntakenTxs(height: number, hashes: readonly string[]): void {
    if (ownUntaken.height !== height) ownUntaken = { height, hashes: new Set() }
    for (const hash of hashes) ownUntaken.hashes.add(hash)
}

export function ownUntakenTxs(height: number): ReadonlySet<string> {
    return ownUntaken.height === height ? ownUntaken.hashes : new Set()
}

/**
 * Secretary: the members that reported each listed transaction untaken at
 * one height, across its attempts. One member's word leaves nothing out
 * (see untakenTxs). Counted in memory, for the height last reported on.
 */
let reports = { height: -1, by: new Map<string, Set<string>>() }

export function noteUntakenReport(
    height: number,
    member: string,
    hashes: readonly string[],
): void {
    if (reports.height !== height) reports = { height, by: new Map() }
    const key = member.toLowerCase()
    for (const hash of hashes) {
        let members = reports.by.get(hash)
        if (!members) reports.by.set(hash, (members = new Set()))
        members.add(key)
    }
}

export function hasUntakenReports(height: number): boolean {
    return reports.height === height && reports.by.size > 0
}

/**
 * The transactions at `height` that at least `needed` distinct members
 * reported they could not forge. With `needed` above the faulty members a
 * committee tolerates, at least one honest member could not forge each.
 */
export function untakenTxs(height: number, needed: number): ReadonlySet<string> {
    const out = new Set<string>()
    if (reports.height !== height) return out
    for (const [hash, members] of reports.by) {
        if (members.size >= needed) out.add(hash)
    }
    return out
}

/** Test support: forgets every hold and report. */
export function resetRoundTxs(): void {
    held = null
    listed = { height: -1, hashes: new Set() }
    ownUntaken = { height: -1, hashes: new Set() }
    reports = { height: -1, by: new Map() }
}
