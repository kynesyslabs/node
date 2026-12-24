import Transaction from "src/libs/blockchain/transaction"
import getCommonValidatorSeed from "./routines/getCommonValidatorSeed"
import Mempool from "src/libs/blockchain/mempool"
import { recordRefusedForBlock } from "src/libs/blockchain/droppedTransactions"
import { holdSendersToCap } from "src/libs/blockchain/mempoolLimits"
import Block from "src/libs/blockchain/block"
import Chain from "src/libs/blockchain/chain"
import { getSharedState } from "src/utilities/sharedState"
import { Peer, PeerManager } from "src/libs/peer"
import log from "src/utilities/logger"
import { mergeMempools } from "./routines/mergeMempools"
import { type CandidateOptions, createBlock } from "./routines/createBlock"
import { getCommitteeFloor, getEligiblePool } from "./routines/getShard"
import { producerCommits, quorumThreshold } from "./quorum"
import { producerCommitRefusal } from "./routines/committeeCommit"
import { broadcastBlockHash } from "./routines/broadcastBlockHash"
import { getNetworkTimestamp } from "src/libs/utils/calibrateTime"
import SecretaryManager, {
    AbortConsensusError,
    PEERLIST_PHASE,
    SUPERSEDED_ROUND,
} from "./types/secretaryManager"
import {
    BlockInvalidError,
    ErrorCode,
    ForgingEndedError,
    NotInShardError,
} from "@/errors"
import HandleGCR, {
    type BlockClock,
    type PendingGCRWrite,
} from "src/libs/blockchain/gcr/handleGCR"
import { StateReadError } from "src/libs/blockchain/gcr/stateReadError"
import {
    CommittedBlockFollowUpError,
    stopAfterCommittedBlockFailure,
} from "src/libs/blockchain/committedBlockError"
import L2PSConsensus from "@/libs/l2ps/L2PSConsensus"
import { BroadcastManager } from "@/libs/communications/broadcastManager"
import {
    assertNoUnreconciledGcrState,
    fastSync,
    syncLock,
    unreconciledGcrBlockNumber,
    waitForPeerStatus,
} from "@/libs/blockchain/routines/Sync"
import { isNetworkAhead } from "./routines/networkAheadVeto"
import {
    adoptBeforeRetry,
    adoptBlockFromPeers,
    type CommittedReport,
    peekFailedRound,
    probeCommitteeForHeight,
    recordFailedRound,
} from "./routines/committedBlock"
import {
    forkScheduleAbstainReason,
    shouldLogForkScheduleAbstain,
} from "./routines/forkScheduleAbstain"
import {
    ensureWindowChecked,
    onShardMemberUnresponsive,
} from "@/libs/peer/routines/forkScheduleWatch"
import {
    filterMempoolByRefBlock,
    type FailedTranscation,
    type MempoolTransaction,
} from "./routines/mempoolFilters"
import { signedReferenceBlock } from "@/libs/blockchain/referenceBlockWindow"
import { TRANSACTION_STATUS } from "@/utilities/constants"
import Hashing from "@/libs/crypto/hashing"
import { orderDeterministically } from "./routines/deterministicOrder"
import {
    type BlockTransactions,
    judgeBlockTransactions,
} from "./routines/blockTransactions"
import {
    failedOfRound,
    takeReleasedSet,
    withoutUntaken,
} from "./routines/releasedTxSet"
import { endRoundTxs, holdRoundTxs, noteOwnUntakenTxs, noteUntakenReport } from "./routines/roundTxs"
import { LAST_PHASE, TX_SET_PHASE } from "./types/validationStatusTypes"
import { blockCapsActive } from "@/forks/blockCapsGate"
import { releasedTxSetActive } from "@/forks/releasedTxSetGate"
import {
    noteOffers,
    offerOrder,
    settleIdentityQuorum,
    sittingOutSince,
} from "./routines/identityQuorum"
import { proofJudgedAtAdmissionOnly } from "src/libs/blockchain/validation/identityProofKind"
import { identityQuorumActive } from "@/forks/identityQuorumGate"
import { l2psSettlementActive } from "@/forks/l2psSettlementGate"
import { isForkActive } from "@/forks/forkGates"
import { l2psOffAt } from "@/forks/l2psGate"
import {
    MAX_NONCE_TRACE_ACCOUNTS,
    NONCE_TRACE_ATTR_KEY,
    assertForgedNonceTrace,
    buildNonceTrace,
    debugAssertionsEnabled,
    noncesAfterApply,
    readNonces,
} from "@/libs/debug/nonceTrace"
import { markStep } from "@/utilities/loopScheduler"
import {
    DoubleSignError,
    SigningRecordError,
} from "@/libs/identity/signingRecord"
import { readLockReply } from "./commitLock/getLock"
import { commitLockActive, isRound, roundAheadRefusal } from "./commitLock/domain"
import { CommitLockError, type LockInputs } from "./commitLock/lockStore"
import { FinalityCommitmentError } from "src/libs/blockchain/finality/commitments"
import {
    gatherRetryCandidates,
    releasedCandidate,
    type PhaseCandidate,
    rebuildSources,
    rebuildTransactions,
    LOCK_REBUILD_FETCH_MS,
    type RebuiltTransactions,
} from "./commitLock/candidate"
import { broadcastPrecommit, committeePeers, lockAndPrecommit } from "./commitLock/precommit"
import { waitForProofOfLock } from "./commitLock/votes"
import { latestPrevote, withLockMutex } from "./commitLock/roundState"
import { CosignTimestampError } from "./routines/cosignTimestamp"

export type { FailedTranscation } from "./routines/mempoolFilters"

type TxHash = string
const whitelistedCodes = new Set<ErrorCode>([ErrorCode.TX_NONCE_INVALID_HIGH])

/* INFO
# Semaphore system

 The consensus routine is the main function that runs the consensus algorithm.
 Within the consensus routine there is a secretary system that ensure the shard
 to have a common state and to avoid race conditions such as node desynchronization.

 The secretary node is chosen as the first node in the shard, and it cordinates the
 progression of the consensus routine.
 
 For each important step of the consensus routine, the local node will broadcast a
 message to the secretary to inform them that the step has been completed. When all
 nodes have completed the step, the secretary will send a message to the shard
 to inform them that the step has been completed and they can continue with the next step.
 
 This way we ensure that the shard will have a common state and will be able to
 continue the consensus routine.

 For example, the SecretaryManager is initialized at the beginning of the consensus routine
 and the local status is updated to reflect that we are in consensus loop. Then the node 
 will send a message to the secretary to inform them that we are in consensus loop.
 Prior to continue the consensus routine, the local node will wait that also the
 other nodes in the shard are in consensus loop by waiting for the secretary to send
 a message (greenlight) to continue the consensus routine.
*/

export const txMap: Map<TxHash, MempoolTransaction> = new Map()

/**
 * The main consensus routine calling all the subroutines.
 */
