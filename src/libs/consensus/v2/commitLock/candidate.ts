import type { RPCResponse } from "@kynesyslabs/demosdk/types"
import Mempool from "src/libs/blockchain/mempool"
import {
    loadSigningRecord,
    type SigningRecord,
} from "src/libs/identity/signingRecord"
import type Peer from "src/libs/peer/Peer"
import { getSharedState } from "src/utilities/sharedState"
import log from "src/utilities/logger"
import type { CommittedReport } from "../routines/committedBlock"
import {
    filterMempoolByNonce,
    asPending,
    filterMempoolByRefBlock,
    type FailedTranscation,
    type MempoolTransaction,
} from "../routines/mempoolFilters"
import { isRound, roundAheadRefusal } from "./domain"
import { getNetworkTimestamp } from "src/libs/utils/calibrateTime"
import { readLockReply, fetchLocks, type ReportedLock } from "./getLock"
import { CommitLockError, type CommitLock, type LockInputs, lockAt } from "./lockStore"
import { committeePeers } from "./precommit"
import { blockCapsRefusal, DEFAULT_BLOCK_CAPS } from "../routines/blockCaps"
import { leaveOutRefusedPqcTxs } from "../routines/blockTransactions"
import { blockCapsActive } from "src/forks/blockCapsGate"
import { formBlock } from "../routines/createBlock"
import { isForkActive } from "src/forks/forkGates"
import { identityQuorumActive } from "src/forks/identityQuorumGate"
import { closePrevotes, withLockMutex } from "./roundState"
import { fetchTxsInBatches } from "src/libs/blockchain/routines/txBatchFetch"

/**
 * One block this attempt may prevote, with every set of inputs reported
 * for it: a member could serve a real proof of lock with inputs that do
 * not rebuild the block, so each is tried and the hash decides.
 */
export interface RebuildOption<P = Peer> {
    origin: "lock" | "pol"
    hash: string
    round: number
    pol: CommitLock["pol"]
    variants: LockInputs[]
    /** Members that reported the block, to fetch missing transactions from. */
    sources: P[]
}

function sameInputs(a: LockInputs, b: LockInputs): boolean {
    return JSON.stringify(a) === JSON.stringify(b)
}

function addVariant(variants: LockInputs[], inputs: LockInputs): void {
    if (!variants.some(v => sameInputs(v, inputs))) variants.push(inputs)
}

/**
 * Candidates in the order the attempt tries them (step 1 of a round).
 * Locked on X at round p: X and proofs above p for other blocks. The
 * secretary ranks all by proof round after merging reports for X. A locked member
 * never falls back to a fresh block. Unlocked: the reported blocks by
 * round, highest first, and the caller forges a fresh block when none of
 * them can be rebuilt.
 */
export function chooseCandidates<P>(
    ownLock: CommitLock | null,
    reported: ReportedLock<P>[],
    secretaryChoice = true,
): RebuildOption<P>[] {
    const byHash = new Map<string, RebuildOption<P>>()
    for (const lock of reported) {
        const option = byHash.get(lock.hash)
        if (!option) {
            byHash.set(lock.hash, {
                origin: "pol",
                hash: lock.hash,
                round: lock.round,
                pol: lock.pol,
                variants: [lock.inputs],
                sources: [lock.source],
            })
            continue
        }
        if (lock.round > option.round) option.pol = lock.pol
        option.round = Math.max(option.round, lock.round)
        addVariant(option.variants, lock.inputs)
        if (!option.sources.includes(lock.source)) {
            option.sources.push(lock.source)
        }
    }
    const byRound = (a: RebuildOption<P>, b: RebuildOption<P>) =>
        b.round - a.round || (a.hash < b.hash ? -1 : a.hash > b.hash ? 1 : 0)

    if (!ownLock) return [...byHash.values()].sort(byRound)

    const above = [...byHash.values()]
        .filter(o => o.hash !== ownLock.hash && o.round > ownLock.round)
    const same = byHash.get(ownLock.hash)
    const own: RebuildOption<P> = {
        origin: "lock",
        hash: ownLock.hash,
        round: Math.max(ownLock.round, same?.round ?? 0),
        pol: same && same.round > ownLock.round ? same.pol : ownLock.pol,
        variants: [ownLock.inputs],
        sources: same ? [...same.sources] : [],
    }
    for (const v of same?.variants ?? []) addVariant(own.variants, v)
    // Before released lists each member tries its own hash last.
    return secretaryChoice ? [...above, own].sort(byRound) : [...above.sort(byRound), own]
}

