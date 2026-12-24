import type { RPCResponse } from "@kynesyslabs/demosdk/types"
import Chain from "src/libs/blockchain/chain"
import Mempool from "src/libs/blockchain/mempool"
import { holdSendersToCap } from "src/libs/blockchain/mempoolLimits"
import type Peer from "src/libs/peer/Peer"
import { getSharedState } from "src/utilities/sharedState"
import { TLSN_PRESENTATION_CHECKS_PER_BLOCK } from "src/utilities/constants"
import log from "src/utilities/logger"
import { isForkActive } from "@/forks/forkGates"
import { isStakingTxType } from "@/features/staking/types"
import { judgeBlockTransactions, type BlockTransactions } from "./blockTransactions"
import { compareTxDeterministic } from "./deterministicOrder"
import type { FailedTranscation, MempoolTransaction } from "./mempoolFilters"
import { hasUntakenReports, heldRoundTxs, holdRoundTxs, untakenTxs } from "./roundTxs"
import { peerlistFloorThreshold, quorumThreshold } from "../quorum"
import { fetchTxsInBatches } from "@/libs/blockchain/routines/txBatchFetch"

/**
 * How long a member asks the committee for listed transactions it lacks:
 * inside the time a proposer keeps asking for our candidate.
 */
export const RELEASED_SET_FETCH_MS = 4000
/** The answer timeout of one such request. */
const RELEASED_SET_CALL_MS = 2000
/** No request is sent on less: its timeout would say nothing of the member asked. */
export const RELEASED_SET_MIN_CALL_MS = 500

/** What a member makes of the round's list. */
export interface TakenSet {
    /** The transactions it forges, or null when it cannot forge the list. */
    txs: BlockTransactions | null
    /** The listed transactions that kept it from forging the list. */
    untaken: string[]
}

/** Whether two ordered lists of transaction hashes are the same list. */
export function sameTxSet(a: readonly string[], b: readonly string[]): boolean {
    return a.length === b.length && a.every((hash, i) => hash === b[i])
}

/**
 * The rows of the listed transactions, each read once and then held for
 * the round (see roundTxs): the ones this round already holds, the rest
 * from the pool, and the ones this node lacks from `sources`, in order.
 * What a source serves is pooled only through the pool's own admission
 * checks, as a merged transaction is. The per-sender cap is judged on the
 * list as a whole, not on what this node happens to hold beside it.
 */