export async function consensusRoutine(): Promise<void> {
    if (!getSharedState.runMainLoop) return
    if (isConsensusAlreadyRunning()) {
        log.warning(
            "[consensusRoutine] Consensus loop already running: keeping it running (returning)",
            false,
        )
        getSharedState.startingConsensus = false
        return
    }
    let blockRef = getSharedState.lastBlockNumber + 1
    const manager = SecretaryManager.getInstance(blockRef, true)

    // Defining the variables needed for rolling back the GCREdits
    let exitReason = ""
    let releaseSyncLock: (() => void) | null = null
    const successfulTxs: TxHash[] = []
    const failedTxs: FailedTranscation[] = []

    const blockTxs: MempoolTransaction[] = []
    const blockAttrs: Record<string, any> = {}
    const traceEnabled = debugAssertionsEnabled()
    // The block's state, held in memory until the block commits it.
    let pendingGCR: PendingGCRWrite | undefined

    try {
        log.only("[consensusRoutine] Initializing the consensus state")
        await initializeConsensusState()

        markStep("consensus", "fastSync")
        const { latestChainBlock, ourLatestBlock } = await fastSync(
            [],
            "consensusRoutine",
        )

        if (latestChainBlock !== ourLatestBlock) {
            log.error(
                "[consensusRoutine] Latest chain block is not equal to our latest block, exiting",
            )
            return
        }

        if (await gcrDriftBlocksRound(blockRef)) return

        // A node that restarted inside the window has not compared its schedule
        // yet, and the block-driven watch would only run it after the first round.
        await ensureWindowChecked(getSharedState.lastBlockNumber)

        // Placed after fastSync so an abstaining node keeps pulling blocks and
        // can rejoin; before the shard is initialised so it neither forges nor votes.
        const abstainReason = forkScheduleAbstainReason()
        if (abstainReason !== null) {
            if (shouldLogForkScheduleAbstain()) {
                log.error(
                    `[consensusRoutine] Abstaining from block ${blockRef}, not forging or voting: ${abstainReason}`,
                )
            }
            return
        }

        markStep("consensus", "waitForPeerStatus")
        const peersReady = await waitForPeerStatus()
        if (!peersReady) {
            log.warn(
                "[consensusRoutine] Peers ahead of us, aborting this round",
            )
            return
        }

        if (getSharedState.lastBlockNumber + 1 !== blockRef) {
            log.warn(
                `[consensusRoutine] Head moved to ${getSharedState.lastBlockNumber} while preparing block ${blockRef}`,
            )
            return
        }

        // Read before the adoption check consumes the failed round: under
        // commitLock a retry first asks the committee for its locks.
        const retrying = peekFailedRound(blockRef)

        markStep("consensus", "checkBeforeRetry")
        if (
            await adoptionSucceeded(blockRef, () => adoptBeforeRetry(blockRef))
        ) {
            log.warn(
                `[consensusRoutine] Block ${blockRef} was committed by a member of the failed round; adopted it instead of retrying`,
            )
            return
        }

        log.only("[consensusRoutine] Consensus state initialized")

        // await fastSync([], "consensusRoutine")
        // Initialize the consensus state and check if the local node is in the shard
        // INFO: We won't use the shard returned by initializeShard
        // as it can change through the consensus routine
        // INFO: CONSENSUS ACTION 1: Initialize the shard
        markStep("consensus", "initializeShard")
        await initializeShard(blockRef)
        blockRef = manager.shard.blockRef

        preventForgingEnded(blockRef)
        log.only(`Forgin block: ${manager.shard.blockRef}`)
        log.only("[consensusRoutine] We are in the shard, creating the block")
        log.only(
            `[consensusRoutine] shard: ${JSON.stringify(
                manager.shard.members.map(m => m.connection.string),
                null,
                2,
            )}`,
            false,
        )

        // if we have less than shard size of nodes, abort the consensus routine
        if (manager.shard.members.length < getCommitteeFloor()) {
            log.error(
                "[consensusRoutine] Less than shard size of nodes, aborting consensus routine",
            )
            return
        }

        // INFO: Broadcast our validation phase to the secretary
        markStep("consensus", "updateValidatorPhase:1")
        await updateValidatorPhase(1, blockRef)
        preventForgingEnded(blockRef)
        // synchronize and average the time
        // NOTE: Instead of averaging the time, we'll use the secretary timestamp
        // await synchronizeAndAverageTime(shard)

        // INFO: CONSENSUS ACTION 2: Merge and order the mempools with the mempool lock
        log.only("[consensusRoutine] Merging and ordering the mempools...")
        markStep("consensus", "mergeAndOrderMempools")
        const { txs: mergedMempool, peerlist: mergedPeerlist } =
            await mergeAndOrderMempools(
                manager.shard.members,
                manager.shard.blockRef,
            )

        // Under blockCaps the block takes a bounded share of the pool; the
        // rest stays pooled for later blocks.
        const capped = blockCapsActive(blockRef)
        // Under releasedTxSet the block is forged from the list the
        // secretary released for the round, not from each member's own
        // pool. The secretary's list leaves out what a member could not
        // forge of its last list at this height.
        const released = releasedTxSetActive(blockRef)
        const pool =
            released && manager.checkIfWeAreSecretary()
                ? withoutUntaken(blockRef, mergedMempool)
                : mergedMempool
        const own = await judgeBlockTransactions(pool, blockRef, {
            capped,
            osDenominationActive: isForkActive("osDenomination", blockRef),
        })
        const lockOn = commitLockActive(blockRef)
        const sharedCandidate = lockOn && released
        const leader = sharedCandidate && manager.checkIfWeAreSecretary()
        let prepared: Awaited<ReturnType<typeof forgeLockedCandidate>> = null
        let preparedRound: number
        if (leader) {
            preparedRound = manager.blockTimestamp
            const secretary = manager.candidateSecretary()
            if (!secretary || !manager.boundCommittee?.includes(secretary.identity) ||
                !isRound(preparedRound) || roundAheadRefusal(preparedRound, getNetworkTimestamp())) {
                throw new AbortConsensusError("Invalid phase 4 secretary or round")
            }
            prepared = await forgeLockedCandidate(
                blockRef, retrying, preparedRound, manager.boundCommittee, manager,
            )
            preventForgingEnded(blockRef)
            // Members fetch the proof block from us even when our fresh list omits its rows.
            if (prepared?.lock) {
                holdRoundTxs(blockRef, prepared.lock.inputs.orderedTransactions, prepared.txs.txs)
            }
            const proposal: PhaseCandidate = {
                height: blockRef, parent: getSharedState.lastBlockHash, attempt: preparedRound,
                secretary: secretary.identity, lock: prepared?.lock ?? null, reporter: prepared?.reporter,
            }
            if (!manager.keepCandidate(proposal)) throw new AbortConsensusError("Phase 4 candidate changed")
        }
        // Null when this member cannot forge the round's list: it then
        // prevotes only a block its lock binds (see below).
        const judged = released
            ? await releasedSetOfRound(blockRef, own)
            : own
        failedTxs.push(...failedOfRound(own, judged))
        let resNonce = (judged ?? own).nonce
        if (capped && judged === own && own.txs.length < pool.length) {
            log.info(
                `[consensusRoutine] Block ${blockRef} takes ${own.txs.length} of ${pool.length} pooled txs (block caps)`,
            )
        }

        // Write final mempool used to forge the block
        blockTxs.push(...(judged?.txs ?? []))

        // Generate map of txs by hash
        for (const tx of blockTxs) {
            txMap.set(tx.hash, tx)
        }

        preventForgingEnded(blockRef)

        log.only(`[consensusRoutine] Our mempool size: ${blockTxs.length}`)
        log.only(
            `[consensusRoutine] Our mempool: ${JSON.stringify(
                blockTxs.map(tx => tx.hash),
                null,
                2,
            )}`,
        )

        // REVIEW Re-merge the mempools anyway to get the correct mempool from the whole shard
        // const mempool = await mergeAndOrderMempools(manager.shard.members)

        // INFO: At this point, we should have the secretary block timestamp
        // if we're connected to the secretary and recieved atleast one successful request from them
        if (!manager.blockTimestamp) {
            log.error(
                "[CONSENSUS ROUTINE] Secretary block timestamp not received yet, requesting it ...",
            )
            markStep("consensus", "getSecretaryBlockTimestamp")
            const blockTimestamp = await manager.getSecretaryBlockTimestamp()
            preventForgingEnded(blockRef)

            if (!blockTimestamp) {
                log.error(
                    "[CONSENSUS ROUTINE] Block timestamp could not be resolved, exiting the consensus routine",
                )
                exitReason = "blockTimestampNotReceived"
                return
            }
        }

        // INFO: CONSENSUS ACTION 5: Forge the block
        markStep("consensus", "forgeBlock")
        // The round is the secretary timestamp as forging starts; a later
        // greenlight may move blockTimestamp, but not this attempt's round.
        const round = manager.blockTimestamp
        let block: Block | null = null
        if (lockOn) {
            if (sharedCandidate && (!manager.candidateSecretary() || leader !== manager.checkIfWeAreSecretary() ||
                (leader && preparedRound !== round))) {
                throw new AbortConsensusError("Phase 4 secretary or round changed")
            }
            const rebuilt = leader ? prepared : await forgeLockedCandidate(
                blockRef, retrying, round, manager.boundCommittee, sharedCandidate ? manager : undefined,
            )
            if (rebuilt) {
                block = rebuilt.block
                blockTxs.length = 0
                blockTxs.push(...rebuilt.txs.txs)
                failedTxs.length = 0
                failedTxs.push(...rebuilt.txs.failedTxs)
                resNonce = rebuilt.txs.nonce
                txMap.clear()
                for (const tx of blockTxs) {
                    txMap.set(tx.hash, tx)
                }
            }
        }
        if (!block) {
            if (!judged) {
                // No lock binds a block and the round's list is not one we
                // can forge: nothing is prevoted in this attempt. The last
                // phase is still reported, naming what we could not forge,
                // so the round ends on its reports instead of the
                // secretary's timeout, and we leave it with the committee.
                await updateValidatorPhase(LAST_PHASE, blockRef)
                throw new AbortConsensusError(
                    `Cannot forge the transaction list released for block ${blockRef}; not prevoting in this attempt`,
                )
            }
            // The captured round, not blockTimestamp again: the lock
            // exchange above awaits, and the content timestamp must equal
            // the round the block is prevoted in.
            block = await forgeBlock(
                blockTxs,
                round,
                mergedPeerlist,
                lockOn ? { round, checkRelease: sharedCandidate ? releaseCheck(manager, round) : undefined } : {},
            ) // NOTE The GCR hash is calculated here and added to the block
        }
        preventForgingEnded(blockRef)
        if (await isNetworkAhead("preVote")) {
            throw new AbortConsensusError(
                "Network is ahead of us, aborting before voting on the block",
            )
        }

        // INFO: CONSENSUS ACTION 6: Vote on the block
        const responsiveMembers = manager.shard.members.filter(
            m =>
                !manager.unresponsiveMembers.has(m.identity) &&
                (m.connection.string !== "" || m.isLocalNode),
        )
        markStep("consensus", "voteOnBlock")
        const [pro, con, committed, lastGate] = await voteOnBlock(
            block,
            responsiveMembers,
            lockOn,
        )

        // Checked before our own tally: even with a quorum for our block, a
        // member holding a certified block at this height means ours would be
        // the second one.
        if (await adoptReportedCommit(blockRef, committed)) {
            throw new ForgingEndedError(
                `[consensusRoutine] Block ${blockRef} was already committed by a shard member; adopted it`,
            )
        }

        // A bound committee member that is offline is a missing vote, not a
        // smaller committee.
        const committee = manager.boundCommittee
        const committeeSize = committee
            ? committee.length
            : manager.shard.members.length

        // Under commitLock the prevotes only lock: the block is certified
        // by one round's precommits, and that block is the one committed.
        let certified: Block | null = null
        if (lockOn) {
            certified = await precommitPhase(block, round, committee)
            block = certified
            // The last gate ran beside the precommits; its outcome still decides the round.
            await lastGate
        }

        // Check if the block is valid
        if (lockOn ? certified !== null : isBlockValid(pro, committeeSize)) {
            const refusal = await producerCommitRefusal(
                block,
                committee,
                getSharedState.shardSize,
            )
            if (refusal) {
                throw new AbortConsensusError(refusal)
            }

            markStep("consensus", "syncLock.acquire")
            releaseSyncLock = await syncLock.acquire()

            const existingBlock = await Chain.getBlockByNumber(blockRef)
            if (existingBlock) {
                throw new ForgingEndedError(
                    `[consensusRoutine] Block ${blockRef} was already applied via sync, exiting`,
                )
            }

            // A pool validator already reporting a different block at this
            // height means a competing variant is on the network; abort
            // before committing ours
            const conflictingPeers =
                PeerManager.getInstance().getConflictingBlockPeers(
                    blockRef,
                    block.hash,
                    new Set(await getEligiblePool(blockRef - 1)),
                )
            if (conflictingPeers.length > 0) {
                log.error(
                    `[consensusRoutine] ${conflictingPeers.length} pool peer(s) already report block ${blockRef} with a different hash`,
                )
                throw new ForgingEndedError(
                    `[consensusRoutine] Block ${blockRef} already exists on the network, exiting`,
                )
            }

            // Filter out failed txs (from the nonce filter)
            const toApplyTxs = blockTxs.filter(
                tx => tx.status !== TRANSACTION_STATUS.FAILED,
            )

            // Filter out expired txs
            const refRes = filterMempoolByRefBlock(toApplyTxs)
            if (refRes.failedTxs.length > 0) {
                for (const failed of refRes.failedTxs) {
                    const tx = txMap.get(failed.txhash)
                    if (tx) {
                        tx.status = TRANSACTION_STATUS.FAILED
                        tx.attrs = {
                            code: failed.code,
                            message: failed.message,
                            reference_block: signedReferenceBlock(tx) ?? tx.reference_block,
                            ...(failed.attrs ?? {}),
                        }
                    }
                }
            }

            // NODE_CRITICAL_DEBUG (DO NOT REMOVE COMMENTED OUT CODE):
            // confirm all transaction past this point are not status failed
            const uncleanTxs = refRes.validTxs.filter(
                tx => tx.status === TRANSACTION_STATUS.FAILED,
            )
            if (uncleanTxs.length > 0) {
                log.error("Block trying to apply failed transactions")
                log.error("Unclean txs: " + JSON.stringify(uncleanTxs, null, 2))
                if (debugAssertionsEnabled()) {
                    process.exit(1)
                }
                throw new AbortConsensusError(
                    "Block trying to apply failed transactions",
                )
            }

            const traceAccounts = Array.from(resNonce.nonceAccounts)
            const traceThisBlock =
                traceEnabled &&
                traceAccounts.length <= MAX_NONCE_TRACE_ACCOUNTS
            if (traceEnabled && !traceThisBlock) {
                log.warn(
                    `[DEBUG_ASSERT] Block ${blockRef}: ${traceAccounts.length} nonce accounts, above the trace cap of ${MAX_NONCE_TRACE_ACCOUNTS}; no nonce trace for this block`,
                )
            }
            const startApplyNonces = traceThisBlock
                ? await readNonces(traceAccounts)
                : {}

            // Sync can latch drift between the adoption checks and here; the
            // lock now held keeps it from latching during our apply.
            abortIfGcrStateUnreconciled(blockRef)

            markStep("consensus", "applyGCREdits")
            const applyRes = await applyGCREditsFromMergedMempool(
                refRes.validTxs,
                // The forged block's own time: what syncing nodes will read.
                { height: block.number, timestampSec: block.content.timestamp },
            )
            // A block with no transactions still commits its L2PS proofs
            pendingGCR = applyRes.pending ?? HandleGCR.emptyPendingWrite()

            if (traceThisBlock) {
                const endApplyNonces = noncesAfterApply(
                    pendingGCR,
                    traceAccounts,
                    startApplyNonces,
                )
                const nonceTrace = buildNonceTrace(
                    traceAccounts,
                    resNonce.startFilterNonces,
                    resNonce.projectedEndNonces,
                    startApplyNonces,
                    endApplyNonces,
                )
                blockAttrs[NONCE_TRACE_ATTR_KEY] = nonceTrace

                // A failed tx that spent its nonce moved it like an applied one.
                const appliedHashes = new Set([
                    ...applyRes.appliedTxs,
                    ...(applyRes.nonceChargedTxs ?? []),
                ])
                assertForgedNonceTrace(
                    blockRef,
                    nonceTrace,
                    refRes.validTxs.filter(tx => appliedHashes.has(tx.hash)),
                )
            }

            blockAttrs["gcrAppliedTxCount"] = applyRes.successfulTxs.length
            blockAttrs["gcrAppliedTxsHash"] = Hashing.sha256(
                JSON.stringify(applyRes.successfulTxs),
            )
            blockAttrs["gcrAppliedTxs"] = applyRes.successfulTxs
            block.attrs = blockAttrs

            successfulTxs.push(...applyRes.successfulTxs)
            failedTxs.push(...applyRes.failedTxs)

            if (applyRes.failedTxs.length > 0) {
                log.warn(
                    `[consensusRoutine] Block ${blockRef} contains ${applyRes.failedTxs.length} failed txs`,
                )
                log.error(
                    "Failed txs: " +
                        JSON.stringify(applyRes.failedTxs, null, 2),
                )

                for (const failed of applyRes.failedTxs) {
                    const tx = txMap.get(failed.txhash)
                    if (tx) {
                        tx.status = TRANSACTION_STATUS.FAILED
                        tx.attrs = {
                            code: failed.code,
                            message: failed.message,
                            reference_block: signedReferenceBlock(tx) ?? tx.reference_block,
                            ...(failed.attrs ?? {}),
                        }
                    }
                }
            }

            if (successfulTxs.length > 0) {
                log.info(
                    `[consensusRoutine] Successfully Applied ${successfulTxs.length} transactions`,
                )
                for (const successful of successfulTxs) {
                    const tx = txMap.get(successful)
                    if (tx) {
                        tx.status = TRANSACTION_STATUS.CONFIRMED
                        tx.attrs = {
                            reference_block: signedReferenceBlock(tx) ?? tx.reference_block,
                        }
                    }
                }
            }

            // NODE_CRITICAL_DEBUG (DO NOT REMOVE COMMENTED OUT CODE):
            // confirm all transactions in the block are either confirmed or failed
            const states = new Set<string>([
                TRANSACTION_STATUS.CONFIRMED,
                TRANSACTION_STATUS.FAILED,
            ])
            const untouchedTxs = blockTxs.filter(tx => !states.has(tx.status))
            if (untouchedTxs.length > 0) {
                log.error(
                    "Block contains transactions that are not confirmed or failed",
                )
                log.error(
                    "Untouched txs: " + JSON.stringify(untouchedTxs, null, 2),
                )
                if (debugAssertionsEnabled()) {
                    process.exit(1)
                }
                throw new AbortConsensusError(
                    "Block contains transactions that are not confirmed or failed",
                )
            }

            // Before l2psSettlement only the entry node held these proofs, so
            // only it moved the balances (DEM-816). Under the fork a batch
            // settles inside applyTransactions on every node instead.
            // Under l2psGate none apply: a proof debits the L2 fee with no
            // credit, and the proofs a node holds are its own, not the block's.
            if (!l2psSettlementActive() && !l2psOffAt(blockRef - 1)) {
                // Their edits join the block's pending state and commit with it.
                const l2psStart = Date.now()
                const l2psResult = await L2PSConsensus.applyPendingProofs(
                    blockRef,
                    false,
                    pendingGCR,
                    block.content.timestamp,
                )
                const l2psEnd = Date.now()
                log.only(`[consensusRoutine] L2PS took ${l2psEnd - l2psStart}ms`)

                if (l2psResult.proofsApplied > 0) {
                    log.info(
                        `[consensusRoutine] Applied ${l2psResult.proofsApplied} L2PS proofs with ${l2psResult.totalEditsApplied} GCR edits`,
                    )
                }
                if (l2psResult.proofsFailed > 0) {
                    log.warning(
                        `[consensusRoutine] ${l2psResult.proofsFailed} L2PS proofs failed verification`,
                    )
                }
            }
            log.debug(
                "[consensusRoutine] [result] Block is valid with " +
                    pro +
                    " votes",
            )
            const finalizeStart = Date.now()

            // Call finalizeBlock with final block transactions with updated status
            markStep("consensus", "finalizeBlock")
            await finalizeBlock(
                block,
                blockTxs.map(tx => txMap.get(tx.hash)),
                pendingGCR,
            )
            pendingGCR = undefined

            // Pushed only once inserted, so a receiver fetching the block's
            // transactions from us finds them, and to every member including
            // the signers, whose own tally may have failed.
            BroadcastManager.broadcastNewBlock(block).catch(error =>
                log.error(`[CONSENSUS] block ${block.number} push failed: ${error}`),
            )

            // Keep whitelisted failed txs in mempool for the next consensus round
            const failedTxsToRemove = failedTxs
                .filter(tx => !whitelistedCodes.has(tx.code))
                .map(tx => tx.txhash)

            const txsToRemove = new Set([
                ...failedTxsToRemove,
                ...blockTxs.map(tx => tx.hash),
            ])

            // Remove the rest!
            const removed = await Mempool.removeTransactionsByHashes(Array.from(txsToRemove))
            recordRefusedForBlock(failedTxsToRemove, removed, blockTxs)

            const finalizeEnd = Date.now()
            log.only(
                `[consensusRoutine] Finalize took ${finalizeEnd - finalizeStart}ms`,
            )
            log.only("[consensusRoutine] Block finalized")
        } else {
            log.debug("Block is not valid with " + pro + " votes")
            exitReason = "voteError"
            log.error(
                `[consensusRoutine] [result] Block is not valid with ${pro} votes`,
            )

            // Raising an error to rollback the GCREdits
            throw new BlockInvalidError(
                `[consensusRoutine] [result] Block is not valid with ${pro} votes`,
            )
        }
    } catch (error) {
        // A failed state read leaves this node unable to judge the block;
        // it sits the round out rather than vote on a guess.
        const aborted =
            error instanceof NotInShardError ||
            error instanceof ForgingEndedError ||
            error instanceof StateReadError
        const invalid =
            error instanceof BlockInvalidError ||
            error instanceof AbortConsensusError
        // Disk holds a block memory has not caught up with; only a restart
        // derives memory from disk again.
        const diverged = error instanceof CommittedBlockFollowUpError
        // Any other error also ends only the round: until the block commits
        // nothing is on disk, and exiting would keep this validator out of
        // every later round over a fault that may pass, such as a timed-out
        // query or a dropped peer.
        const unexpected = !aborted && !invalid && !diverged

        if (invalid && getSharedState.lastBlockNumber < blockRef) {
            recordFailedRound(
                blockRef,
                (manager?.shard?.members ?? []).map(m => m.identity),
            )
        }

        if (
            error instanceof NotInShardError &&
            manager?.boundCommittee &&
            manager.shard?.blockRef === blockRef &&
            manager.shard.members.length < getCommitteeFloor() &&
            getSharedState.lastBlockNumber < blockRef
        ) {
            probeCommitteeForHeight(
                blockRef,
                manager.boundCommittee,
                manager.shard.members,
            )
        }

        if (aborted || invalid || unexpected) {
            exitReason = "abortConsensus"
            // Its message is the only record of why the round stopped.
            if (error instanceof AbortConsensusError) {
                log.warning(`[consensusRoutine] ${error.message}`)
            }
            if (aborted) {
                log.error(error)
                log.error("[consensusRoutine] Exiting consensus routine")
            }
            if (unexpected) {
                log.error(
                    `[consensusRoutine] Round for block ${blockRef} failed, sitting it out: ${error}`,
                )
                console.error((error as Error)?.stack ?? error)
            }
            if (manager?.ourValidatorPhase) {
                log.warn(
                    "[consensusRoutine] Aborted consensus routine at phase: " +
                        manager.ourValidatorPhase.currentPhase,
                )
            }
            // The block's state only commits with the block, so a round that
            // ends before the insert leaves nothing on disk to undo.
            if (pendingGCR) {
                log.warn(
                    `[consensusRoutine] Round ended after GCR edits were applied for block ${blockRef}. Dropping the uncommitted state of ${successfulTxs.length} tx(s)`,
                )
                pendingGCR = undefined
            }

            if (
                debugAssertionsEnabled() &&
                error instanceof BlockInvalidError
            ) {
                log.error(
                    `[consensusRoutine] Block ${blockRef} rejected by vote, exiting`,
                )
                process.exit(1)
            }
            return
        }

        // Only a diverged round gets here
        console.error(error)
        console.error((error as Error).stack)
        log.error(`[CONSENSUS] ${error}; shutting down`)
        exitReason = "diverged"
        stopAfterCommittedBlockFailure(error as CommittedBlockFollowUpError)
    } finally {
        markStep("consensus", null)
        releaseSyncLock?.()

        // The round is over: its lists' transactions are the pool's again.
        endRoundTxs(blockRef)
        cleanupConsensusState()
        manager.endConsensusRoutine()

        log.only("[consensusRoutine] Consensus routine ended")

        if (debugAssertionsEnabled()) {
            // NODE_CRITICAL_DEBUG (DO NOT REMOVE COMMENTED OUT CODE):
            // Confirm all transactions in the block, were inserted in the transaction table
            const txs = await Chain.getTransactionsFromHashes(
                blockTxs.map(tx => tx.hash),
            )
            for (const tx of txs) {
                if (tx.blockNumber !== blockRef) {
                    log.error(
                        "Transaction block number mismatch: " +
                            tx.hash +
                            ", expected: " +
                            blockRef +
                            ", got: " +
                            tx.blockNumber,
                    )
                    process.exit(1)
                }
            }

            if (
                !new Set(["blockTimestampNotReceived", "abortConsensus", "diverged"]).has(
                    exitReason,
                ) &&
                txs.length !== blockTxs.length
            ) {
                const diff = blockTxs.filter(
                    tx => !txs.some(t => t.hash === tx.hash),
                )
                log.error(
                    "Transactions not inserted: " +
                        JSON.stringify(
                            diff.map(tx => tx.hash),
                            null,
                            2,
                        ),
                )
                process.exit(1)
            }
        }
    }
}