export interface RetryCandidates {
    /** Whether our own lock binds this height: no fresh block then. */
    locked: CommitLock | null
    /**
     * Why the height binds us although no lock file does: the signing
     * record holds a precommit at it or above. No fresh block then either.
     */
    bound: string | null
    options: RebuildOption[]
    committed: CommittedReport[]
}

/**
 * The candidates a precommit known only from the signing record allows.
 * The record holds the lost lock's block and round, but not the inputs
 * that rebuild it, so that block is taken only as a member reports it.
 * Above this height nothing is safe to prevote: our head is behind a
 * height we already voted at.
 */
export function chooseRecordBoundCandidates<P>(
    record: SigningRecord,
    height: number,
    reported: ReportedLock<P>[],
    secretaryChoice = true,
): RebuildOption<P>[] {
    if (record.height > height) return []
    const options = chooseCandidates(null, reported)
    const eligible = options.filter(o => o.hash === record.hash || o.round > record.timestamp)
    const same = eligible.find(o => o.hash === record.hash)
    if (same) {
        same.origin = "lock"
        if (!secretaryChoice) return [...eligible.filter(o => o !== same), same]
    }
    return eligible
}

export interface PhaseCandidate {
    height: number
    parent: string
    attempt: number
    secretary: string
    lock: Pick<CommitLock, "height" | "hash" | "round" | "pol" | "inputs"> | null
    reporter?: string
}

async function localBounds(height: number) {
    // Under the mutex, so no precommit for the previous attempt can be
    // signed once the candidate of this one is being chosen.
    await withLockMutex(() => closePrevotes())

    const genesisHash = getSharedState.genesisBlockHash
    if (!genesisHash) {
        throw new Error("genesis block hash is not loaded")
    }
    const identityFile = getSharedState.identityFile
    const locked = lockAt(identityFile, genesisHash, height)
    // Under the fork the record holds only precommits, each signed after
    // its lock was written: a record at this height without a lock that
    // binds it means the lock file was lost or replaced by an older copy,
    // and the lock it held still binds us.
    let record: SigningRecord | null = null
    if (!locked) {
        const last = loadSigningRecord(identityFile)
        if (last && last.genesisHash === genesisHash && last.height >= height) {
            record = last
        }
    }
    return { locked, record }
}

/** Only the released option may be rebuilt, including when our lock matches. */
export async function releasedCandidate(
    value: unknown,
    height: number,
    attempt: number,
    committee: string[],
    secretary: Peer,
): Promise<RetryCandidates> {
    const proposal = value as PhaseCandidate
    if (!secretary || !proposal || proposal.height !== height || proposal.parent !== getSharedState.lastBlockHash ||
        proposal.secretary !== secretary.identity || !committee.includes(secretary.identity) ||
        proposal.attempt !== attempt || !isRound(attempt) || roundAheadRefusal(attempt, getNetworkTimestamp())) {
        throw new CommitLockError("Invalid phase 4 candidate")
    }
    const { locked, record } = await localBounds(height)
    const result: RetryCandidates = { locked, options: [], bound: null, committed: [] }
    if (proposal.lock === null) {
        if (locked || record) throw new CommitLockError("Fresh candidate conflicts with local bound")
        return result
    }
    const proof = await readLockReply(
        { result: 200, response: "", require_reply: false, extra: { lock: proposal.lock } },
        height, committee, secretary,
    )
    if (!proof || proof.inputs.previousHash !== proposal.parent) {
        throw new CommitLockError("Invalid phase 4 proof or parent")
    }
    const bound = locked ?? record
    const floor = locked?.round ?? record?.timestamp
    if (bound && (bound.height !== height || (bound.hash !== proof.hash && proof.round <= floor))) {
        throw new CommitLockError(`Candidate ${proof.hash} round ${proof.round} conflicts with bound on ${bound.hash} at height ${height}`)
    }
    const reporter = proposal.reporter && proposal.reporter !== secretary.identity
        ? committeePeers(committee).find(p => p.identity === proposal.reporter) : undefined
    result.options.push({
        origin: bound?.hash === proof.hash ? "lock" : "pol",
        hash: proof.hash, round: proof.round, pol: proof.pol, variants: [proof.inputs],
        sources: reporter ? [secretary, reporter] : [secretary],
    })
    result.bound = "Phase 4 requires the released proof block"
    return result
}