async function readListed(
    height: number,
    hashes: string[],
    sources: Peer[],
): Promise<Map<string, MempoolTransaction>> {
    const rows = new Map(heldRoundTxs(hashes).map(tx => [tx.hash, tx]))
    const readPooled = async (wanted: string[]) => {
        if (wanted.length === 0) return
        const pooled = (await Mempool.getTransactionsByHashes(
            wanted,
        )) as unknown as MempoolTransaction[]
        for (const tx of pooled) rows.set(tx.hash, tx)
        holdRoundTxs(height, [], pooled)
    }
    await readPooled(hashes.filter(hash => !rows.has(hash)))

    // The proof checks the fetched settlement batches start for this list.
    const listChecks = { started: 0 }
    const tlsnListChecks = { remaining: TLSN_PRESENTATION_CHECKS_PER_BLOCK }
    const deadline = Date.now() + RELEASED_SET_FETCH_MS
    const remainingSources = [...sources]
    let initialSourcesLeft = sources.length
    while (remainingSources.length > 0) {
        const source = remainingSources.shift()!
        const isInitial = initialSourcesLeft > 0
        if (isInitial) initialSourcesLeft--
        const deferBusy = isInitial && (initialSourcesLeft > 0 || remainingSources.length > 0)
        const missing = hashes.filter(hash => !rows.has(hash))
        if (missing.length === 0) break
        // getTxsByHashes serves at most batchSyncTxLimit hashes, and a
        // byte-capped share of them, per call.
        let outOfTime = false
        let busy = false
        await fetchTxsInBatches(
            missing,
            getSharedState.batchSyncTxSize,
            async batch => {
                const left = deadline - Date.now()
                if (left < RELEASED_SET_MIN_CALL_MS) {
                    outOfTime = true
                    return null
                }
                let response: RPCResponse
                try {
                    response = await source.call(
                        {
                            method: "nodeCall",
                            params: [
                                {
                                    message: "getTxsByHashes",
                                    data: { hashes: batch },
                                    muid: null,
                                },
                            ],
                        },
                        false,
                        // The budget is this round's, so a timeout is no
                        // verdict on the member asked.
                        {
                            timeoutMs: Math.min(left, RELEASED_SET_CALL_MS),
                            offlineOnTimeout: false,
                        },
                    )
                } catch (e) {
                    log.warning(
                        `[releasedTxSet] getTxsByHashes from ${source.identity} failed: ${e instanceof Error ? e.message : String(e)}`,
                    )
                    return null
                }
                if (response?.result === 429 &&
                    (response.extra as any)?.code === "NODE_CALL_BUSY") {
                    if (deferBusy) {
                        busy = true
                        return null
                    }
                    return { retryAfterMs: (response.extra as any).retryAfterMs ?? 10_000 }
                }
                if (
                    response?.result !== 200 ||
                    !Array.isArray(response.response)
                ) {
                    return []
                }
                const wanted = new Set(batch)
                const served = (
                    response.response as MempoolTransaction[]
                ).filter(tx => tx && wanted.has(tx.hash))
                if (served.length === 0) return []
                await Mempool.receive(served, false, {
                    rebuild: true,
                    listChecks,
                    tlsnListChecks,
                })
                await readPooled(served.map(tx => tx.hash))
                return served.map(tx => tx.hash)
            },
            { deadline },
        )
        if (busy) remainingSources.push(source)
        if (outOfTime) return rows
    }
    return rows
}

/** Whether `txs` are in the order every member sorts a pool into. */
function inCanonicalOrder(txs: MempoolTransaction[]): boolean {
    try {
        for (let i = 1; i < txs.length; i++) {
            if (compareTxDeterministic(txs[i - 1], txs[i]) >= 0) return false
        }
        return true
    } catch {
        return false
    }
}

/**
 * The transactions of the list the secretary released for block `height`,
 * as this member forges them. Every listed transaction must be held by
 * this member through its own admission checks; the ones it lacks are
 * asked for from `sources`. The list must then be the block this member's
 * own rules give for a pool holding exactly these transactions: none of
 * them on chain, the canonical order, the per-sender cap, and the
 * reference-block and nonce filters and block caps as
 * `judgeBlockTransactions` applies them to its own pool, and under
 * `nftValidatorGating` its own verdict on each staking tx it did not admit
 * itself (see Mempool.releasedSeatRefusals).
 *
 * When this member cannot forge the list as released, `txs` is null and
 * `untaken` names the listed transactions that kept it from doing so. The
 * fork applies only under `blockCaps`, so the capped rules are the ones
 * that hold.
 */