// SECTION: Consensus functions!

/**
 * Safeguard to prevent multiple consensus loops from running
 *
 * @returns True if the consensus loop is already running, false otherwise
 */
export function isConsensusAlreadyRunning(): boolean {
    if (getSharedState.inConsensusLoop) {
        return true
    }

    return false
}

/**
 * Initialize the consensus state
 */
async function initializeConsensusState(): Promise<void> {
    getSharedState.consensusMode = true
    getSharedState.inConsensusLoop = true
    getSharedState.lastTimestamp = getNetworkTimestamp()
    // Reset the startingConsensus flag
    getSharedState.startingConsensus = false
}

// SECTION Initalizations

/**
 * Initialize the shard and return the shard members
 *
 * @returns The shard members
 */
async function initializeShard(blockRef: number): Promise<Peer[]> {
    const { commonValidatorSeed, lastBlockNumber } =
        await getCommonValidatorSeed()

    const manager = SecretaryManager.getInstance(blockRef)

    if (!manager) {
        throw new ForgingEndedError(
            "Secretary Manager instance for this block has been deleted",
        )
    }

    return await manager.initializeShard(commonValidatorSeed, lastBlockNumber)
}

// SECTION Routines

// /**
//  * Synchronize and average the time between the shard and the local node
//  *
//  * @param shard - The shard members
//  */
// async function synchronizeAndAverageTime(shard: Peer[]): Promise<void> {
//     await fastSync(shard, "synchronizeAndAverageTime")
//     let averageTimestamp = await averageTimestamps(shard)
//     // Strip the decimal part
//     if (!Number.isInteger(averageTimestamp)) {
//         log.warning(
//             "[synchronizeAndAverageTime] Average timestamp is not an integer",
//         )
//         averageTimestamp = Math.round(averageTimestamp)
//     }
//     getSharedState.lastConsensusTime = averageTimestamp
//     // Using the secretary to update the local statuses
//     await updateValidatorPhase(2)
// }