/**
 * Close the previous attempt's prevote and gather what decides this
 * attempt's candidate. The other members' locks are asked for only on a
 * retry or while our own lock or a precommit in the signing record binds
 * the height: on a first attempt nobody can hold a lock at it yet.
 */
export async function gatherRetryCandidates(
    height: number,
    retrying: boolean,
    committee: string[],
    secretaryChoice = true,
): Promise<RetryCandidates> {
    const { locked, record } = await localBounds(height)
    if (!retrying && !locked && !record) {
        return { locked: null, bound: null, options: [], committed: [] }
    }
    if (locked) {
        log.info(
            `[commitLock] Locked on ${locked.hash} at height ${height} (proof of lock round ${locked.round})`,
        )
    }
    let bound: string | null = null
    if (record) {
        bound =
            `the signing record holds a precommit for ${record.hash} at height ${record.height} (round ${record.timestamp}) ` +
            `but no commit lock for height ${height} accounts for it`
        log.error(`[commitLock] ${bound}`)
    }

    const { locks, committed } = await fetchLocks(
        height,
        committee,
        committeePeers(committee),
    )
    const options = record
        ? chooseRecordBoundCandidates(record, height, locks, secretaryChoice)
        : chooseCandidates(locked, locks, secretaryChoice)
    return { locked, bound, options, committed }
}

/**
 * How long one attempt to forge a locked block may spend fetching the txs it
 * lacks, across every candidate and source, and how much of it one source
 * may take. A source serving a row a reply would otherwise hold the height
 * for one call timeout per tx; past these the attempt gives the lock up and
 * the round passes over it.
 */
export const LOCK_REBUILD_FETCH_MS = 20_000
/** Tests shorten `sourceMs`; production keeps 8 s. */
export const lockRebuildTiming = { sourceMs: 8_000 }
const LOCK_REBUILD_CALL_MS = 3_000
const LOCK_REBUILD_MIN_CALL_MS = 500

async function fetchMissingTransactions(
    hashes: string[],
    sources: Peer[],
    held: Map<string, MempoolTransaction> | null,
    deadline: number,
): Promise<void> {
    for (const source of sources) {
        if (deadline - Date.now() < LOCK_REBUILD_MIN_CALL_MS) {
            log.warning(
                `[commitLock] Out of time fetching ${hashes.length} locked txs; giving the rebuild up`,
            )
            return
        }
        const have = new Set(
            (await Mempool.getTransactionsByHashes(hashes)).map(t => t.hash),
        )
        const missing = hashes.filter(h => !have.has(h) && !held?.has(h))
        if (missing.length === 0) return
        const sourceDeadline = Math.min(deadline, Date.now() + lockRebuildTiming.sourceMs)
        // getTxsByHashes serves at most batchSyncTxLimit hashes, and a
        // byte-capped share of them, per call, so a large block is asked
        // for in batches, as sync does.
        await fetchTxsInBatches(
            missing,
            getSharedState.batchSyncTxSize,
            async batch => {
                const left = sourceDeadline - Date.now()
                if (left < LOCK_REBUILD_MIN_CALL_MS) return null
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
                        // A timeout here is this attempt's budget running
                        // out, no verdict on the member asked.
                        {
                            timeoutMs: Math.min(left, LOCK_REBUILD_CALL_MS),
                            offlineOnTimeout: false,
                        },
                    )
                } catch (e) {
                    log.warning(
                        `[commitLock] getTxsByHashes from ${source.identity} failed: ${e instanceof Error ? e.message : String(e)}`,
                    )
                    return null
                }
                if (response?.result === 429 &&
                    (response.extra as any)?.code === "NODE_CALL_BUSY") {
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
                // Admitted only through the mempool's own validation. The
                // per-sender cap does not refuse them: they are the txs the
                // block was voted with, and a peer's later txs may have
                // pushed them out. A settlement batch's proof is left to
                // block apply, and is checked once no lock binds it
                // (Mempool.dropUnprovenBatches). Those only our identity
                // check refuses go to `held`, unpooled.
                await Mempool.receive(
                    served,
                    false,
                    held
                        ? { rebuild: true, held, lockedCandidate: true }
                        : { rebuild: true, lockedCandidate: true },
                )
                return served.map(tx => tx.hash)
            },
            { deadline: sourceDeadline },
        )
    }
}

export interface RebuiltTransactions {
    txs: MempoolTransaction[]
    failedTxs: FailedTranscation[]
    nonce: Awaited<ReturnType<typeof filterMempoolByNonce>>
    /**
     * The txs among them that are not pooled (identityQuorum): the caller
     * pools them once the block has the hash its proof of lock was verified
     * for, and drops them otherwise.
     */
    held: MempoolTransaction[]
}