export async function rebuildReleasedSet(
    height: number,
    released: readonly string[],
    sources: Peer[],
): Promise<TakenSet> {
    const hashes = [...released]
    const refused = (why: string, untaken: string[] = []): TakenSet => {
        log.warning(
            `[releasedTxSet] The list released for block ${height} ${why}`,
        )
        return { txs: null, untaken }
    }
    if (new Set(hashes).size !== hashes.length) {
        return refused("names a transaction twice")
    }
    let rows = new Map<string, MempoolTransaction>()
    if (hashes.length > 0) {
        // A round forges no transaction the chain already holds.
        const onChain = await Chain.getExistingTransactionHashes(hashes)
        if (onChain.size > 0) {
            return refused(
                `names ${onChain.size} tx(s) already on chain`,
                hashes.filter(hash => onChain.has(hash)),
            )
        }
        // Kept pooled from here on, whatever this node's pool takes in.
        holdRoundTxs(height, hashes)
        rows = await readListed(height, hashes, sources)
    }
    const lacking = hashes.filter(hash => !rows.has(hash))
    if (lacking.length > 0) {
        return refused(
            `names ${lacking.length} tx(s) we do not hold, and no member served a copy our checks admit (first: ${lacking[0]})`,
            lacking,
        )
    }
    const listed = hashes.map(hash => rows.get(hash))
    for (const tx of listed) tx.blockNumber = height

    if (!inCanonicalOrder(listed)) {
        return refused("is not in the canonical order")
    }
    const withinCap = new Set(holdSendersToCap(listed).map(tx => tx.hash))
    if (withinCap.size !== listed.length) {
        return refused(
            "holds more of one sender than the per-sender cap",
            hashes.filter(hash => !withinCap.has(hash)),
        )
    }
    const judged = await judgeBlockTransactions(listed, height, {
        capped: true,
        osDenominationActive: isForkActive("osDenomination", height),
    })
    const taken = judged.txs.map(tx => tx.hash)
    if (!sameTxSet(taken, hashes)) {
        return refused(
            `has ${hashes.length} txs; our own rules take ${taken.length} of them`,
            hashes.filter(hash => !taken.includes(hash)),
        )
    }
    return (await refuseSeats(height, listed)) ?? { txs: judged, untaken: [] }
}

/**
 * The refusal of the list released for block `height`, whose transactions
 * are `txs`, when it names a staking tx this member's own judgement does not
 * take (see Mempool.releasedSeatRefusals); null when it names none. Pooled,
 * fetched or of the member's own list, a listed staking tx is forged on this
 * member's own verdict, as a merge takes it: no vote binds the list yet.
 */
async function refuseSeats(
    height: number,
    txs: MempoolTransaction[],
): Promise<TakenSet | null> {
    if (!txs.some(tx => isStakingTxType(String(tx.content?.type ?? "")))) return null
    const seatRefusals = await Mempool.releasedSeatRefusals(txs, height)
    if (seatRefusals.size === 0) return null
    const [first, reason] = [...seatRefusals][0]
    log.warning(
        `[releasedTxSet] The list released for block ${height} names ${seatRefusals.size} staking tx(s) our own judgement does not take (first: ${first}: ${reason})`,
    )
    return { txs: null, untaken: [...seatRefusals.keys()] }
}

/**
 * How many distinct members must report a listed transaction untaken at a
 * height before the secretary leaves it out: one more than a committee of
 * `committeeSize` can lose and still reach quorum. Fewer non-forgers cannot
 * have failed the attempt, and at least one of that many is honest.
 */
export function untakenReportsNeeded(committeeSize: number): number {
    return peerlistFloorThreshold(committeeSize, quorumThreshold(committeeSize))
}

/**
 * The pool the secretary judges its list from: its merged pool without the
 * transactions enough members reported they could not forge of an earlier
 * list at this height (see untakenTxs). They stay pooled for later blocks.
 */
export function withoutUntaken<T extends { hash: string }>(
    height: number,
    pool: T[],
    needed?: number,
): T[] {
    if (!hasUntakenReports(height)) return pool
    needed ??= untakenReportsNeeded(getSharedState.shardSize)
    const untaken = untakenTxs(height, needed)
    if (untaken.size === 0) return pool
    const kept = pool.filter(tx => !untaken.has(tx.hash))
    if (kept.length < pool.length) {
        log.warning(
            `[releasedTxSet] Block ${height}: our list leaves out ${pool.length - kept.length} pooled tx(s) that ${needed} or more members could not forge in an earlier attempt at this height`,
        )
    }
    return kept
}