/**
 * Merge and order the mempools between the shard and the local node
 *
 * @param shard - The shard members
 * @returns The ordered transactions
 */
async function mergeAndOrderMempools(
    shard: Peer[],
    blockRef: number,
): Promise<{ txs: MempoolTransaction[]; peerlist: string[] }> {
    // Fetch mempool, check chain for executed txs. Under blockCaps the pool
    // first gives up what the per-sender cap leaves out, as every peer's
    // merge does with the same txs. What stays queued past the cap (our own
    // relay txs, our locked block's txs) is left out of the round, so the
    // round's pool is the one peers holding the same txs keep. Before the
    // cap counts a sender's rows, the pool gives up the genesis rows this
    // block does not take (genesisTxBinding).
    const capped = blockCapsActive(blockRef)
    // The proofs of the batches pooled unchecked for a lock that no longer binds them and, in the first round l2psSettlement is active in after a
    // startup or round whose check did not finish with it active, of every pooled batch: checked before the locks below, which take only the deletes.
    const dropUnproven = await Mempool.judgePooledBatches(blockRef, new Set(latestPrevote()?.open ? latestPrevote()?.inputs.orderedTransactions : []))
    // Seat transactions the background re-judge refused leave here, before
    // the round reads its pool and never during it. Under the commit lock
    // mutex too, so no precommit writes a lock between the check and the
    // deletion; the open prevote's candidate may still be locked by one.
    // Under identityQuorum the identity txs whose proof only admission judges
    // go out whatever their sender holds, since offering one is vouching for
    // it: the rest goes out as a member that holds none of them sends it.
    // The ones that sat an earlier round out go out first, or last once two
    // of this member's vouches brought them no quorum, so the order it vouches
    // in does not leave one behind what arrived after it (see offerOrder).
    const vouching = identityQuorumActive(blockRef)
    const uncapped = vouching ? proofJudgedAtAdmissionOnly : () => false
    const waiting = Mempool.sittingOut
    const preMempool = await withLockMutex(async () => {
        const prevote = latestPrevote()
        const inFlight = new Set(prevote?.open ? prevote.inputs.orderedTransactions : [])
        // Batch deletion takes syncLock before the pool lock, as block apply does.
        await dropUnproven(inFlight)
        return Mempool.lock.runExclusive(async () => {
            await Mempool.applySeatRefusals(blockRef, inFlight)
            await Mempool.dropGenesisRows(blockRef)
            if (capped) await Mempool.capPoolSenders(blockRef)
            const pool = await Mempool.getMempool(blockRef)
            if (!capped) return offerOrder(blockRef, pool, waiting)
            const rest = new Set(holdSendersToCap(pool.filter(tx => !uncapped(tx))).map(tx => tx.hash))
            return offerOrder(blockRef, pool.filter(tx => rest.has(tx.hash) || uncapped(tx)), waiting)
        })
    })

    log.only(`[mergeAndOrderMempools] Pre mempool: ${preMempool.length} txs`)
    const preHashes = preMempool.map(tx => tx.hash)
    const preExisting =
        preHashes.length > 0
            ? await Chain.getExistingTransactionHashes(preHashes)
            : new Set<string>()
    const outboundPool = preMempool.filter(tx => !preExisting.has(tx.hash))

    log.debug("[mergeAndOrderMempools] Sending mempool: " + outboundPool.length)
    log.debug(
        "[mergeAndOrderMempools] Sending mempool: " +
            JSON.stringify(
                outboundPool.map(tx => tx.hash),
                null,
                2,
            ),
    )

    // Our own pool vouches for its identity txs as each peer's request does:
    // by the rows our requests carry.
    if (vouching) noteOffers(blockRef, getSharedState.publicKeyHex, outboundPool)

    // Merge with peers
    await mergeMempools(outboundPool, shard, blockRef)
    await updateValidatorPhase(PEERLIST_PHASE, blockRef)

    // The secretary merges the contributions; members adopt the list it
    // sent with the phase 3 greenlight.
    const manager = SecretaryManager.getInstance(blockRef)
    if (!manager) {
        throw new ForgingEndedError("Secretary manager not found")
    }
    const mergedPeerlist = await manager.resolveMergedPeerlist()
    log.only(
        `[mergeAndOrderMempools] Merged peerlist: ${mergedPeerlist.length} validators`,
    )

    let postPool = await Mempool.getMempool(blockRef)
    if (vouching) {
        // When every merge call was answered before the secretary released
        // the members, every member has seen the same vouchers. A call that
        // failed or timed out can leave its peer without part of the
        // caller's pool, and a release on the secretary's timeout does not
        // wait for a slow member's requests: in such a round members can
        // count different vouchers for a tx, and the next round's requests
        // vouch again. A member vouches for one share of its txs of the
        // kind, in the order its requests carry them (see noteOffers): while
        // it holds more, a peer that missed one of its requests can stop at
        // a different tx than the others until the height moves on. The bar
        // is the one the vote tally is held to (see producerCommits).
        // The vouchers decide the first merge at a height; a later one
        // leaves every tx of the kind out (see settleIdentityQuorum). A
        // block a lock binds is rebuilt with its txs all the same: they
        // stay pooled, and forgeLockedCandidate reads them by hash.
        const committee =
            manager.boundCommittee ??
            manager.shard.members.map(member => member.identity)
        const { adopt, sitsOut, later } = settleIdentityQuorum(
            blockRef,
            committee,
            Math.max(
                quorumThreshold(committee.length),
                quorumThreshold(getSharedState.shardSize),
            ),
        )
        if (adopt.length > 0) {
            await Mempool.receive(adopt, false, { vouched: true })
            postPool = await Mempool.getMempool(blockRef)
        }
        const out = new Set(postPool.filter(sitsOut).map(tx => tx.hash))
        Mempool.sittingOut = sittingOutSince(out, waiting, blockRef, getSharedState.publicKeyHex)
        postPool = postPool.filter(tx => !out.has(tx.hash))
        if (out.size > 0) {
            log.warning(
                `[mergeAndOrderMempools] ${out.size} identity tx(s) sit block ${blockRef} out: ` +
                    (later
                        ? "this is not the first merge at the height"
                        : "fewer than a quorum vouched for them"),
            )
        }
    }
    const postMempool = capped ? holdSendersToCap(postPool) : postPool
    log.only(`[mergeAndOrderMempools] Post mempool: ${postMempool.length} txs`)
    const preChecked = new Set(preHashes)
    const newHashes = postMempool
        .map(tx => tx.hash)
        .filter(h => !preChecked.has(h))
    log.only(`[mergeAndOrderMempools] New hashes: ${newHashes.length}`)
    const newlyExisting =
        newHashes.length > 0
            ? await Chain.getExistingTransactionHashes(newHashes)
            : new Set<string>()

    const existingHashes = preExisting.union(newlyExisting)
    log.only(`[mergeAndOrderMempools] Existing hashes: ${existingHashes.size}`)
    const unexecuted = postMempool.filter(tx => !existingHashes.has(tx.hash))
    const finalMempool = await Mempool.boundSeatTransactions(unexecuted)
    if (finalMempool.length < unexecuted.length) {
        log.info(
            `[mergeAndOrderMempools] Leaving ${unexecuted.length - finalMempool.length} seat txs for a later round`,
        )
    }
    log.only(
        `[mergeAndOrderMempools] Final mempool: ${finalMempool.length} txs`,
    )

    // INFO: Remove existing txs from mempool
    await Mempool.removeTransactionsByHashes(Array.from(existingHashes))

    // Log transaction type breakdown
    const typeCounts: Record<string, number> = {}
    for (const tx of finalMempool) {
        // INFO: Update tx block number to this consensus' block number
        tx.blockNumber = blockRef

        const txType = tx.content.type ?? "unknown"
        typeCounts[txType] = (typeCounts[txType] || 0) + 1
    }

    log.only(
        `[mergeAndOrderMempools] Final mempool: ${finalMempool.length} txs ` +
            `(removed ${existingHashes.size}: pre-merge ${preExisting.size}, delta ${newlyExisting.size})`,
    )

    for (const [type, count] of Object.entries(typeCounts)) {
        log.only(`[mergeAndOrderMempools]   ${type}: ${count}`)
    }

    return {
        txs: orderDeterministically<MempoolTransaction>(finalMempool),
        peerlist: mergedPeerlist,
    }
}