/**
 * The transactions of a locked or proof-of-lock block, in its order and
 * judged as the fresh path judges them. Null when one is unavailable or
 * the filters would leave one out: the block could not be rebuilt as it
 * was voted.
 *
 * Under identityQuorum a served tx that only this node's own check of its
 * identity proof refuses is taken from the copy served, which is not
 * pooled: the reported inputs are not what the proof of lock covers, so
 * whether the committee voted for the tx is known only once the block
 * rebuilt with it has the proven hash.
 */
/**
 * Where to fetch a block's missing txs from: the members that reported it
 * first, then the rest of the committee. A tx the holders lost may still
 * sit with a member that never locked, or with the secretary.
 */
export function rebuildSources(reporters: Peer[], committee: Peer[]): Peer[] {
    const asked = new Set(reporters.map(p => p.identity))
    return [...reporters, ...committee.filter(p => !asked.has(p.identity))]
}

export async function rebuildTransactions(
    height: number,
    inputs: LockInputs,
    sources: Peer[],
    lockedHash: string,
    /** When fetching missing txs stops (epoch ms); see LOCK_REBUILD_FETCH_MS. */
    fetchDeadline: number = Date.now() + LOCK_REBUILD_FETCH_MS,
): Promise<RebuiltTransactions | null> {
    if (inputs.previousHash !== getSharedState.lastBlockHash) {
        log.warning(
            `[commitLock] Inputs for height ${height} extend ${inputs.previousHash}, not our head ${getSharedState.lastBlockHash}`,
        )
        return null
    }
    const hashes = inputs.orderedTransactions
    if (new Set(hashes).size !== hashes.length) return null
    // A block over the caps is one no honest member forges; not worth
    // fetching, and not to be prevoted.
    const capped = blockCapsActive(height)
    if (capped && hashes.length > DEFAULT_BLOCK_CAPS.maxTxs) {
        log.warning(
            `[commitLock] The block to rebuild at ${height} has ${hashes.length} txs, over the block cap`,
        )
        return null
    }
    // Nothing is fetched or pooled for inputs that do not form the locked block.
    const formed = await formBlock(hashes, inputs.previousHash, height, inputs.peerlist, inputs.timestamp)
    if (formed.hash !== lockedHash) {
        log.warning(`[commitLock] Inputs for height ${height} form ${formed.hash}, not ${lockedHash}`)
        return null
    }
    const served = identityQuorumActive(height)
        ? new Map<string, MempoolTransaction>()
        : null
    if (hashes.length > 0) {
        await fetchMissingTransactions(hashes, sources, served, fetchDeadline)
    }

    const stored =
        hashes.length > 0 ? await Mempool.getTransactionsByHashes(hashes) : []
    const found = new Map(
        stored.map(t => [t.hash, t as unknown as MempoolTransaction]),
    )
    // A pooled row is taken before the copy served.
    const held = [...(served?.values() ?? [])].filter(tx => !found.has(tx.hash))
    for (const tx of held) found.set(tx.hash, tx)
    const ordered: MempoolTransaction[] = []
    for (const hash of hashes) {
        const tx = found.get(hash)
        if (!tx) {
            log.warning(
                `[commitLock] Transaction ${hash} of the block to rebuild at ${height} is unavailable`,
            )
            return null
        }
        tx.blockNumber = height
        ordered.push(tx)
    }
    if (capped) {
        const refusal = blockCapsRefusal(
            ordered,
            isForkActive("osDenomination", height),
        )
        if (refusal) {
            log.warning(
                `[commitLock] The block to rebuild at ${height} has ${refusal}`,
            )
            return null
        }
    }

    const identity = await leaveOutRefusedPqcTxs(asPending(ordered), height)
    const ref = filterMempoolByRefBlock(identity.kept, true)
    const nonce = await filterMempoolByNonce(ref.validTxs)
    const kept = nonce.validTxs.map(t => t.hash)
    if (
        kept.length !== hashes.length ||
        kept.some((h, i) => h !== hashes[i])
    ) {
        log.warning(
            `[commitLock] The block to rebuild at ${height} no longer passes the mempool filters`,
        )
        return null
    }
    return {
        txs: nonce.validTxs,
        failedTxs: [...ref.failedTxs, ...nonce.failedTxs],
        nonce,
        held,
    }
}