/**
 * How many times the secretary releases the list of its own pool at one
 * height. A height is tried again only when an attempt ended without a
 * block. The second list already leaves out what a member reported it
 * could not forge of the first (see withoutUntaken). After this many, the
 * secretary releases the empty list, which every member can forge whatever
 * its pool holds: the block then takes no transaction, and the pooled ones
 * wait for the next height. Members take the empty list like any other, so
 * this needs no agreement between them.
 * Counted in memory, on the node that releases: a restarted secretary, or
 * another member acting as secretary, starts again.
 */
export const OWN_LIST_RELEASES_PER_HEIGHT = 2
let ownListReleases = { height: -1, count: 0 }

/** The list the secretary releases for `height`, given what its pool gave. */
export function listToRelease(height: number, own: string[]): string[] {
    if (ownListReleases.height !== height) {
        ownListReleases = { height, count: 0 }
    }
    if (own.length === 0) return own
    ownListReleases.count += 1
    if (ownListReleases.count <= OWN_LIST_RELEASES_PER_HEIGHT) return own
    log.warning(
        `[releasedTxSet] Block ${height}: ${OWN_LIST_RELEASES_PER_HEIGHT} lists were released at this height without a block; releasing the empty list`,
    )
    return []
}

// eslint-disable-next-line @typescript-eslint/naming-convention
export function __resetOwnListReleases(): void {
    ownListReleases = { height: -1, count: 0 }
}

/**
 * The transactions a round found failed, which leave this member's pool
 * with the block: the ones its own judgement failed, whichever list the
 * block is forged from, and the ones the released list's judgement failed.
 */
export function failedOfRound(
    own: BlockTransactions,
    forged: BlockTransactions | null,
): FailedTranscation[] {
    return forged && forged !== own
        ? [...own.failedTxs, ...forged.failedTxs]
        : [...own.failedTxs]
}

/** What a round's manager holds for the member that takes the released list. */
export interface ReleasedSetRound {
    /** The list this member judged from its own pool, recorded before phase 4. */
    ownTxSet: string[] | null
    /** The round's list: our own if we are the secretary, else as received. */
    resolveTxSet(): string[] | null
    /** Whether this member releases the round's list. */
    checkIfWeAreSecretary?(): boolean
}

/**
 * The transactions a member forges block `height` from: the ones the
 * secretary released for the round.
 *
 * `own` is what the member judged from its own pool. It is recorded on the
 * round and held for it, so this node serves and forges those rows whatever
 * its pool takes in from here on. `reportPhase` reports phase 4 and returns
 * once the secretary's greenlight, which carries the secretary's list, has
 * arrived. When the two are the same list, `own` is forged as it is, once
 * its staking txs pass the same check as a rebuilt list's (refuseSeats).
 * Otherwise the released list is rebuilt from the rows this node holds and
 * the committee (`sources`, read after the phase, the secretary first).
 * Transactions of the member's own pool that the list leaves out stay
 * pooled. The secretary records the list it releases (see listToRelease),
 * and forges that one like every member.
 *
 * `txs` is null when no list arrived or the member cannot forge it; the
 * caller decides what the attempt still signs.
 */
export async function takeReleasedSet(
    height: number,
    own: BlockTransactions,
    round: ReleasedSetRound,
    reportPhase: () => Promise<unknown>,
    sources: () => Peer[],
): Promise<TakenSet> {
    const ownSet = own.txs.map(tx => tx.hash)
    round.ownTxSet = round.checkIfWeAreSecretary?.()
        ? listToRelease(height, ownSet)
        : ownSet
    holdRoundTxs(height, round.ownTxSet, own.txs)
    await reportPhase()

    const released = round.resolveTxSet()
    if (!released) return { txs: null, untaken: [] }
    if (sameTxSet(released, ownSet)) {
        return (await refuseSeats(height, own.txs)) ?? { txs: own, untaken: [] }
    }
    log.info(
        `[releasedTxSet] Block ${height}: forging the ${released.length} released txs; our own pool gave ${ownSet.length}`,
    )
    return await rebuildReleasedSet(height, released, sources())
}