/**
 * Under `releasedTxSet`: the transactions this member forges the round's
 * block from, which are the ones the secretary released with phase 4 (see
 * takeReleasedSet). `own` is what this member judged from its own pool.
 *
 * Null when no list arrived or this member cannot forge it by its own
 * rules. The round then records what it could not forge for its last phase
 * report, and the caller prevotes only a block its commit lock binds.
 */
async function releasedSetOfRound(
    blockRef: number,
    own: BlockTransactions,
): Promise<BlockTransactions | null> {
    const manager = SecretaryManager.getInstance(blockRef)
    if (!manager) {
        throw new ForgingEndedError("Secretary manager not found")
    }
    const taken = await takeReleasedSet(
        blockRef,
        own,
        manager,
        () => updateValidatorPhase(TX_SET_PHASE, blockRef),
        () => {
            // The secretary first: it holds every transaction of its list.
            const secretary = manager.secretary
            return [
                secretary,
                ...manager.shard.members.filter(m => m !== secretary),
            ].filter(
                m =>
                    m &&
                    m.identity !== getSharedState.publicKeyHex &&
                    Boolean(m.connection?.string),
            )
        },
    )
    preventForgingEnded(blockRef)
    manager.untakenTxs = taken.untaken
    // Kept for the height, so the next attempt's secretary hears of them
    // before it makes its list (see the phase 1 report); and counted as our
    // own report should we list at this height
    noteOwnUntakenTxs(blockRef, taken.untaken)
    noteUntakenReport(blockRef, getSharedState.publicKeyHex, taken.untaken)
    return taken.txs
}

