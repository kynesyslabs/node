import type { Transaction } from "@kynesyslabs/demosdk/types"
import { getSharedState } from "@/utilities/sharedState"
import { getMempoolLimits, txWireBytes } from "@/libs/blockchain/mempoolLimits"
import { mergeRowValues, storedRow } from "@/libs/blockchain/mempoolRow"
import {
    proofJudgedAtAdmissionOnly,
    proofRecheckedAtApply,
} from "@/libs/blockchain/validation/identityProofKind"
import { tlsnVerifiedParams } from "@/forks/tlsnVerifiedGate"
import { TXS_MAX_BYTES } from "@/libs/gossip/topics"

/**
 * The `identityQuorum` rule (see forkConfig.ts): a round forges with an
 * identity tx whose proof only admission judges (see
 * proofJudgedAtAdmissionOnly) only when a quorum of the committee vouched
 * for it.
 *
 * A member's merge request carries its own pool, so the request vouches for
 * the identity txs in it, up to one share of them a round (see noteOffers).
 * Every member sends its pool to every other, so
 * when every request of the exchange was answered all of them have seen the
 * same vouchers for a tx, and "a quorum of the committee vouched for it"
 * has the same answer on each, whatever its own check says. That answer
 * decides the round, as the merged peerlist is decided from what the same
 * requests contribute. What holds when a request was not answered is at
 * the call (mergeAndOrderMempools).
 *
 * The vouchers decide the first merge a member begins at a height. A later
 * merge at that height forges with none of these txs (settleIdentityQuorum).
 */
