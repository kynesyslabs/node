import type { Transaction } from "@kynesyslabs/demosdk/types"
import { getSharedState } from "@/utilities/sharedState"
import { getMempoolLimits, txWireBytes } from "@/libs/blockchain/mempoolLimits"
import { proofJudgedAtAdmissionOnly } from "@/libs/blockchain/validation/identityProofKind"

/**
 * The `identityQuorum` rule (see forkConfig.ts): a round forges with an
 * identity tx whose proof only admission judges (see
 * proofJudgedAtAdmissionOnly) only when a quorum of the committee vouched
 * for it.
 *
 * A member's merge request carries its own pool, so the request vouches for
 * the identity txs in it. Every member sends its pool to every other, so
 * when every request of the exchange was answered all of them have seen the
 * same vouchers for a tx, and "a quorum of the committee vouched for it"
 * has the same answer on each, whatever its own check says. That answer
 * decides the round, as the merged peerlist is decided from what the same
 * requests contribute. What holds when a request was not answered is at
 * the call (mergeAndOrderMempools).
 */
interface RoundVouchers {
    /** Member (lower-case key) -> the hashes its merge requests carried. */
    by: Map<string, Set<string>>
    /** Vouched-for txs this node's own check refused, by hash. */
    spare: Map<string, Transaction>
    /** Sender (lower-case key) -> bytes of the `spare` copies it supplied. */
    spareBytes: Map<string, number>
}

const rounds = new Map<number, RoundVouchers>()

/**
 * The record of the round forging `height`, or null when this node is not
 * about to forge it. That is the block on our tip, or the one after it for
 * a peer that inserted the tip's block before we did; nothing else is kept.
 */
function roundAt(height: unknown): RoundVouchers | null {
    const pending = (getSharedState.lastBlockNumber ?? 0) + 1
    for (const known of rounds.keys()) {
        if (known < pending || known > pending + 1) rounds.delete(known)
    }
    if (
        typeof height !== "number" ||
        (height !== pending && height !== pending + 1)
    ) {
        return null
    }
    let round = rounds.get(height)
    if (!round) {
        round = { by: new Map(), spare: new Map(), spareBytes: new Map() }
        rounds.set(height, round)
    }
    return round
}

/** Records that `member`'s merge request for the round of `height` carried `hash`. */
export function noteOffer(height: unknown, member: string, hash: string): void {
    const round = roundAt(height)
    if (!round || !member) return
    const key = member.toLowerCase()
    let hashes = round.by.get(key)
    if (!hashes) {
        hashes = new Set()
        round.by.set(key, hashes)
    }
    // One member's record holds no more than a pool does, whatever it sends,
    // and takes nothing from another member's part.
    if (hashes.size < getMempoolLimits().maxTxs) hashes.add(hash)
}

/**
 * Most bytes of copies (txWireBytes) one sender's requests add to a round;
 * honest use is a few txs of a few kB. Each sender has its own share: a node
 * holds at most one per validator allowed to merge, in each of two rounds.
 */
export const SPARE_BYTES_PER_SENDER = 128 * 1024

/**
 * Keeps a tx `member` vouched for and this node's own check refused: if a
 * quorum vouches for it, the round pools it from this copy. The first copy
 * its sender's share has room for stays, and counts against that sender alone.
 */
export function keepSpare(height: unknown, member: string, tx: Transaction): void {
    const round = roundAt(height)
    if (round === null || round.spare.has(tx.hash)) return
    const sender = member.toLowerCase()
    if (!round.by.get(sender)?.has(tx.hash)) return
    const bytes = (round.spareBytes.get(sender) ?? 0) + txWireBytes(tx)
    if (bytes > SPARE_BYTES_PER_SENDER) return
    round.spare.set(tx.hash, tx)
    round.spareBytes.set(sender, bytes)
}

/**
 * What the round forging `height` does with identity txs once the merge is
 * over. `adopt` are the txs this node did not pool that `quorum` members of
 * `committee` vouched for. `sitsOut` tells whether a pooled tx is left out
 * of the round: its proof is judged at admission only and fewer than
 * `quorum` members vouched for it.
 */
export function settleIdentityQuorum(
    height: number,
    committee: readonly string[],
    quorum: number,
): { adopt: Transaction[]; sitsOut: (tx: Transaction) => boolean } {
    const round = roundAt(height)
    const members = [...new Set(committee.map(member => member.toLowerCase()))]
    const vouched = (hash: string) =>
        round !== null &&
        members.filter(member => round.by.get(member)?.has(hash)).length >= quorum
    return {
        adopt: round ? [...round.spare.values()].filter(tx => vouched(tx.hash)) : [],
        sitsOut: tx => proofJudgedAtAdmissionOnly(tx) && !vouched(tx.hash),
    }
}

/** Test hook: forgets every round. */
// eslint-disable-next-line @typescript-eslint/naming-convention
export function __resetIdentityQuorum(): void {
    rounds.clear()
}