/**
 * Apply the GCREdits from the merged mempool using batched entity processing.
 *
 * This optimized version:
 * 1. Pre-filters already-executed txs in a single batch query
 * 2. Batch loads all affected GCRMain entities
 * 3. Processes edits in-memory without per-edit DB operations
 * 4. Returns the outcome as `pending`, committed with the block
 *
 * @param mempool - The mempool
 * @returns The successful and failed GCREdits, and the state to commit
 */
async function applyGCREditsFromMergedMempool(
    mempool: MempoolTransaction[],
    clock: BlockClock,
): Promise<{
    successfulTxs: string[]
    appliedTxs: string[]
    failedTxs: FailedTranscation[]
    pending?: PendingGCRWrite
    nonceChargedTxs?: string[]
}> {
    let failedTxs: FailedTranscation[] = []

    if (mempool.length === 0) {
        return { successfulTxs: [], appliedTxs: [], failedTxs: [] }
    }

    // Filter already-executed txs in single batch query
    const allTxHashes = mempool.map(tx => tx.hash)
    const existingTxHashes =
        await Chain.getExistingTransactionHashes(allTxHashes)

    const pendingTxs = mempool.filter(tx => {
        if (existingTxHashes.has(tx.hash)) {
            failedTxs.push({
                txhash: tx.hash,
                code: ErrorCode.TX_EXISTS,
                message: "Transaction already exists",
            })
            return false
        }

        return true
    })

    if (pendingTxs.length === 0) {
        return { successfulTxs: [], appliedTxs: [], failedTxs }
    }

    if (!getSharedState.runMainLoop) {
        throw new AbortConsensusError("Refusing GCR apply during shutdown")
    }
    const res = await HandleGCR.applyTransactions(pendingTxs, false, clock, {
        defer: true,
    })
    failedTxs = failedTxs.concat(
        res.failedTxs.map(txhash => ({
            txhash: txhash,
            code: ErrorCode.TX_EXECUTE_FAILED,
            message: "Transaction execution failed",
        })),
    )

    // Concat the successful and skipped txs
    const successfulTxsSet = new Set(res.successfulTxs.concat(res.skippedTxs))

    const successfulTxs = []
    for (const tx of pendingTxs) {
        if (successfulTxsSet.has(tx.hash)) {
            successfulTxs.push(tx.hash)
        }
    }

    return {
        successfulTxs,
        appliedTxs: res.successfulTxs,
        failedTxs,
        pending: res.pending,
        nonceChargedTxs: res.nonceChargedTxs,
    }
}

// /**
//  * Apply the GCR operations to the state
//  *
//  * @param mempool - The mempool
//  * @returns The successful and failed GCR operations
//  */
// async function applyGCRForNewBlock(
//     mempool: Transaction[],
// ): Promise<[string[], string[]]> {
//     const successfulTxs: string[] = []
//     const failedTxs: string[] = []
//     for (const tx of mempool) {
//         const operation = await txToGCROperation(tx)
//         const success = await applyGCROperation(operation)
//         if (success) {
//             successfulTxs.push(tx.hash)
//         } else {
//             failedTxs.push(tx.hash)
//         }
//     }

//     log.info(`[consensusRoutine] Successful GCR operations: ${successfulTxs}`)
//     log.info(`[consensusRoutine] Failed GCR operations: ${failedTxs}`)
//     // await updateValidatorStatus("appliedGCR", true, false, true)
//     // Using the secretary to update the local statuses
//     await updateValidatorPhase(4)
//     return [successfulTxs, failedTxs]
// }

// /**
//  * Merge the peerlist between the shard and the local node
//  *
//  * @param shard - The shard members
//  * @returns The merged peerlist
//  */
// async function mergePeerlistAndWait(shard: Peer[]): Promise<Peer[]> {
//     const mergedPeerList = await mergePeerlist(shard)
//     //await updateValidatorStatus("mergedPeerlist", true, false, true)
//     // Using the secretary to update the local statuses
//     await updateValidatorPhase(4)
//     return mergedPeerList
// }

/**
 * Forge the block from the ordered transactions
 *
 * @param orderedTransactions - The ordered transactions
 * @param peerlist - The peerlist
 * @returns The forged block
 */
async function forgeBlock(
    orderedTransactions: Transaction[],
    blockTimestamp: number,
    peerlist: string[] = [],
    options: CandidateOptions = {},
): Promise<Block> {
    const previousBlockHash = await Chain.getLastBlockHash()
    // const lastBlockNumber = await Chain.getLastBlockNumber()
    const { commonValidatorSeed, lastBlockNumber } =
        await getCommonValidatorSeed()

    // REVIEW Add the GCR hash to the block should be done in createBlock
    let block: Block
    try {
        block = await createBlock(
            orderedTransactions,
            commonValidatorSeed,
            previousBlockHash,
            lastBlockNumber + 1,
            peerlist,
            blockTimestamp,
            options,
        )
    } catch (error) {
        // A rebuild that does not reproduce its block, or whose reported
        // timestamp we will not sign, is the caller's to judge: the proof of
        // lock does not cover the reported inputs, so another set may still
        // rebuild the block.
        if (
            (error instanceof CommitLockError ||
                error instanceof CosignTimestampError) &&
            options.expectedHash !== undefined
        ) {
            throw error
        }
        // A refused signature, an unusable signing record, a timestamp we
        // will not sign or commitments this node cannot derive (a local gap
        // in rows or snapshots) ends this round without signing; anything
        // else keeps its existing handling.
        if (
            error instanceof DoubleSignError ||
            error instanceof SigningRecordError ||
            error instanceof CommitLockError ||
            error instanceof CosignTimestampError ||
            error instanceof FinalityCommitmentError
        ) {
            log.error(`[consensusRoutine] ${error.message}`)
            throw new AbortConsensusError(error.message)
        }
        throw error
    }

    // await updateValidatorStatus("forgedBlock", true, false, true)
    // Using the secretary to update the local statuses
    // await updateValidatorPhase(5, block.number)
    return block
}