interface RoundVouchers {
    /** Member (lower-case key) -> the hashes its merge requests vouched for. */
    by: Map<string, Set<string>>
    /**
     * Member (lower-case key) -> bytes of the txs its requests vouched for
     * (see noteOffers); over a share once it vouches for no more.
     */
    vouchedBytes: Map<string, number>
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
        round = { by: new Map(), vouchedBytes: new Map(), spare: new Map(), spareBytes: new Map() }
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
 * Most bytes of txs (txWireBytes) one member vouches for in a round, and so
 * the most bytes of copies its requests add to one; honest use is a few txs
 * of a few kB. Each sender has its own share: a node holds at most one per
 * validator allowed to merge, in each of two rounds.
 *
 * A round forges with about one share of these txs. The share is about the
 * pool's byte cap (MEMPOOL_MAX_BYTES) over the blocks a tx's reference block
 * stays valid for (REFERENCE_BLOCK_ROOM), rounded up, so that what one pool
 * admits is, in nearly every case, forged while the txs in it can still take
 * effect. The share counts bytes as sent, the cap bytes as stored.
 */
export const SPARE_BYTES_PER_SENDER = 1024 * 1024

/**
 * Most bytes of one identity tx whose proof only admission judges, as
 * identitySizeRefusal measures it. Apart from the share, so that a larger
 * share admits no larger tx. The largest tx of the kind the SDK builds, a
 * bind of both PQC keys signed with ML-DSA, is about 24 kB as sent.
 */
export const IDENTITY_TX_MAX_BYTES = 128 * 1024

/** Room in a TLSN identity link for its claim fields, past the presentation and the revealed transcript. */
export const TLSN_IDENTITY_CLAIM_SLACK_BYTES = 16 * 1024

/**
 * Most bytes of one identity tx of `tx`'s kind. A kind whose proof apply
 * checks again is not vouched for, but a failed one is still stored in a
 * block, so it is bounded as well: a TLSN link by the presentation the chain
 * verifies, the other kinds by IDENTITY_TX_MAX_BYTES. A TLSN link carries the
 * presentation twice in hex (payload and edit, 4x its bytes) and the
 * revealed response twice (at most the presentation's bytes each), plus its
 * claim fields. Without tlsnVerified, by the largest tx gossip carries.
 */
export function identityTxMaxBytes(tx: Transaction): number {
    if (!proofRecheckedAtApply(tx)) return IDENTITY_TX_MAX_BYTES
    const method = (tx.content?.data?.[1] as { method?: unknown } | undefined)?.method
    if (method !== "tlsn_identity_assign") return IDENTITY_TX_MAX_BYTES
    const params = tlsnVerifiedParams((getSharedState.lastBlockNumber ?? 0) + 1)
    if (!params) return TXS_MAX_BYTES
    return Math.max(IDENTITY_TX_MAX_BYTES, 6 * params.maxPresentationBytes + TLSN_IDENTITY_CLAIM_SLACK_BYTES)
}

/**
 * Why no intake takes `tx` under the rule, or null: it is an identity tx and
 * a copy of it (txWireBytes, as keepSpare counts it) is larger than its
 * kind's limit (identityTxMaxBytes). Two copies are measured: the tx as it
 * arrived, and its row as storage returns it (storedRow), which is what
 * later requests carry and can differ from what arrived. `inserts` are the
 * values of each row it is stored as: for a merge, the one the merge inserts.
 * Every tx of the kind that is pooled therefore fits a share on every
 * member, several of them together, and a member whose own check refuses
 * one can keep the copy a voucher sends.
 */
export function identitySizeRefusal(
    tx: Transaction,
    inserts?: readonly object[],
): string | null {
    if (tx?.content?.type !== "identity") return null
    const limit = identityTxMaxBytes(tx)
    const sent = txWireBytes(tx)
    let stored: number
    try {
        stored = Math.max(
            ...(inserts ?? [mergeRowValues(tx)]).map(values => txWireBytes(storedRow(values))),
        )
    } catch {
        // Cannot be written out: sized as txWireBytes sizes such a tx.
        stored = Number.MAX_SAFE_INTEGER
    }
    if (Math.max(sent, stored) <= limit) return null
    const [bytes, copy] = stored > sent ? [stored, "as stored"] : [sent, "as sent"]
    return `Identity transaction is ${bytes} bytes ${copy}, over the limit of ${limit}`
}

/**
 * Records what `member`'s pool or merge request for the round of `height`
 * vouches for: each of `txs` whose proof only admission judges, as noteOffer
 * records it. A tx with a copy over the size limit (identitySizeRefusal)
 * vouches for nothing, on the member that sends it and on the ones that
 * receive it alike.
 *
 * A member vouches for one share of them in a round: the bytes of the txs
 * (txWireBytes, each hash once) are added up in the order its pool and its
 * requests carry them, and the first that would take the total past
 * SPARE_BYTES_PER_SENDER ends the member's vouches for the round. A pool
 * goes out whole and in its order, in one request or several, so the member
 * and each peer that received its requests stop at the same tx, and the
 * copies of what a member vouched for fit its share on every peer (keepSpare).
 */
export function noteOffers(
    height: unknown,
    member: string,
    txs: readonly Transaction[],
): void {
    const round = roundAt(height)
    if (!round || !member) return
    const key = member.toLowerCase()
    let bytes = round.vouchedBytes.get(key) ?? 0
    for (const tx of txs) {
        if (bytes > SPARE_BYTES_PER_SENDER) break
        if (
            typeof tx?.hash !== "string" ||
            !proofJudgedAtAdmissionOnly(tx) ||
            identitySizeRefusal(tx) !== null ||
            round.by.get(key)?.has(tx.hash)
        ) {
            continue
        }
        bytes += txWireBytes(tx)
        if (bytes <= SPARE_BYTES_PER_SENDER) noteOffer(height, member, tx.hash)
    }
    round.vouchedBytes.set(key, bytes)
}

/**
 * What a member remembers of a tx that sits out: the height it first sat out
 * at, the last height this member vouched for it at and it sat out (0 while
 * there is none), and at how many heights that was.
 */
export type SatOut = { since: number; vouched: number; turns: number }

/**
 * `sittingOut` as the first merge of a height found it, and how many merges
 * this node began at that height (see offerOrder).
 */
let waitedAt: { height: number; since: ReadonlyMap<string, SatOut>; merges: number } | null = null

/**
 * `offered`, the txs this member's requests carry for the round of `height`,
 * in the order they carry them, which is the order it vouches in
 * (noteOffers): first the txs that sat an earlier round out, the one that
 * first did so longest ago first, then the rest; last, of the ones that sat
 * out, those this member vouched for in two or more rounds they sat out,
 * the one it vouched for longest ago first. `offered` comes in the pool's
 * order, which stays among txs that are equal in this and among the rest.
 * So a tx past a member's share moves up as the ones ahead of it are forged
 * or go last, and a later one does not pass it. One vouch that brings no
 * quorum does not move a tx: one that reached part of the committee before
 * a round sits it out and reaches the rest in its merge. One that two of
 * the member's vouches did not bring to a quorum takes of its share what
 * the others leave.
 *
 * `sittingOut` (Mempool.sittingOut) is read at the first merge of a height
 * and used for every merge at that height: a member's vouches are counted
 * across the attempts at a height, also by a peer that missed an earlier
 * request, so its order there changes only by what arrives. Reading the
 * order begins a merge: the merges begun at a height are counted here, in
 * memory, for settleIdentityQuorum.
 *
 * The order is this member's alone. Its requests carry it, and every node,
 * this one too, counts a member's vouches in the order that member's
 * requests bring them (noteOffers) and reads nothing of its own for it. What
 * a member remembers of earlier rounds changes what it offers first, never
 * how two nodes count the same delivered request.
 */
export function offerOrder<T extends { hash: string }>(
    height: number,
    offered: readonly T[],
    sittingOut: ReadonlyMap<string, SatOut>,
): T[] {
    if (waitedAt?.height !== height) waitedAt = { height, since: sittingOut, merges: 0 }
    waitedAt.merges++
    const { since } = waitedAt
    const at = (tx: T) => since.get(tx.hash) ?? { since: 0, vouched: 0, turns: 0 }
    const goesLast = (tx: T) => at(tx).turns > 1
    const last = (tx: T) => (goesLast(tx) ? at(tx).vouched : 0)
    // The sort is stable.
    const waited = offered
        .filter(tx => since.has(tx.hash))
        .sort((a, b) => last(a) - last(b) || at(a).since - at(b).since)
    const rest = offered.filter(tx => !since.has(tx.hash))
    return [...waited.filter(tx => !goesLast(tx)), ...rest, ...waited.filter(goesLast)]
}

/**
 * Mempool.sittingOut after the merge for `height`: the hashes of `out`,
 * each with the height `before` has for it, or `height` for one that did
 * not sit the merge before out, and with `height` as its last vouch when
 * `member`, this node, vouched for it in this round. A height counts once,
 * however many merges it takes.
 */
export function sittingOutSince(
    out: Iterable<string>,
    before: ReadonlyMap<string, SatOut>,
    height: number,
    member: string,
): Map<string, SatOut> {
    const own = roundAt(height)?.by.get(member.toLowerCase())
    const entry = (hash: string): SatOut => {
        const was = before.get(hash) ?? { since: height, vouched: 0, turns: 0 }
        if (!own?.has(hash) || was.vouched === height) return was
        return { since: was.since, vouched: height, turns: was.turns + 1 }
    }
    return new Map([...out].map(hash => [hash, entry(hash)]))
}

/**
 * Keeps a tx `member` vouched for and this node's own check refused: if a
 * quorum vouches for it, the round pools it from this copy. The first copy
 * its sender's share has room for stays, and counts against that sender
 * alone. The copies of the txs a member vouched for are no more than a share
 * together (noteOffers), so each has room.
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
 * `quorum` members vouched for it, or the merge is a later one.
 *
 * `later` tells that this node began a merge at `height` before this one
 * (offerOrder). The vouchers decide the first merge at a height only: in
 * every later one the node forges with none of these txs, as every member
 * in a later merge does, whatever each of them counted. The txs stay pooled
 * and are offered, counted and adopted as in a first merge, and the first
 * merge of the next height decides again. A member counts the merges it
 * began itself, from their start: one that starts again or joins at a later
 * attempt decides that merge by the vouchers, and its next as the others do.
 */
export function settleIdentityQuorum(
    height: number,
    committee: readonly string[],
    quorum: number,
): { adopt: Transaction[]; sitsOut: (tx: Transaction) => boolean; later: boolean } {
    const round = roundAt(height)
    const members = [...new Set(committee.map(member => member.toLowerCase()))]
    const vouched = (hash: string) =>
        round !== null &&
        members.filter(member => round.by.get(member)?.has(hash)).length >= quorum
    const later = waitedAt?.height === height && waitedAt.merges > 1
    return {
        adopt: round ? [...round.spare.values()].filter(tx => vouched(tx.hash)) : [],
        sitsOut: tx => proofJudgedAtAdmissionOnly(tx) && (later || !vouched(tx.hash)),
        later,
    }
}

/** Test hook: forgets every round. */
// eslint-disable-next-line @typescript-eslint/naming-convention
export function __resetIdentityQuorum(): void {
    rounds.clear()
    waitedAt = null
}