function releaseCheck(manager: SecretaryManager, round: number) {
    return () => {
        if (manager.ended || manager.blockTimestamp !== round || !manager.candidateSecretary() ||
            !manager.candidateForPhase(TX_SET_PHASE)) {
            throw new AbortConsensusError("Phase 4 release no longer valid")
        }
    }
}

/**
 * The candidate step 1 of a commitLock round decides on before a fresh
 * block: our locked block, or a block with a later proof of lock that the
 * committee reports. Null when nothing binds this attempt and a fresh
 * block may be forged. A member bound by its lock, or by a precommit in
 * its signing record, that cannot rebuild a block the lock allows ends
 * the attempt instead: prevoting anything else would break its lock.
 */
export async function forgeLockedCandidate(
    blockRef: number,
    retrying: boolean,
    round: number,
    committee: string[] | null,
    manager?: SecretaryManager,
): Promise<{ block: Block; txs: RebuiltTransactions; lock: PhaseCandidate["lock"]; reporter?: string } | null> {
    if (!committee || committee.length === 0) {
        throw new AbortConsensusError(
            `[commitLock] No bound committee for block ${blockRef}; not forging`,
        )
    }

    let gathered: Awaited<ReturnType<typeof gatherRetryCandidates>>
    try {
        if (manager && !manager.checkIfWeAreSecretary()) {
            gathered = await releasedCandidate(
                manager.candidateForPhase(TX_SET_PHASE), blockRef, round,
                committee, manager.candidateSecretary(),
            )
        } else {
            gathered = await gatherRetryCandidates(blockRef, retrying, committee, !!manager)
        }
    } catch (e) {
        if (e instanceof CommitLockError || e instanceof SigningRecordError) {
            throw new AbortConsensusError(`[commitLock] ${e.message}`)
        }
        throw e
    }
    preventForgingEnded(blockRef)
    if (await adoptReportedCommit(blockRef, gathered.committed)) {
        throw new ForgingEndedError(
            `[consensusRoutine] Block ${blockRef} was already committed by a committee member; adopted it`,
        )
    }

    const members = committeePeers(committee)
    // One fetch budget for every candidate this attempt tries
    const fetchDeadline = Date.now() + LOCK_REBUILD_FETCH_MS
    for (const option of gathered.options) {
        const sources = rebuildSources(option.sources, members)
        for (const inputs of option.variants) {
            const lock = { height: blockRef, hash: option.hash, round: option.round, pol: option.pol, inputs }
            if (manager?.checkIfWeAreSecretary() && option.origin === "lock") {
                const reply = { result: 200, response: "", require_reply: false, extra: { lock } }
                if (!await readLockReply(reply, blockRef, committee, manager.secretary)) continue
            }
            let txs = await rebuildTransactions(
                blockRef,
                inputs,
                sources,
                option.hash,
                fetchDeadline,
            ).catch((e: unknown) => {
                // Commitments this node cannot derive end the round, as in forgeBlock.
                throw e instanceof FinalityCommitmentError ? new AbortConsensusError(e.message) : e
            })
            if (!txs) continue
            try {
                const block = await forgeBlock(
                    txs.txs,
                    inputs.timestamp,
                    inputs.peerlist,
                    {
                        round, expectedHash: option.hash,
                        checkRelease: manager && !manager.checkIfWeAreSecretary()
                            ? releaseCheck(manager, round) : undefined,
                    },
                )
                if (txs.held.length > 0) {
                    txs = await poolHeldTransactions(block, option.hash, inputs, txs.held)
                }
                log.info(
                    `[commitLock] Prevoting ${option.origin === "lock" ? "our locked" : "a proof-of-lock"} block ${option.hash} ` +
                        `(proof of lock round ${option.round}) at height ${blockRef} in round ${round}`,
                )
                return { block, txs, lock, reporter: option.sources[0]?.identity }
            } catch (e) {
                if (
                    !(e instanceof CommitLockError) &&
                    !(e instanceof CosignTimestampError)
                ) {
                    throw e
                }
                log.warning(`[commitLock] ${e.message}`)
            }
        }
    }

    if (gathered.locked) {
        throw new AbortConsensusError(
            `[commitLock] Locked on ${gathered.locked.hash} at height ${blockRef} but cannot rebuild it; not prevoting another block`,
        )
    }
    if (gathered.bound) {
        throw new AbortConsensusError(
            `[commitLock] ${gathered.bound}, and no block it allows could be rebuilt; not prevoting another block`,
        )
    }
    return null
}

/**
 * Pools the txs a rebuild kept aside (identityQuorum, see
 * rebuildTransactions), once `block` was rebuilt with them and has the hash
 * its proof of lock was verified for: the committee voted for them, so they
 * are pooled as vouched. Returns the block's txs read from the pool again,
 * so the round goes on with the pool's rows, as after any rebuild.
 */
async function poolHeldTransactions(
    block: Block,
    provenHash: string,
    inputs: LockInputs,
    held: RebuiltTransactions["held"],
): Promise<RebuiltTransactions> {
    const listed = new Set(block.content.ordered_transactions)
    let pooled: RebuiltTransactions | null = null
    if (block.hash === provenHash && held.every(tx => listed.has(tx.hash))) {
        await Mempool.receive(held, false, { rebuild: true, vouched: true })
        pooled = await rebuildTransactions(block.number, inputs, [], provenHash)
    }
    if (!pooled) {
        throw new AbortConsensusError(
            `[commitLock] Block ${block.hash} at height ${block.number} was rebuilt with ${held.length} tx(s) that could not be pooled; not voting on it further`,
        )
    }
    return pooled
}

/**
 * Lock, precommit and gather the certificate of our candidate. Returns the
 * block to commit: the candidate carrying one round's precommits instead of
 * its prevotes. The candidate object itself keeps the prevotes, which
 * inbound proposals may still be merging into.
 */
async function precommitPhase(
    block: Block,
    round: number,
    committee: string[] | null,
): Promise<Block> {
    if (!committee || committee.length === 0) {
        throw new AbortConsensusError(
            `[commitLock] No bound committee for block ${block.number}; not precommitting`,
        )
    }
    const height = block.number
    const pol = await waitForProofOfLock(
        height,
        round,
        block.hash,
        () => block.validation_data?.signatures,
        committee,
    )
    if (!pol) {
        throw new BlockInvalidError(
            `[consensusRoutine] [result] Block ${block.hash} has no proof of lock in round ${round}`,
        )
    }
    log.info(
        `[commitLock] Proof of lock for block ${block.hash}: ${Object.keys(pol).length} prevotes in round ${round}`,
    )

    markStep("consensus", "precommit")
    const request = { height, round, hash: block.hash, pol }
    const outcome = await lockAndPrecommit(request)
    if ("refused" in outcome) {
        throw new AbortConsensusError(
            `[commitLock] Not precommitting ${block.hash}: ${outcome.refused}`,
        )
    }
    const tally = await broadcastPrecommit(
        request,
        outcome.signature,
        committee,
    )
    const precommits = Object.keys(tally.certificate).length
    log.info(
        `[commitLock] Precommit tally for block ${block.hash}: ` +
            `precommits=${precommits}, quorum=${tally.quorum} (round ${round})`,
    )

    if (await adoptReportedCommit(height, tally.committed)) {
        throw new ForgingEndedError(
            `[consensusRoutine] Block ${height} was already committed by a committee member; adopted it`,
        )
    }
    if (precommits < tally.quorum) {
        throw new BlockInvalidError(
            `[consensusRoutine] [result] Block ${block.hash} has ${precommits} precommits in round ${round}, needs ${tally.quorum}`,
        )
    }

    const certified = Object.assign(new Block(), block)
    certified.validation_data = { signatures: tally.certificate, round }
    return certified
}

/**
 * Vote on the block by broadcasting the block hash to the shard
 *
 * @param block - The block
 * @param shard - The shard members
 * @returns The number of votes for and against the block
 */
async function voteOnBlock(
    block: Block,
    shard: Peer[],
    deferLastGate = false,
): Promise<[number, number, CommittedReport[], Promise<unknown>]> {
    const now = Date.now()
    log.only(
        `[consensusRoutine] Broadcasting block hash to the shard: ${block.hash}`,
    )
    const [pro, con, committed] = await broadcastBlockHash(block, shard)
    // await updateValidatorStatus("votedForBlock", true, false, true)
    // Using the secretary to update the local statuses
    const lastGate = updateValidatorPhase(6, block.number)
    // Awaited by the caller after the precommits when deferred.
    lastGate.catch(() => undefined)
    if (!deferLastGate) await lastGate
    log.only(`[consensusRoutine] Votes:\nPro: ${pro}\nCon: ${con}`)
    const end = Date.now()
    log.only(
        `[consensusRoutine] Time taken: ${(end - now) / 1000}s for voting on the block`,
    )

    return [pro, con, committed, lastGate]
}

/**
 * A failed attempt to take a peer's block only means we do not have it.
 * An unknown error ends the round; a peer serving a certified header and
 * then dropping must not cause that.
 *
 * The exception is a failed apply whose undo also failed: its edits stay in
 * local state without the block, so the round must not fall back to its own
 * tally and apply its edits on top of them.
 */
async function adoptionSucceeded(
    blockRef: number,
    adopt: () => Promise<boolean>,
): Promise<boolean> {
    let adopted = false
    try {
        adopted = await adopt()
    } catch (e) {
        if (!getSharedState.runMainLoop) {
            throw new AbortConsensusError("Shutting down; not deciding on our own round")
        }
        log.error(
            `[consensusRoutine] Taking a member's block ${blockRef} failed, deciding on our own round: ${e instanceof Error ? e.message : String(e)}`,
        )
    }
    if (!getSharedState.runMainLoop) {
        throw new AbortConsensusError("Shutting down; not deciding on our own round")
    }
    if (!adopted) abortIfGcrStateUnreconciled(blockRef)
    return adopted
}

let driftWarnedHeight: number | null = null

/**
 * True when the round must not start: GCR edits of a block are applied
 * without it and only an operator resync can reconcile them, so joining the
 * shard would only lead to votes and blocks computed from drifted state.
 *
 * The latch is per process, so durable state is checked too: after a
 * restart, orphaned edits are otherwise caught only when sync next applies a
 * block, and a round at the same height would apply its own on top of them.
 * That check rolls back what it can and latches what it cannot. A block's
 * edits now commit with the block, so orphaned stamps can only be left by an
 * older binary. It runs under syncLock so it never races a block apply.
 * Before the first fast sync succeeds, sync applies without the lock, so the
 * check is left to sync then.
 *
 * @throws AbortConsensusError when the durable check finds drift it cannot
 *   undo, or when the drift check cannot run (database error)
 */
async function gcrDriftBlocksRound(blockRef: number): Promise<boolean> {
    if (
        unreconciledGcrBlockNumber() === null &&
        getSharedState.fastSyncCount > 0
    ) {
        try {
            await syncLock.runExclusive(() => assertNoUnreconciledGcrState())
        } catch (e) {
            throw new AbortConsensusError(
                `[consensusRoutine] Not starting block ${blockRef}: ${e instanceof Error ? e.message : String(e)}`,
            )
        }
    }

    const drifted = unreconciledGcrBlockNumber()
    if (drifted === null) return false
    getSharedState.syncStatus = false
    // The handler path can start a round on every proposal it receives
    if (driftWarnedHeight !== blockRef) {
        driftWarnedHeight = blockRef
        log.warning(
            `[consensusRoutine] Not joining the round for block ${blockRef}: GCR state for block ${drifted} is applied without its block. Operator action needed: resync this node from scratch.`,
        )
    }
    return true
}

/**
 * Sync has already marked the node unsynced and refuses every further apply
 * until a resync; the round has to stop the same way, or it would certify a
 * block computed from state no block authorizes.
 */
function abortIfGcrStateUnreconciled(blockRef: number): void {
    const drifted = unreconciledGcrBlockNumber()
    if (drifted === null) return
    getSharedState.syncStatus = false
    throw new AbortConsensusError(
        `[consensusRoutine] GCR state for block ${drifted} is applied without its block; refusing to apply block ${blockRef} on top of it. The node must be resynced from scratch.`,
    )
}

/**
 * Members that answered our proposal with a block they already committed:
 * true once we hold one of those blocks, so the round must end without
 * committing its own. Otherwise our own tally decides, and those members
 * already counted against it.
 */
export async function adoptReportedCommit(
    blockRef: number,
    committed: CommittedReport[],
): Promise<boolean> {
    if (committed.length === 0) return false
    markStep("consensus", "adoptCommittedBlock")
    const adopted = await adoptionSucceeded(blockRef, () =>
        adoptBlockFromPeers(
            blockRef,
            committed.map(c => c.peer),
            "proposeBlockHash",
        ),
    )
    if (!adopted) {
        log.error(
            `[consensusRoutine] ${committed.length} member(s) report block ${blockRef} committed, but none served a block that verifies`,
        )
    }
    return adopted
}

/**
 * Check if the block is valid using BFT
 *
 * @param pro - The number of votes for the block
 * @param totalVotes - The total number of votes
 * @returns True if the block is valid, false otherwise
 */
function isBlockValid(pro: number, totalVotes: number): boolean {
    // DEBUG: DO NOT REMOVE COMMENTED CODE
    // if (totalVotes >= minValidators && pro < threshold) {
    //     log.error("[consensusRoutine] Block is not valid")
    //     process.exit(0)
    // }

    return producerCommits(pro, totalVotes, getSharedState.shardSize)
}

/**
 * Finalize the block. Inserts the block into the chain together with the
 * state its transactions produced.
 *
 * @param block - The block
 * @param txs - The block's transactions
 * @param pendingGCR - The state to commit with the block
 */
async function finalizeBlock(
    block: Block,
    txs: MempoolTransaction[],
    pendingGCR?: PendingGCRWrite,
): Promise<void> {
    if (!getSharedState.runMainLoop) {
        throw new AbortConsensusError("Refusing block insert during shutdown")
    }
    await Chain.insertBlock(block, txs, undefined, pendingGCR) // NOTE Transactions are added to the Transactions table here
    getSharedState.consecutiveMissedShardBlocks = 0
    log.info("[CONSENSUS] Block added to the chain")
}

function preventForgingEnded(blockRef: number) {
    const manager = SecretaryManager.getInstance(blockRef)

    if (!manager) {
        throw new ForgingEndedError("Secretary manager not found")
    }

    if (
        getSharedState.lastBlockNumber === manager.shard.blockRef &&
        manager.ourValidatorPhase.currentPhase < 5 // forged block
    ) {
        throw new ForgingEndedError(
            "We are forging an ended block. Please exit the consensus routine",
        )
    }
}

/**
 * Sends our validator phase to the secretary, and waits for the greenlight.
 *
 * @param phase - Our cleared phase number
 * @returns The block timestamp returned by the secretary
 */
async function updateValidatorPhase(
    phase: number,
    blockRef: number,
): Promise<any> {
    const manager = SecretaryManager.getInstance(blockRef)

    if (!manager) {
        throw new ForgingEndedError(
            "Secretary Manager instance for this block has been deleted",
        )
    }

    await manager.setOurValidatorPhase(phase, true)
    preventForgingEnded(blockRef)

    // INFO: If it's the first phase, the secretary might not have started the consensus routine yet,
    // Increase retry steps to 10 to wait for the secretary to start
    const retries = phase === 1 ? 5 : 2
    const res = await manager.sendOurValidatorPhaseToSecretary(retries)

    // A replaced secretary may be abstaining on its own fork schedule:
    // start the comparison that leaves it out of the next shard.
    if (manager.passedOverSecretaries?.size) {
        void onShardMemberUnresponsive()
    }

    preventForgingEnded(blockRef)
    log.debug(
        `[updateValidatorStatus 🎉] Validator phase ${phase} resolved with value: ${JSON.stringify(
            res,
            null,
            2,
        )}`,
    )

    if (res === SUPERSEDED_ROUND) {
        // Not a fault of the secretary: it restarted the height in a newer
        // round, and the next attempt reports into that one.
        throw new AbortConsensusError(
            `The secretary started a newer round for block ${blockRef}; leaving this attempt to join it`,
        )
    }

    if (res === ("abortConsensus" as any)) {
        log.error("[consensusRoutine] Abort consensus routine")
        // The secretary may be a validator that abstains on its own fork
        // schedule; only a comparison round can leave it out of the next shard.
        void onShardMemberUnresponsive()
        throw new AbortConsensusError("500 error received from secretary")
    }

    return res
}

/**
 * Cleanup the consensus state.
 */
function cleanupConsensusState(): void {
    txMap.clear()
    getSharedState.candidateBlock = null
    getSharedState.inConsensusLoop = false
    getSharedState.consensusMode = false

    // INFO: Somehow this is not reset when starting a consensus??
    getSharedState.startingConsensus = false
}
