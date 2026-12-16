/* eslint-disable no-unused-vars */
/* LICENSE

© 2023 by KyneSys Labs, licensed under CC BY-NC-ND 4.0

Full license text: https://creativecommons.org/licenses/by-nc-nd/4.0/legalcode
Human readable license: https://creativecommons.org/licenses/by-nc-nd/4.0/

KyneSys Labs: https://www.kynesys.xyz/

*/

// REVIEW Conflict handling between peers (longest chain)
import { Mutex } from "async-mutex"
import { getSharedState } from "src/utilities/sharedState"
import Peer from "../../peer/Peer"
import PeerManager from "../../peer/PeerManager"
import { peerIdentityKey } from "../../network/peerHttpAuth"
import Block from "../block"
import Chain from "../chain"
import log from "src/utilities/logger"
import {
    type BlockVerification,
    SignatureCheckUnavailableError,
    countedSignersOf,
    verifyBlock,
    verifyBlockCertificate,
    withCountedSignatures,
} from "../validation/verifyBlock"
import {
    SyncBlockRejectedError,
    checkResultsAgainstNextBlock,
    localStatuses,
    pinResultCodes,
    pinFailureCodes,
    planBlockOutcome,
    statusDisagreements,
    verifyBlockTransactions,
    verifyNativeTablesHashes,
} from "./syncVerification"
import { isForkActive, serializeTransactionContent } from "@/forks"
import { FINALITY_FORK, repairParentResultCodes } from "../finality/commitments"
import { recordSyncedBlock } from "src/libs/consensus/v2/routines/stallDetection"
import {
    RPCRequest,
    RPCResponse,
    Transaction,
} from "@kynesyslabs/demosdk/types"
import {
    BlockInvalidError,
    BlockNotFoundError,
    PeerUnreachableError,
    TimeoutError,
    handleError,
} from "@/errors"
import HandleGCR, {
    type ApplyTransactionsOptions,
    type PendingGCRWrite,
} from "../gcr/handleGCR"
import {
    discoverL2PSParticipants,
    syncL2PSWithPeer,
    exchangeL2PSParticipation,
} from "@/libs/l2ps/L2PSConcurrentSync"
import { BroadcastManager } from "@/libs/communications/broadcastManager"
import { Waiter } from "@/utilities/waiter"
import { getErrorMessage } from "@/utilities/errorMessage"
import Mempool from "../mempool"
import Datasource from "@/model/datasource"
import { GCRAssignedTx } from "@/model/entities/GCRv2/GCRAssignedTx"
import { getLastBlockSigners } from "../chainBlocks"
import { stillStakedSigners } from "./waitTargets"
import { getStakedSet } from "src/libs/consensus/stakedSet"
import { quorumThreshold } from "src/libs/consensus/v2/quorum"
import { BLOCK_TXS_MAX_BYTES, TRANSACTION_STATUS, TX_REPLY_MAX_BYTES } from "@/utilities/constants"
import { orderDeterministically } from "@/libs/consensus/v2/routines/deterministicOrder"
import Hashing from "@/libs/crypto/hashing"
import {
    contiguousBatch,
    fetchTxsInBatches,
    txFetchBudgetMs,
} from "./txBatchFetch"
import {
    CommittedBlockFollowUpError,
    stopAfterCommittedBlockFailure,
} from "src/libs/blockchain/committedBlockError"
import {
    applyWithSyncedNonceTrace,
    debugAssertionsEnabled,
    readNonceTrace,
} from "@/libs/debug/nonceTrace"
import {
    claimedHeight,
    creditAdvertisedHeight,
    credibleHeight,
    discreditAdvertisedHeight,
    renewCatchUp,
} from "src/libs/consensus/v2/routines/networkAheadVeto"

/**
 * Used to prevent block insert operations from happening concurrently.
 *
 * 1. Via fastSync routine
 * 2. Via the new block broadcast routine
 */
export const syncLock = new Mutex()

let inFlightBlockApply: Promise<void> | null = null

/**
 * Runs the apply-then-insert critical section of one block and exposes it
 * to gracefulShutdown, which waits for it before exiting so a stop cannot
 * land between the GCR edits and the block insert.
 */
async function trackBlockApply<T>(section: () => Promise<T>): Promise<T> {
    const run = section()
    inFlightBlockApply = run.then(
        () => undefined,
        () => undefined,
    )
    try {
        return await run
    } finally {
        inFlightBlockApply = null
    }
}

export function waitForInFlightBlockApply(): Promise<void> {
    return inFlightBlockApply ?? Promise.resolve()
}

/**
 * What a peer served does not add up (missing bodies, attrs that disagree
 * with the block). The peer is at fault, so it is cooled down and the block
 * synced from another one, like any other rejected block.
 */
class SyncAssertionError extends SyncBlockRejectedError {
    constructor(message: string) {
        super(message)
        this.name = "SyncAssertionError"
    }
}

class ForkedPeerError extends Error {
    constructor(
        message: string,
        public readonly validSource: Peer | null,
    ) {
        super(message)
        this.name = "ForkedPeerError"
    }
}

/** The local check for orphaned GCR state could not run. */
export class GcrDriftProbeError extends Error {
    constructor(message: string, options?: { cause?: unknown }) {
        super(message, options)
        this.name = "GcrDriftProbeError"
    }
}

const peerManager = PeerManager.getInstance()
async function sleep(time: number) {
    return new Promise(resolve => setTimeout(resolve, time))
}

// Corroborated sync state, the peer's gossip height up to our own head, or a
// height above our head the peer backed with quorum-verified blocks
// (credibleHeight). handleUpdatePeerSyncData refuses heights ahead of our
// own chain and hands them, from a heights record too, to the height probe,
// which verifies and adopts the peer's blocks and credits what verified:
// that is how a lagging node learns the network head. While that catch-up
// is live the peer counts up to one sync batch above our head, never past
// its claim, so a sync run goes on batch by batch. A claim the peer could
// not back with blocks is left out.
const peerHeight = (peer: Peer) => credibleHeight(peer)

const latestBlock = () =>
    peerManager
        .getAll()
        .reduce((max, peer) => Math.max(max, peerHeight(peer)), 0)

const highestBlockPeer = () =>
    peerManager.getAll().find(peer => peerHeight(peer) === latestBlock())

const PEER_COOLDOWN_MS = 60_000
const peerCooldowns = new Map<string, number>()

const repairExhausted = new Set<string>()

function cooldownPeer(identity: string, why: string, spentRepairBudget = false): void {
    peerCooldowns.set(identity, Date.now() + PEER_COOLDOWN_MS)
    if (spentRepairBudget) repairExhausted.add(identity)
    else repairExhausted.delete(identity)
    log.warning(
        `[sync] cooling down peer ${identity} for ${PEER_COOLDOWN_MS / 1000}s: ${why}`,
    )
}

const isCoolingDown = (p: Peer) =>
    (peerCooldowns.get(p.identity) ?? 0) > Date.now()

const isRepairExhausted = (p: Peer) => isCoolingDown(p) && repairExhausted.has(p.identity)

// Boot sync has no overall deadline, so a source that spent a batch's whole
// transaction-fetch budget goes behind every source that has not; when all
// have, the one that ran out longest ago goes first. Kept until a sync
// completes, so a boot sync entered again keeps the order it learned.
const BOOT_EXHAUSTED_MAX = 1024
const bootExhausted = new Map<string, number>()
let bootExhaustionSeq = 0

function rememberExhaustedBootSource(identity: string): void {
    // Map order is the order sources ran out: the first is the oldest.
    bootExhausted.delete(identity)
    bootExhausted.set(identity, ++bootExhaustionSeq)
    while (bootExhausted.size > BOOT_EXHAUSTED_MAX) {
        bootExhausted.delete(bootExhausted.keys().next().value as string)
    }
    log.warning(
        `[sync] moving boot sync source ${identity} to the back of the order: spent its transaction fetch budget`,
    )
}

// Prefer available validators, then full batches within the selected pool.
function selectSyncPeer(
    startBlock: number,
    batchSize: number,
    exclude: ReadonlySet<string> = new Set(),
): Peer | null {
    const candidates = peerManager
        .getAll()
        .filter(
            p =>
                p.identity !== getSharedState.publicKeyHex &&
                !exclude.has(p.identity) &&
                peerHeight(p) >= startBlock,
        )
    if (candidates.length === 0) return null

    // With every source cooling down, one is asked again unless it spent a
    // repair budget: a lone source serving one transaction per reply would
    // otherwise hold every round for that whole budget.
    const warm = candidates.filter(p => !isCoolingDown(p))
    let pool = warm.length ? warm : candidates.filter(p => !isRepairExhausted(p))
    if (pool.length === 0) return null
    if (getSharedState.fastSyncCount === 0) {
        const fresh = pool.filter(p => !bootExhausted.has(p.identity))
        if (!fresh.length) {
            return [...pool].sort(
                (a, b) => bootExhausted.get(a.identity)! - bootExhausted.get(b.identity)!,
            )[0]
        }
        pool = fresh
    }
    const validators = pool.filter(p => peerManager.isKnownValidator(p.identity))
    if (validators.length) pool = validators
    const full = pool.filter(p => peerHeight(p) >= startBlock + batchSize - 1)
    if (full.length) pool = full
    return pool[Math.floor(Math.random() * pool.length)]
}

const FAST_SYNC_TIMEOUT_MS = 30_000

/** Time to fetch a block's missing transactions from its signers, all asked together. */
const SIGNER_TX_FETCH_BUDGET_MS = 10_000

/**
 * Fork recovery runs under syncLock: each source gets the signer fetch's
 * budget for the block's transactions, and all sources together at most
 * this long, so one serving a transaction per reply cannot hold the lock.
 */
export const __syncPeerSelection = {
    select: selectSyncPeer,
    cooldown: cooldownPeer,
    reset: () => {
        peerCooldowns.clear()
        repairExhausted.clear()
    },
}

export const FORK_RECOVERY_TX_BUDGET_MS = 3 * SIGNER_TX_FETCH_BUDGET_MS
/** Signers asked at once for a block's missing transactions. */
const SIGNER_TX_FETCH_CONCURRENCY = 4

/**
 * How long the round start still waits for the rest once a quorum of the
 * awaited peers holds our tip. Peer heights are self-reported, so one peer
 * reporting late must not hold every node for the whole timeout.
 */
const PEER_STATUS_GRACE_MS = 1_500

/**
 * Per-peer bound for fork-recovery polling. `Peer.call` has no timeout option,
 * so without this one unresponsive candidate would hold the whole
 * `Promise.allSettled` — and the sync round behind it — open indefinitely.
 */
const FORK_POLL_TIMEOUT_MS = 10_000

/**
 * @deprecated
 * Get the highest block number and peer from the network. If we're synced
 * we return null for the peer.
 *
 * @param peers - If specified, we only get the data from these peers.
 */
async function getHigestBlockPeerData(peers: Peer[] = []) {
    // Getting all the peers if not specified
    if (peers.length === 0) {
        peers = peerManager.getPeers()
    }

    if (latestBlock() === getSharedState.lastBlockNumber) {
        return {}
    }

    // Getting our data
    log.debug("[fastSync] Getting our last block number and hash")
    const lastBlock = await Chain.getLastBlock()
    const ourLastBlockNumber = lastBlock.number
    const ourLastBlockHash = lastBlock.hash

    log.info(
        `[fastSync] Our last block number is ${ourLastBlockNumber} and our last block hash is ${ourLastBlockHash}`,
    )

    // REVIEW: With the peer gossip working, can we replace getLastBlockNumber
    // calls with checks on the peerlist?
    // HOW ACCURATE WILL THAT BE? How much accuracy is needed?

    // SECTION: Reading block number from the peerlist
    const blockNumbers = peers.reduce((acc, peer) => {
        acc.push({
            peer: peer.identity,
            block: peer.sync.block,
        })
        return acc
    }, [])

    log.custom(
        "fastsync_blocknumbers",
        "Peerlist block numbers: " + JSON.stringify(blockNumbers),
    )

    // SECTION: Asking the peers for the last block number
    // Asking the peers for the last block number
    const peerLastBlockNumbers = []
    const promises = new Map<string, Promise<RPCResponse>>()
    for (const peer of peers) {
        const call: RPCRequest = {
            method: "nodeCall",
            params: [
                {
                    message: "getLastBlockNumber",
                    data: null,
                    muid: null,
                },
            ],
        }
        promises.set(peer.identity, peer.call(call, false))
    }

    // REVIEW: Phase 3c-3 - Discover L2PS participants concurrently with block discovery
    // Run L2PS discovery in background (non-blocking, doesn't await)
    if (getSharedState.l2psJoinedUids?.length > 0) {
        discoverL2PSParticipants(peers, getSharedState.l2psJoinedUids)
            .then(participantMap => {
                let totalParticipants = 0
                for (const participants of participantMap.values()) {
                    totalParticipants += participants.length
                }
                log.debug(
                    `[Sync] Discovered L2PS participants: ${participantMap.size} networks, ${totalParticipants} total peers`,
                )
            })
            .catch(error => {
                log.error(
                    "[Sync] L2PS participant discovery failed:",
                    error.message,
                )
            })
    }

    // Wait for all the promises to resolve (synchronously?)
    const responses = new Map<string, RPCResponse>()
    for (const [peerId, promise] of promises) {
        const response = await promise
        responses.set(peerId, response)
    }

    const requestBlockNumbers = []

    for (const response of responses) {
        if (response[1].result === 200) {
            peerLastBlockNumbers.push(response[1].response as number)
            log.info(
                "[fastSync] Peer " +
                    response[0] +
                    " has last block number: " +
                    response[1].response,
            )
            // INFO: Log request block number for insights!
            requestBlockNumbers.push({
                peer: response[0],
                block: response[1].response,
            })
        } else {
            peerLastBlockNumbers.push(0)
        }
    }
    log.info(`[fastSync] Peer last block numbers: ${peerLastBlockNumbers}`)
    log.custom(
        "fastsync_blocknumbers",
        "Request block numbers: " + JSON.stringify(requestBlockNumbers),
    )

    // REVIEW Choose the peer with the highest last block number
    const highestBlockNumber: number = peerLastBlockNumbers.reduce(
        (max, peer) => Math.max(max, peer),
        0,
    )

    // If we have the same block number as the highest block number peer, we are already synced
    if (highestBlockNumber === ourLastBlockNumber) {
        log.info("[fastSync] We are already synced")
        // getSharedState.syncStatus = true

        return {
            highestBlockNumber,
            highestBlockNumberPeer: null,
            ourLastBlockNumber,
            ourLastBlockHash,
        }
    }

    // Otherwise, we need to sync
    const highestBlockNumberPeerIndex = peerLastBlockNumbers.findIndex(
        peer => peer === highestBlockNumber,
    )
    const highestBlockNumberPeer = peers[highestBlockNumberPeerIndex]
    log.info(
        "[fastSync] Peer with highest last block number: " +
            highestBlockNumberPeer.identity +
            " with block number: " +
            highestBlockNumber,
    )

    return {
        highestBlockNumber,
        highestBlockNumberPeer,
        ourLastBlockNumber,
        ourLastBlockHash,
    }
}

/**
 * Get a block from a peer
 *
 * @param peer - The peer to get the block from
 * @param blockNumber - The block number to get
 *
 * @returns The block if found, null otherwise
 */
async function getRemoteBlock(peer: Peer, blockNumber: number) {
    const blockRequest: RPCRequest = {
        method: "nodeCall",
        params: [
            {
                message: "getBlockByNumber",
                data: { blockNumber: blockNumber.toString() },
            },
        ],
    }

    const blockResponse = await peer.longCall(blockRequest, true, {
        protocol: "http",
        sleepTime: 1000,
        retries: 3,
    })

    if (blockResponse.result === 200) {
        return blockResponse.response as Block
    }

    return null
}

/**
 * What the peers say about our last block. `conflict` means a peer served a
 * block at our height that differs from ours and carries a valid quorum:
 * our tip is not the network's. A differing block without one is only that
 * peer's word, so the peer is set aside and the next one asked; when no peer
 * confirms or certifiably contradicts our tip the result is `unverified`.
 */
type TipVerdict = "coherent" | "conflict" | "unverified"

/**
 * Verify if our last block is coherent with the same block from the peers.
 *
 * @param peer - The peer to cross-check with first
 * @param ourLastBlockNumber - Our last block number
 * @param ourLastBlockHash - Our last block hash
 */
async function verifyLastBlockIntegrity(
    peer: Peer,
    ourLastBlockNumber: number,
    ourLastBlockHash: string,
): Promise<TipVerdict> {
    const ourGenesisHash = await Chain.getGenesisBlockHash()
    const seenPeers = new Set<string>()
    let currentPeer: Peer | null = peer

    while (currentPeer) {
        seenPeers.add(currentPeer.identity)

        // INFO: Verify genesis hash matches our genesis hash
        const genesisBlock = await getRemoteBlock(currentPeer, 0)

        if (!genesisBlock) {
            log.error(
                `[fastSync] Could not get genesis block from peer ${currentPeer.identity}, trying next peer`,
            )
            currentPeer = findNextAvailablePeer(seenPeers)
            continue
        }

        if (genesisBlock.hash !== ourGenesisHash) {
            log.error(
                `[fastSync] Genesis hash mismatch with peer ${currentPeer.identity}: ours=${ourGenesisHash} peer=${genesisBlock.hash}, dropping it and trying next peer`,
            )
            // Another network: its heights must stop defining ours.
            peerManager.removeOnlinePeer(currentPeer.identity)
            peerManager.removeOfflinePeer(currentPeer.identity)
            cooldownPeer(currentPeer.identity, "genesis mismatch")
            currentPeer = findNextAvailablePeer(seenPeers)
            continue
        }

        // Verify if the last block hash is coherent
        const lastSyncedBlock = await getRemoteBlock(
            currentPeer,
            ourLastBlockNumber,
        )

        if (!lastSyncedBlock) {
            log.error(
                `[fastSync] Could not get last block from peer ${currentPeer.identity}, trying next peer`,
            )
            currentPeer = findNextAvailablePeer(seenPeers)
            continue
        }

        if (lastSyncedBlock.hash === ourLastBlockHash) return "coherent"

        // A certified block from another height of our own chain is not a
        // conflict with our tip; the peer just did not answer the question.
        const servedNumber: unknown = lastSyncedBlock.number
        const servedHeight =
            typeof servedNumber === "number" || typeof servedNumber === "string"
                ? Number(servedNumber)
                : NaN
        if (servedHeight !== ourLastBlockNumber) {
            log.error(
                `[fastSync] Peer ${currentPeer.identity} answered block ${ourLastBlockNumber} with another height; trying next peer`,
            )
            discreditAdvertisedHeight(currentPeer)
            cooldownPeer(currentPeer.identity, "served the wrong height at our tip")
            currentPeer = findNextAvailablePeer(seenPeers)
            continue
        }

        const certificate = await verifyBlockCertificate(lastSyncedBlock)
        if (certificate.valid) {
            log.error(
                `[fastSync] Peer ${currentPeer.identity} serves a certified block ${ourLastBlockNumber} (${lastSyncedBlock.hash}) that differs from ours (${ourLastBlockHash})`,
            )
            return "conflict"
        }
        log.error(
            `[fastSync] Peer ${currentPeer.identity} serves a block ${ourLastBlockNumber} that differs from ours without a valid certificate (${certificate.reason}); trying next peer`,
        )
        discreditAdvertisedHeight(currentPeer)
        cooldownPeer(currentPeer.identity, "served another block at our tip")
        currentPeer = findNextAvailablePeer(seenPeers)
    }

    log.error(
        "[fastSync] Exhausted all peers, could not verify last block integrity",
    )
    return "unverified"
}

/**
 * Peers to ask for a block's missing transactions: the signers whose
 * signature counts toward the block's certificate (countedSignersOf), each
 * once, without the peer that served the block. The signature map is not
 * hashed, so a served copy can carry any keys with any signatures; only a
 * key that signed the block is asked.
 */
export async function signerFetchList(
    block: Block,
    servedBy?: Peer,
    deadline?: number,
): Promise<Peer[]> {
    // The callers hold syncLock: the signature checks queue behind other
    // work in the verify pool, and are not waited for past the deadline
    if (deadline !== undefined && Date.now() >= deadline) return []
    let counted: { signers: string[]; reason?: string }
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
        const tally = countedSignersOf(block)
        counted =
            deadline === undefined
                ? await tally
                : await Promise.race([
                      tally,
                      new Promise<{ signers: string[]; reason: string }>(resolve => {
                          timer = setTimeout(
                              () => resolve({ signers: [], reason: "signature checks outlasted the fetch deadline" }),
                              deadline - Date.now(),
                          )
                      }),
                  ])
    } catch (e) {
        counted = { signers: [], reason: getErrorMessage(e) }
    } finally {
        clearTimeout(timer)
    }
    if (counted.reason !== undefined) {
        log.warning(
            `[fastSync] signers of block ${block.number} unresolved: ${counted.reason}`,
        )
    }
    const skip = servedBy?.identity?.toLowerCase()
    const asked = new Set<string>()
    const peers: Peer[] = []
    for (const signer of counted.signers) {
        const id = signer.toLowerCase()
        if (id === skip || asked.has(id)) continue
        asked.add(id)
        const peer = peerManager.getPeer(signer)
        if (peer) peers.push(peer)
    }
    return peers
}

/**
 * Fetch `block`'s missing transactions from its admitted signers, a few at a
 * time and all under one deadline, until none is missing. Adds what arrives
 * to `txs` and returns the hashes still missing.
 */
export async function fetchMissingFromSigners(
    block: Block,
    txs: Transaction[],
    servedBy: Peer | undefined,
    deadline: number,
    batch?: SyncBatch,
): Promise<Set<string>> {
    const missingTxs = new Set(block.content.ordered_transactions).difference(
        new Set(txs.map(tx => tx.hash)),
    )
    const list = () => signerFetchList(block, servedBy, deadline)
    const queue = batch ? await batch.read(list) : await list()
    const worker = async () => {
        while (missingTxs.size > 0 && Date.now() < deadline) {
            const peer = queue.shift()
            if (!peer) return
            let served: Transaction[]
            try {
                const fetch = () => askTxsForBlock(block, peer, deadline, batch?.stopped)
                served = batch ? await batch.read(fetch) : await fetch()
            } catch (e) {
                if (e instanceof BatchStopped) throw e
                log.debug(
                    `[fastSync] signer ${peer.identity} did not serve block ${block.number} txs: ${getErrorMessage(e)}`,
                )
                continue
            }
            for (const tx of served) {
                if (missingTxs.has(tx.hash)) {
                    txs.push(tx)
                    missingTxs.delete(tx.hash)
                }
            }
        }
    }
    await Promise.all(
        Array.from({ length: SIGNER_TX_FETCH_CONCURRENCY }, worker),
    )
    return missingTxs
}

async function verifyBlockAttrs(
    block: Block,
    txs: Transaction[],
    servedBy?: Peer,
    fetchDeadline?: number,
    batch?: SyncBatch,
) {
    // NODE_CRITICAL_DEBUG (DO NOT REMOVE COMMENTED OUT CODE):

    if (txs.length < block.content.ordered_transactions.length) {
        log.error(
            "[fastSync] No transactions received for block: " + block.hash,
        )
        log.debug("Trying to get transaction from signers")

        const missingTxs = await fetchMissingFromSigners(
            block,
            txs,
            servedBy,
            fetchDeadline ?? Date.now() + SIGNER_TX_FETCH_BUDGET_MS,
            batch,
        )

        if (missingTxs.size > 0) {
            log.error(
                `[fastSync] Still missing ${missingTxs.size} transactions even after asking from signers`,
            )
            log.error(
                `Missing transactions: ${Array.from(missingTxs).slice(0, 20).join(", ")}`,
            )
            if (debugAssertionsEnabled()) {
                process.exit(1)
            }
            throw new SyncAssertionError(
                `[fastSync] Still missing ${missingTxs.size} transactions after asking signers for block ${block.number}`,
            )
        }
    }

    for (const tx of txs) {
        if (tx.blockNumber !== block.number) {
            log.error(
                "Transaction block number mismatch: " +
                    tx.hash +
                    ", expected: " +
                    block.number +
                    ", got: " +
                    tx.blockNumber,
            )
            if (debugAssertionsEnabled()) {
                process.exit(1)
            }
            throw new SyncAssertionError(
                "Transaction block number mismatch for " + tx.hash,
            )
        }
    }

    const sorted = orderDeterministically(txs)

    // confirm sorted txs are in the same order as block ordered transactions
    const inputHash = Hashing.sha256(
        JSON.stringify(block.content.ordered_transactions),
    )
    const sortedHash = Hashing.sha256(JSON.stringify(sorted.map(tx => tx.hash)))
    if (inputHash !== sortedHash) {
        log.error(
            "Deterministic order does not match block ordered transactions",
        )
        log.error(
            "Block ordered transactions: " +
                JSON.stringify(block.content.ordered_transactions, null, 2),
        )
        log.error(
            "Sorted transactions: " +
                JSON.stringify(
                    sorted.map(tx => tx.hash),
                    null,
                    2,
                ),
        )
        if (debugAssertionsEnabled()) {
            process.exit(1)
        }
        throw new SyncAssertionError(
            "Deterministic order does not match block ordered transactions for block " +
                block.number,
        )
    }

    const applied = sorted.filter(
        tx => tx.status === TRANSACTION_STATUS.CONFIRMED,
    )

    // A copy without the summary is checked against the local outcome
    // instead, and stored with the summary derived from it
    if (block.attrs?.["gcrAppliedTxCount"] == null) {
        return applied
    }

    if (block.attrs["gcrAppliedTxCount"] !== applied.length) {
        log.error(
            "[fastSync] Block attrs gcrAppliedTxCount mismatch: " +
                applied.length +
                ", expected: " +
                block.attrs["gcrAppliedTxCount"],
        )

        if (block.attrs["gcrAppliedTxCount"] > applied.length) {
            // find the missing txs in the original txs list and log them
            const appliedTxSet = new Set(block.attrs["gcrAppliedTxs"])
            const confirmedAppliedTxSet = new Set(applied.map(tx => tx.hash))

            const diff = appliedTxSet.difference(confirmedAppliedTxSet)

            for (const tx of diff) {
                const resolved = sorted.find(t => t.hash === tx)
                if (resolved) {
                    log.error(
                        "[fastSync] Applied by forger, but not US: " +
                            resolved.hash,
                    )
                    log.error(
                        "[fastSync] Transaction full: " +
                            JSON.stringify(resolved, null, 2),
                    )
                } else {
                    log.error(
                        "[fastSync] Missing tx from original txs list: " + tx,
                    )
                }
            }
        }

        if (debugAssertionsEnabled()) {
            process.exit(1)
        }
        throw new SyncAssertionError(
            "[fastSync] Block attrs gcrAppliedTxCount mismatch for block " +
                block.number,
        )
    }

    if (
        block.attrs["gcrAppliedTxsHash"] !==
        Hashing.sha256(JSON.stringify(applied.map(tx => tx.hash)))
    ) {
        log.error(
            "[fastSync] Block attrs gcrAppliedTxsHash mismatch: " +
                block.attrs["gcrAppliedTxsHash"] +
                ", expected: " +
                Hashing.sha256(JSON.stringify(applied.map(tx => tx.hash))),
        )
        log.error(
            "Resolved applied txs: " +
                JSON.stringify(
                    applied.map(tx => tx.hash),
                    null,
                    2,
                ),
        )
        log.error(
            "Fetched Applied txs: " +
                JSON.stringify(block.attrs["gcrAppliedTxs"], null, 2),
        )
        log.error("Full applied txs: " + JSON.stringify(applied, null, 2))
        // NODE_CRITICAL_DEBUG (DO NOT REMOVE COMMENTED OUT CODE):
        if (debugAssertionsEnabled()) {
            process.exit(1)
        }
        throw new SyncAssertionError(
            "[fastSync] Block attrs gcrAppliedTxsHash mismatch for block " +
                block.number,
        )
    }

    return applied
}

export async function syncBlockIfRunning(
    block: Block,
    peer: Peer,
    fetchDeadline?: number,
) {
    if (!getSharedState.runMainLoop) return false
    return syncBlock(block, peer, fetchDeadline)
}

/**
 * Handles an error thrown while verifying or applying a synced block.
 *
 * @returns false when the block was refused or cannot be checked yet
 * @throws the original error when it is not a block refusal
 */
function handleApplyError(error: unknown, block: Block, peer: Peer): false {
    if (error instanceof SignatureCheckUnavailableError) {
        log.warning(
            `[syncBlock] Not applying block ${block.number} yet, its signatures could not be checked here: ${error.message}`,
        )
        return false
    }
    if (error instanceof SyncBlockRejectedError) {
        log.error(
            `[syncBlock] Rejecting synced block ${block.number} (${block.hash}) from ${peer?.identity ?? "unknown peer"}: ${error.message}`,
        )
        // A pushed block can arrive from a sender we no longer list
        if (peer?.identity) cooldownPeer(peer.identity, error.message)
        return false
    }
    throw error
}

/**
 * Given a block and a peer, saves the block into the database, downloads the transactions
 * from the peer and updates the GCR and transaction tables.
 *
 * @param block The block to sync
 * @param peer The peer that sent the block
 * @returns True if the block was synced successfully, false otherwise
 */
/**
 * @param fetchDeadline epoch ms after which fetching the block's transactions
 *     is abandoned; it is never reached once GCR edits start applying.
 */
export async function syncBlock(
    block: Block,
    peer: Peer,
    fetchDeadline?: number,
) {
    let exists = await Chain.getBlockByNumber(block.number)
    if (exists) {
        log.debug("Block already exists, skipping ...")
        return true
    }

    const verdict = await verifySyncedBlock(block, peer, fetchDeadline)
    if (verdict === "cancelled") return false
    if (verdict === "repair-timeout") return false
    if (!verdict.valid) {
        log.error(
            `[syncBlock] Rejecting synced block ${block.number} (${block.hash}): ${verdict.reason}`,
        )
        return false
    }
    log.info(
        `[syncBlock] Block ${block.number} passed signature-quorum verification`,
    )

    // check exists again
    exists = await Chain.getBlockByNumber(block.number)
    if (exists) {
        log.error("Block already exists, skipping ...")
        return false
    }

    // REVIEW Merge the peerlist
    log.info(`[fastSync] Merging peers from block: ${block.hash}`)
    const mergedPeerlist = await mergePeerlist(block)
    log.info(`[fastSync] Merged peers from block: ${mergedPeerlist}`)
    // REVIEW Parse the txs hashes in the block
    log.info("[fastSync] Asking for transactions in the block", true)
    const txs = await askTxsForBlock(block, peer, fetchDeadline)
    log.info(`[fastSync] Transactions received: ${txs.length}`, true)

    await assertNoUnreconciledGcrState()

    try {
        await verifyBlockAttrs(block, txs, peer, fetchDeadline)
        await applyVerifiedBlock(block, txs)
    } catch (error) {
        return handleApplyError(error, block, peer)
    }
    log.debug("Block inserted successfully")
    log.debug(
        `Last block number: ${getSharedState.lastBlockNumber} Last block hash: ${getSharedState.lastBlockHash}`,
    )
    log.info("[fastSync] Block inserted successfully at the head of the chain!")

    if (txs.length > 0) {
        if (debugAssertionsEnabled()) {
            // NODE_CRITICAL_DEBUG (DO NOT REMOVE COMMENTED OUT CODE):
            // confirm all txs are inserted
            for (const tx of txs) {
                const res = await Chain.checkTxExists(tx.hash)
                if (!res) {
                    log.error(
                        "[syncGCRTables] Transaction not found: " + tx.hash,
                    )
                    process.exit(1)
                }
            }
            log.debug("[syncGCRTables] All transactions are inserted")
        }
        return true
    }

    log.info("[fastSync] No transactions in the block")
    return true
}

// /**
//  *
//  * @param peer The peer to download the block from
//  * @param blockToAsk The block number to download
//  * @returns The block if downloaded successfully, false otherwise
//  */
// async function downloadBlock(peer: Peer, blockToAsk: number) {
//     const blockRequest: RPCRequest = {
//         method: "nodeCall",
//         params: [
//             {
//                 message: "getBlockByNumber",
//                 data: { blockNumber: blockToAsk.toString() },
//                 muid: null,
//             },
//         ],
//     }

//     const blockResponse = await peer.longCall(blockRequest, true, {
//         protocol: "http",
//         sleepTime: 1000,
//         retries: 3,
//     })
//     log.debug("Block response: " + blockResponse.result)

//     // INFO: Handle max retries reached
//     if (blockResponse.result === 400) {
//         log.info("[fastSync] Peer is offline")
//         // TODO: Test this!
//         throw new PeerUnreachableError("Peer is offline")
//     }

//     if (blockResponse.result === 404) {
//         log.error("[fastSync] Block not found")
//         log.error("BLOCK TO ASK: " + blockToAsk)
//         log.error("PEER: " + peer.connection.string)

//         throw new BlockNotFoundError("Block not found")
//     }

//     if (blockResponse.result === 200) {
//         log.debug(
//             `[SYNC] downloadBlock - Block response received for block: ${blockToAsk}`,
//         )
//         const block = blockResponse.response as Block

//         if (!block) {
//             log.error("[downloadBlock] Block not received")
//             return false
//         }

//         return await syncBlock(block, peer)
//     }

//     return false
// }

// Helper function to ask for transactions in batches
export async function askTxsForBlocksBatch(
    blocks: Block[],
    peer: Peer,
    syncBatch?: SyncBatch,
): Promise<Record<string, Transaction>> {
    // Extract all unique transaction hashes from all blocks
    const allTxHashes = blocks.flatMap(
        block => block.content.ordered_transactions,
    )

    // Remove duplicates
    const uniqueTxHashes = [...new Set(allTxHashes)]
    // An honest block's transactions fit one Omni frame
    const maxHeldBytes = blocks.length * BLOCK_TXS_MAX_BYTES
    let heldBytes = 0

    // Fetch transactions in batches; a reply cut by its byte cap is asked
    // again for the rest, so no block of the batch goes without its txs.
    const txMap: Record<string, Transaction> = {}
    const deadline = syncBatch?.deadline ?? Date.now() + txFetchBudgetMs(uniqueTxHashes.length)
    const complete = await fetchTxsInBatches(
        uniqueTxHashes,
        getSharedState.batchSyncTxSize,
        async batch => {
            const request = () => peer.call(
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
            )
            const txResponse = syncBatch ? await syncBatch.read(request) : await request()
            if (txResponse.result === 429 &&
                (txResponse.extra as any)?.code === "NODE_CALL_BUSY") {
                if (syncBatch && ++syncBatch.busyRetries > 3) throw new BatchStopped()
                return { retryAfterMs: (txResponse.extra as any).retryAfterMs ?? 10_000 }
            }
            // Older peers may close an unsigned socket at their auth timeout.
            if (txResponse.result === 503 &&
                (txResponse.extra as any)?.code === "ECONNRESET" &&
                (txResponse.extra as any)?.transport === "omni") {
                if (syncBatch && ++syncBatch.busyRetries > 3) throw new BatchStopped()
                return { retryAfterMs: 1_000 }
            }
            if (
                txResponse.result !== 200 ||
                !Array.isArray(txResponse.response)
            ) {
                log.error(
                    "[askTxsForBlocksBatch] Failed to fetch batch of transactions",
                )
                return []
            }
            const wanted = new Set(batch)
            const served: string[] = []
            for (const tx of txResponse.response as Transaction[]) {
                if (!tx || !wanted.has(tx.hash) || txMap[tx.hash]) continue
                heldBytes += Buffer.byteLength(JSON.stringify(tx))
                if (heldBytes > maxHeldBytes) {
                    log.warning(
                        `[askTxsForBlocksBatch] ${peer.identity} served more than ${maxHeldBytes} bytes of transactions for ${blocks.length} block(s); stopping the fetch`,
                    )
                    return null
                }
                txMap[tx.hash] = tx
                served.push(tx.hash)
            }
            return served
        },
        {
            deadline,
            stop: syncBatch?.stopped ?? batchIsStopping,
        },
    )
    syncBatch?.check()
    if (!complete) {
        log.warning(
            `[askTxsForBlocksBatch] stopped asking ${peer.identity} with ${uniqueTxHashes.length - Object.keys(txMap).length} of ${uniqueTxHashes.length} transactions missing`,
        )
    }

    return txMap
}

const FORK_RECOVERY_MAX_PEERS = 5

interface ForkRecoveryResult {
    block: Block
    txs: Transaction[]
    peer: Peer
}

/**
 * Ask other peers for their variant of a block we rejected, and return
 * the first variant that passes verifyBlock. Variants are deduplicated
 * by hash and tried most-served first; the rejected hash is skipped.
 * Returns null when no candidate serves a valid alternative — which
 * usually means the network agrees on the hash we rejected and we are
 * the forked node.
 */
async function resolveForkedBlock(
    blockNumber: number,
    rejectedHash: string,
    excludeIdentities: Set<string>,
    batch: SyncBatch,
): Promise<ForkRecoveryResult | null> {
    const selfId = getSharedState.publicKeyHex
    const candidates = peerManager
        .getAll()
        .filter(
            p =>
                p.sync.block >= blockNumber &&
                p.identity !== selfId &&
                !excludeIdentities.has(p.identity),
        )
        .slice(0, FORK_RECOVERY_MAX_PEERS)

    if (candidates.length === 0) {
        log.error(
            `[forkRecovery] No candidate peers to resolve block ${blockNumber}`,
        )
        return null
    }

    const request: RPCRequest = {
        method: "nodeCall",
        params: [
            {
                message: "getBlocks",
                data: { start: blockNumber, limit: 1 },
                muid: null,
            },
        ],
    }

    const settled = await batch.read(() => Promise.allSettled(
        candidates.map(async candidate => {
            const res = await Promise.race([
                candidate.call(request, false),
                sleep(FORK_POLL_TIMEOUT_MS).then(() => {
                    throw new Error(
                        `fork poll timed out after ${FORK_POLL_TIMEOUT_MS}ms`,
                    )
                }),
            ])
            if (res.result !== 200) {
                throw new Error(`getBlocks returned ${res.result}`)
            }
            const blocks = res.response as Block[]
            const block = blocks?.find(b => b.number === blockNumber)
            if (!block) {
                throw new Error(`no block ${blockNumber} in response`)
            }
            return { block, candidate }
        }),
    ))

    const variants = new Map<string, { block: Block; peers: Peer[] }>()
    for (const result of settled) {
        if (result.status !== "fulfilled") continue
        const { block, candidate } = result.value
        if (block.hash === rejectedHash) continue
        const variant = variants.get(block.hash)
        if (variant) {
            variant.peers.push(candidate)
        } else {
            variants.set(block.hash, { block, peers: [candidate] })
        }
    }

    if (variants.size === 0) {
        log.error(
            `[forkRecovery] No alternative variant for block ${blockNumber}: ` +
                "polled peers agree with the hash we rejected",
        )
        return null
    }

    const ordered = [...variants.values()].sort(
        (a, b) => b.peers.length - a.peers.length,
    )

    const recoveryDeadline = Math.min(batch.deadline, Date.now() + FORK_RECOVERY_TX_BUDGET_MS)
    for (const variant of ordered) {
        const verdict = await verifyBlock(variant.block as never)
        if (!verdict.valid) {
            log.error(
                `[forkRecovery] Variant ${variant.block.hash} of block ${blockNumber} is invalid: ${verdict.reason}`,
            )
            continue
        }

        for (const source of variant.peers) {
            if (Date.now() >= recoveryDeadline) {
                log.error(
                    `[forkRecovery] Out of time fetching the transactions of block ${blockNumber}`,
                )
                return null
            }
            try {
                const txs = await batch.read(() => askTxsForBlock(
                    variant.block,
                    source,
                    Math.min(recoveryDeadline, Date.now() + SIGNER_TX_FETCH_BUDGET_MS),
                    batch.stopped,
                ))
                log.info(
                    `[forkRecovery] Recovered block ${blockNumber} (${variant.block.hash}) from ${source.identity}`,
                )
                return { block: variant.block, txs, peer: source }
            } catch (e) {
                batch.check()
                log.error(
                    `[forkRecovery] Failed to fetch txs from ${source.identity}: ${e instanceof Error ? e.message : String(e)}`,
                )
            }
        }
    }

    return null
}

/**
 * Verify attrs, apply GCR edits and insert a synced block. Shared by
 * the batch loop and the fork-recovery path.
 *
 * @param next The block after it, when the batch holds it: its result
 *   root is checked against this block's results before they are stored
 * @returns False if the block was already inserted concurrently
 * @throws SyncBlockRejectedError when the served block disagrees with what
 *   the quorum signed or with the outcome of applying it here
 */
async function applySyncedBlock(
    block: Block,
    blockTxs: Transaction[],
    next: Block | undefined,
    batch: SyncBatch,
): Promise<boolean> {
    batch.check()
    await assertNoUnreconciledGcrState()

    const exists = await Chain.getBlockByNumber(block.number)
    if (exists) {
        log.error("Block already exists, skipping ...")
        return false
    }

    // Merge peerlist
    await mergePeerlist(block)
    batch.check()
    await verifyBlockAttrs(
        block,
        blockTxs,
        undefined,
        Math.min(batch.deadline, Date.now() + SIGNER_TX_FETCH_BUDGET_MS),
        batch,
    )
    batch.check()
    await applyVerifiedBlock(block, blockTxs, next, batch)

    log.info(
        `[batchDownloadBlocks] Block ${block.number} inserted successfully`,
    )
    return true
}

/**
 * Set once GCR edits are found persisted for a block that never landed.
 * A block's edits commit with the block, so this can only be state left by
 * an older binary. Local state is ahead of the chain from that moment on and
 * nothing in this process can reconcile it.
 */
let unreconciledGcrBlock: number | null = null

/**
 * The block whose GCR edits were left applied without it, or null. Consensus
 * reads it too: a round must not apply its own edits on top of that drift.
 */
export function unreconciledGcrBlockNumber(): number | null {
    return unreconciledGcrBlock
}

/**
 * Refuse to apply another synced block once state has drifted.
 *
 * The block-exists guard cannot catch this case: the failed block was never
 * inserted, so a retry would sail straight past it and apply the very same
 * GCR edits a second time, double-advancing nonces and balances. Fail fast
 * instead — every subsequent apply attempt would compound the corruption.
 *
 * The in-process latch alone is not enough: a restart clears it while the DB
 * still holds the orphaned edits. So we also check durable state — GCR edits
 * are stamped with the block that produced them, and an assignment above the
 * chain tip can only mean its block never landed.
 *
 * @throws when state has drifted and cannot be rolled back, or when the
 *   drift check cannot run (database error). In the second case the drift
 *   is unknown, so nothing is latched and the next call checks again.
 */
export async function assertNoUnreconciledGcrState(): Promise<void> {
    if (!getSharedState.runMainLoop) {
        throw new Error("[applySyncedBlock] refusing GCR state check during shutdown")
    }
    if (unreconciledGcrBlock !== null) {
        throw new Error(
            "[applySyncedBlock] refusing to apply further blocks: GCR state for block " +
                `${unreconciledGcrBlock} was applied without its block and local state has ` +
                "drifted from the chain. The node must be resynced from scratch.",
        )
    }

    const orphanedBlock = await findOrphanedGcrBlock()
    if (orphanedBlock === null) return

    const tip = await Chain.getLastStoredBlockNumber()
    if (!getSharedState.runMainLoop) {
        throw new Error("[applySyncedBlock] refusing GCR rollback during shutdown")
    }
    getSharedState.syncStatus = false
    log.warning(
        `[applySyncedBlock] GCR state for block ${orphanedBlock} exists but the block does not (chain tip is ${tip}); rolling it back`,
    )
    const recovered = await rollbackOrphanedGcrState(tip)
    if (recovered) return

    unreconciledGcrBlock = orphanedBlock
    throw new Error(
        "[applySyncedBlock] refusing to apply further blocks: GCR state for block " +
            `${orphanedBlock} exists but the block does not (chain tip is ${tip}) ` +
            "and its transactions are no longer in the mempool. Local state has drifted " +
            "from the chain — the node must be resynced from scratch.",
    )
}

/**
 * Undo GCR edits stamped above `tip` using the tx bodies still in the
 * mempool. False when any body is missing or any rollback fails; nothing is
 * changed in either case.
 */
export async function rollbackOrphanedGcrState(tip: number): Promise<boolean> {
    if (!getSharedState.runMainLoop) return false
    const db = await Datasource.getInstance()
    const repo = db.getDataSource().getRepository(GCRAssignedTx)
    const rows = await repo
        .createQueryBuilder("a")
        .select("DISTINCT a.tx_hash", "hash")
        .addSelect("a.block_number", "block")
        .where("a.block_number > :tip", { tip })
        .getRawMany<{ hash: string; block: number | string }>()
    const hashes = [...new Set(rows.map(r => r.hash))]
    const blocks = [...new Set(rows.map(r => Number(r.block)))]

    // Under nonceIntegrity a failed transaction also changed state (its fee
    // and nonce) and is stamped too, but a rollback replays every edit of a
    // stamped body as if it had applied. Undoing it from bodies alone would
    // corrupt state, so such a block needs a resync instead.
    const charging = blocks.find(block => isForkActive("nonceIntegrity", block - 1))
    if (charging !== undefined) {
        log.error(
            `[applySyncedBlock] cannot roll back orphaned GCR state: block ${charging} was applied under nonceIntegrity, where the bodies do not say which transactions failed`,
        )
        return false
    }

    const txs = await Mempool.getTransactionsByHashes(hashes)
    const found = new Set(txs.map(tx => tx.hash))
    const missing = hashes.filter(h => !found.has(h))
    if (missing.length > 0) {
        log.error(
            `[applySyncedBlock] cannot roll back orphaned GCR state: ${missing.length}/${hashes.length} tx bodies missing from the mempool`,
        )
        return false
    }

    // A settlement's fee credits are rebuilt from the body with the fee
    // split live now, which governance may have changed since the block
    // applied; the undo could then credit back other amounts.
    const settles =
        blocks.some(block => isForkActive("l2psSettlement", block - 1)) &&
        txs.some(tx => (tx.content?.type as string) === "l2psBatch")
    if (settles) {
        log.error(
            "[applySyncedBlock] cannot roll back orphaned GCR state: it holds an l2psBatch settlement, whose fee credits cannot be rebuilt from the body",
        )
        return false
    }

    // Undo in reverse apply order so a credit is never undone before the
    // spend that depended on it. All or nothing: the assignments are what
    // finds this orphan again after a restart, so writing the undos that
    // succeeded while keeping them would undo those same txs a second time
    // on the next attempt.
    const rollback = await HandleGCR.applyTransactions(
        orderDeterministically(txs as unknown as Transaction[]).reverse(),
        true,
        undefined,
        { defer: true },
    )
    if (rollback.failedTxs.length > 0 || !rollback.pending) {
        log.error(
            `[applySyncedBlock] cannot roll back orphaned GCR state: ${rollback.failedTxs.length}/${txs.length} rollback(s) failed: ${rollback.failedTxs.join(", ")}`,
        )
        return false
    }
    const pending = rollback.pending
    await HandleGCR.gcrWriteMutex.runExclusive(() =>
        db.getDataSource().transaction(async em => {
            if (!getSharedState.runMainLoop) {
                throw new Error("[applySyncedBlock] refusing GCR rollback during shutdown")
            }
            await pending.write(em)
            for (const block of blocks) {
                await HandleGCR.deleteAssignedTxsForBlock(block, em)
            }
        }),
    )
    await pending.afterCommit()
    log.info(
        `[applySyncedBlock] rolled back ${txs.length} tx(s) stamped for block(s) ${blocks.join(", ")}; resuming sync at tip ${tip}`,
    )
    return true
}

/** Postgres SQLSTATE undefined_table: "relation ... does not exist". */
const PG_UNDEFINED_TABLE = "42P01"

/**
 * TypeORM's QueryFailedError copies the pg error's fields onto itself and
 * keeps the original as driverError; either may carry the SQLSTATE.
 */
function isMissingTableError(e: unknown): boolean {
    const err = e as { code?: unknown; driverError?: { code?: unknown } } | null
    return (
        err?.code === PG_UNDEFINED_TABLE ||
        err?.driverError?.code === PG_UNDEFINED_TABLE
    )
}

/**
 * Highest block stamped on a GCR assignment that sits above the chain tip,
 * or null when GCR state and chain history agree. Stamps commit with their
 * block, so a stamp above the tip was left by an older binary.
 *
 * @throws {GcrDriftProbeError} when the check cannot run for any reason but
 *   a missing table: the drift is then unknown, and nothing may be applied
 *   on top of it
 */
async function findOrphanedGcrBlock(): Promise<number | null> {
    try {
        const tip = await Chain.getLastStoredBlockNumber()
        const db = await Datasource.getInstance()
        const repo = db.getDataSource().getRepository(GCRAssignedTx)
        const highest = await repo
            .createQueryBuilder("a")
            .select("MAX(a.block_number)", "max")
            .getRawOne<{ max: number | string | null }>()

        const highestAssigned = Number(highest?.max ?? 0)
        if (!Number.isFinite(highestAssigned) || highestAssigned <= tip) {
            return null
        }
        return highestAssigned
    } catch (e) {
        const reason = getErrorMessage(e)
        // On a fresh node the table may not exist yet, so nothing has drifted.
        if (isMissingTableError(e)) {
            log.debug(
                `[applySyncedBlock] could not check for orphaned GCR state: ${reason}`,
            )
            return null
        }
        // Anything else (a lost connection, a statement timeout, an exhausted
        // pool) leaves the drift unknown, not absent. Refuse this apply but do
        // not latch: the next attempt probes again.
        log.warning(
            `[applySyncedBlock] could not check for orphaned GCR state; not applying until it can: ${reason}`,
        )
        throw new GcrDriftProbeError(
            "[applySyncedBlock] refusing to apply: the check for orphaned GCR " +
                `state failed: ${reason}`,
            { cause: e },
        )
    }
}

/**
 * Check a served block against local state, apply it and insert it.
 *
 * The block hash commits to transaction hashes only, so bodies, statuses and
 * the state they produce are verified here instead: bodies hash and verify
 * against the committed hashes, the forger's native table hashes match the
 * state before the block, and each status equals what applying the
 * transaction does on this node. The apply is held in memory until every
 * status agrees, then committed in the block's own database transaction, so
 * a rejected block and a failed insert both leave the state untouched.
 * With the next block in hand, its result root must match the results about
 * to be stored: once stored, a status is final and a failure code changes
 * only by repair against a later verified block.
 * The block is stored with only the signatures its quorum counted.
 *
 * @throws SyncBlockRejectedError when the block must not be applied
 * @throws SignatureCheckUnavailableError when its signatures could not be
 *   checked here again: no peer is at fault, the round ends and retries
 */
async function applyVerifiedBlock(
    block: Block,
    txs: Transaction[],
    next?: Block,
    batch?: SyncBatch,
): Promise<void> {
    if (!getSharedState.runMainLoop) {
        throw new Error("[applySyncedBlock] refusing block apply during shutdown")
    }
    let certified: Block
    try {
        certified = await withCountedSignatures(block)
    } catch (e) {
        // Not the peer's fault: the caller ends the round and retries
        if (e instanceof SignatureCheckUnavailableError) throw e
        throw new SyncBlockRejectedError(
            e instanceof Error ? e.message : getErrorMessage(e),
        )
    }
    await verifyBlockTransactions(block, txs)
    await verifyNativeTablesHashes(block)
    const plan = await planBlockOutcome(block, txs)

    await trackBlockApply(async () => {
        batch?.check()
        if (!getSharedState.runMainLoop) {
            throw new Error("[applySyncedBlock] refusing GCR apply during shutdown")
        }
        const outcome = await applyBlockEdits(plan.toApply, block, {
            defer: true,
        })
        const local = localStatuses(plan, outcome)
        const disagreeing = statusDisagreements(txs, local)

        if (disagreeing.length > 0) {
            throw new SyncBlockRejectedError(
                `statuses of block ${block.number} disagree with the local outcome for ${disagreeing.length} tx(s), first ${disagreeing[0]}`,
            )
        }

        pinFailureCodes(txs, plan)
        pinResultCodes(txs, plan, block.number)
        // Rejects only what this peer served: the caller cools it down and
        // syncs the block from another one.
        await checkResultsAgainstNextBlock(block, txs, next)
        if (!getSharedState.runMainLoop) {
            throw new Error("[applySyncedBlock] refusing block insert during shutdown")
        }
        // attrs are not hashed: a copy served or pushed without the summary
        // is stored with the one derived here, so it is never served empty
        if (certified.attrs?.["gcrAppliedTxCount"] == null) {
            certified.attrs = { ...(certified.attrs ?? {}), ...appliedSummary(txs) }
        }
        await insertBlockOrHalt(certified, txs, outcome.pending)
    })
}

/** The applied-transaction summary a forger writes into a block's attrs. */
function appliedSummary(txs: Transaction[]): Record<string, unknown> {
    const hashes = orderDeterministically(txs)
        .filter(tx => tx.status === TRANSACTION_STATUS.CONFIRMED)
        .map(tx => tx.hash)
    return {
        gcrAppliedTxCount: hashes.length,
        gcrAppliedTxsHash: Hashing.sha256(JSON.stringify(hashes)),
        gcrAppliedTxs: hashes,
    }
}

/**
 * Insert a block together with the state its transactions produced. The
 * insert is one database transaction, so a failure leaves neither the block
 * nor its edits, and a retry starts from the state before the block.
 */
async function insertBlockOrHalt(
    block: Block,
    blockTxs: Transaction[],
    pending?: PendingGCRWrite,
): Promise<void> {
    try {
        await Chain.insertBlock(block, blockTxs, undefined, pending)
    } catch (e) {
        getSharedState.syncStatus = false
        log.error(
            `[applySyncedBlock] block ${block.number} failed to insert; its GCR edits were not committed: ` +
                `${e instanceof Error ? e.message : String(e)}`,
        )
        // Disk may hold the block while memory does not: sync skips a stored
        // block, so only a restart derives memory from disk again. The throw
        // ends this apply, which the shutdown waits for.
        if (e instanceof CommittedBlockFollowUpError) {
            log.error(`[applySyncedBlock] ${e.message}; shutting down`)
            stopAfterCommittedBlockFailure(e)
        }
        throw e
    }

    await recordSyncedBlock(block)
}

/**
 * verifyBlock, repairing the stored failure codes of the parent when they
 * are all `block` disagrees with. The parent may have been stored at the
 * head with no child to check its codes against; `block`, once its quorum
 * and everything else verify, says which codes the network committed, and
 * the codes `peer` serves are kept only if they give exactly that root.
 */
async function verifySyncedBlock(
    block: Block,
    peer: Peer | undefined,
    fetchDeadline?: number,
    stop: () => boolean = batchDownloadIsStopping,
    batch?: SyncBatch,
): Promise<BlockVerification | "cancelled" | "repair-timeout"> {
    const repairBudget = batch?.repair
    const verdict = await verifyBlock(block as never)
    if (verdict.valid || !verdict.parentResultsMismatch || !peer) return verdict

    const rest = await verifyBlock(block as never, undefined, {
        skipParentResults: true,
    })
    const parent = rest.valid
        ? await Chain.getBlockByNumber(block.number - 1)
        : null
    const committed = (block.content as unknown as Record<string, unknown>)
        ?.parent_results_root
    if (!parent || typeof committed !== "string") return verdict

    let repaired: number | null
    try {
        // The deadline bounds transaction fetch time. Small partial replies can end it earlier.
        if (stop()) return "cancelled"
        const deadline = repairBudget
            ? getBatchRepairDeadline(repairBudget, fetchDeadline)
            : Math.min(
                  fetchDeadline ?? Infinity,
                  Date.now() + FORK_RECOVERY_TX_BUDGET_MS,
              )
        if (Date.now() >= deadline) {
            return repairBudget ? "repair-timeout" : verdict
        }
        const fetch = () => askTxsForBlock(parent as never, peer, deadline, stop)
        const served = batch ? await batch.read(fetch) : await fetch()
        if (stop()) return "cancelled"
        if (Date.now() >= deadline) {
            return repairBudget ? "repair-timeout" : verdict
        }
        const servedHashes = new Set(served.map(tx => tx.hash))
        if (parent.content.ordered_transactions.some(hash => !servedHashes.has(hash))) {
            return verdict
        }
        repaired = await repairParentResultCodes(parent, committed, served)
    } catch (e) {
        if (stop()) return "cancelled"
        if (repairBudget && Date.now() >= getBatchRepairDeadline(repairBudget, fetchDeadline)) {
            return "repair-timeout"
        }
        log.warning(
            `[sync] could not repair the results of block ${parent.number} from ${peer.identity}: ${e instanceof Error ? e.message : String(e)}`,
        )
        return verdict
    }
    if (repaired === null) return verdict
    log.warning(
        `[sync] rewrote ${repaired} failure code(s) of block ${parent.number} to the results block ${block.number} commits to`,
    )
    return await verifyBlock(block as never)
}

/**
 * Block `parent.number + 1` as `peer` serves it, for checking the results
 * `parent` is about to store. They depend on transaction attrs the peer
 * serves unsigned, so while `peer` claims to be past `parent` it is not
 * stored without its child in hand; a block stored at the head has its
 * failure codes repaired when its child arrives. Only the asked peer's own
 * claim counts, as the peer advertises it (claimedHeight), not the height
 * capped at our head that fast sync works towards (peerHeight): another
 * peer's self-attested height would leave an honest peer at `parent` unable
 * to sync it, and discredit it for the miss.
 *
 * @returns the child; undefined when none is needed or `peer` has none yet;
 *   null when `peer` claims one but did not serve it
 */
async function fetchChildBlock(
    peer: Peer,
    parent: Block,
    batch: SyncBatch,
): Promise<Block | null | undefined> {
    const number = parent.number + 1
    if (!isForkActive(FINALITY_FORK, number)) return undefined

    const response = await peer.longCall(
        {
            method: "nodeCall",
            params: [
                {
                    message: "getBlocks",
                    data: { start: number, limit: 1 },
                    muid: null,
                },
            ],
        },
        true,
        { protocol: "http", sleepTime: 1000, retries: 3, allowedCodes: [404], stopRetry: batch.stopped },
    )
    const served =
        response.result === 200 && Array.isArray(response.response)
            ? (response.response as Block[]).find(b => b?.number === number)
            : undefined
    if (served) return served
    return claimedHeight(peer) > parent.number ? null : undefined
}

function batchDownloadIsStopping(): boolean {
    return !getSharedState.runMainLoop || getSharedState.isShuttingDown
}

function batchIsStopping(): boolean {
    return batchDownloadIsStopping() || getSharedState.fastSyncAborted
}

class BatchStopped extends Error {}

class SyncBatch {
    readonly started = Date.now()
    deadline = this.started + txFetchBudgetMs(0)
    readonly repair: BatchRepairBudget = {}
    busyRetries = 0

    private cancelled = false

    stopped = () => {
        this.cancelled ||= batchIsStopping() || Date.now() >= this.deadline
        return this.cancelled
    }

    check = () => {
        if (this.stopped()) throw new BatchStopped()
    }

    // Only race reads. Once block edits start, finish them under syncLock.
    async read<T>(request: () => Promise<T>): Promise<T> {
        this.check()
        let timer: ReturnType<typeof setTimeout> | undefined
        try {
            return await Promise.race([
                request(),
                new Promise<never>((_, reject) => {
                    const poll = () => {
                        if (this.stopped()) return reject(new BatchStopped())
                        const left = this.deadline - Date.now()
                        timer = setTimeout(poll, getSharedState.fastSyncCount ? Math.min(100, left) : left)
                    }
                    poll()
                }),
            ])
        } finally {
            clearTimeout(timer)
            this.check()
        }
    }
}

type BatchRepairBudget = { deadline?: number }

function getBatchRepairDeadline(
    budget: BatchRepairBudget,
    externalDeadline?: number,
): number {
    budget.deadline ??= Date.now() + FORK_RECOVERY_TX_BUDGET_MS
    return Math.min(externalDeadline ?? Infinity, budget.deadline)
}

type BatchDownloadResult = boolean | "repair-timeout"

async function recoverRejectedBatchBlock(
    block: Block,
    peer: Peer,
    verdict: BlockVerification,
    batch: SyncBatch,
): Promise<never> {
    log.error(
        `[batchDownloadBlocks] Rejecting block ${block.number} (${block.hash}): ${verdict.reason}`,
    )

    const recovered = await resolveForkedBlock(
        block.number,
        block.hash,
        new Set([peer.identity]),
        batch,
    )
    batch.check()

    if (!recovered) {
        throw new ForkedPeerError(
            `No valid variant found for forked block ${block.number}`,
            null,
        )
    }

    try {
        const child = await batch.read(() => fetchChildBlock(recovered.peer, recovered.block, batch))
        // Without its child the block is synced on the next round
        // from the recovery source, together with the child
        if (child !== null) {
            await applySyncedBlock(
                recovered.block,
                recovered.txs,
                child,
                batch,
            )
        }
    } catch (error) {
        batch.check()
        if (!(error instanceof SyncBlockRejectedError)) throw error
        log.error(
            `[batchDownloadBlocks] Recovered block ${block.number} from ${recovered.peer.identity} rejected: ${error.message}`,
        )
        cooldownPeer(recovered.peer.identity, error.message)
        throw new ForkedPeerError(
            `Recovered variant of block ${block.number} was rejected`,
            null,
        )
    }

    // The rest of this batch builds on the rejected hash;
    // abandon it and continue from the recovery source
    throw new ForkedPeerError(
        `Recovered forked block ${block.number} from ${recovered.peer.identity}`,
        recovered.peer,
    )
}

async function processBatchBlock(
    block: Block,
    index: number,
    sorted: Block[],
    tailChild: Block | null | undefined,
    /** The first block's transactions, fetched once it verified. */
    txMap: Record<string, Transaction>,
    peer: Peer,
    batch: SyncBatch,
): Promise<BatchDownloadResult> {
    batch.check()
    // Hash + signature quorum on EACH historical block before insert
    // (height-stable signer set), and before its transactions are fetched
    const verdict = await verifySyncedBlock(block, peer, batch.deadline, batch.stopped, batch)
    batch.check()
    if (verdict === "cancelled") throw new BatchStopped()
    if (verdict === "repair-timeout") {
        cooldownPeer(peer.identity, "parent repair unfinished at the batch repair timeout", true)
        return "repair-timeout"
    }
    if (!verdict.valid) {
        await recoverRejectedBatchBlock(block, peer, verdict, batch)
    }

    // Fetched per block and dropped once it is applied, so a batch holds
    // one block's transactions at a time
    const served = index > 0 ? await askTxsForBlocksBatch([block], peer, batch) : txMap
    const blockTxs = block.content.ordered_transactions
        .map(txHash => served[txHash])
        .filter(tx => !!tx)

    let inserted: boolean
    try {
        inserted = await applySyncedBlock(
            block,
            blockTxs,
            sorted[index + 1] ?? tailChild,
            batch,
        )
    } catch (error) {
        batch.check()
        if (!(error instanceof SyncBlockRejectedError)) throw error
        log.error(
            `[batchDownloadBlocks] Rejecting block ${block.number} (${block.hash}) from ${peer.identity}: ${error.message}`,
        )
        // The caller rotates to the next peer on a false return
        cooldownPeer(peer.identity, error.message)
        return false
    }
    if (!inserted) {
        return false
    }
    // Verified and applied: a live catch-up from the peer goes on, however
    // long the whole batch takes
    renewCatchUp(peer)
    return true
}

/**
 * Download and process a batch of blocks from a peer
 *
 * @param peer - The peer to download blocks from
 * @param startBlock - The first block number to download
 * @param endBlock - The last block number to download (inclusive)
 * @returns True if all blocks were downloaded and processed successfully
 */
/**
 * Batch size per peer after a reply over the peer reply cap (413): blocks a
 * peer stores carry unsigned fields, so a full batch from it can be too large
 * to read while a smaller one is not.
 */
const shrunkBatchSize = new Map<string, number>()
const SHRUNK_BATCH_PEERS_MAX = 1024

function rememberShrunkBatch(peer: Peer, size: number): void {
    if (shrunkBatchSize.size >= SHRUNK_BATCH_PEERS_MAX) shrunkBatchSize.clear()
    shrunkBatchSize.set(peer.identity, size)
}

/**
 * Whether `received` is the newest end of the run asked for, cut short by
 * the server's page byte cap: fewer blocks, all inside the run, none of them
 * its first.
 */
function pageShortened(received: readonly Block[], startBlock: number, limit: number): boolean {
    return (
        received.length < limit &&
        received.every(
            block =>
                typeof block?.number === "number" &&
                block.number > startBlock &&
                block.number < startBlock + limit,
        )
    )
}

async function batchDownloadBlocks(
    peer: Peer,
    startBlock: number,
    endBlock: number,
    batch: SyncBatch,
): Promise<BatchDownloadResult> {
    const batchSize = Math.min(
        getSharedState.batchSyncBlockSize,
        shrunkBatchSize.get(peer.identity) ?? Number.POSITIVE_INFINITY,
    )
    const knownPeerHeight = peerHeight(peer)
    const cappedEnd =
        knownPeerHeight >= startBlock
            ? Math.min(endBlock, knownPeerHeight)
            : endBlock
    const totalBlocks = cappedEnd - startBlock + 1
    const limit = Math.min(totalBlocks, batchSize)

    log.debug(
        `[batchDownloadBlocks] Fetching ${limit} blocks from ${startBlock} to ${
            startBlock + limit - 1
        }`,
    )

    // Fetch batch of blocks
    const blocksRequest: RPCRequest = {
        method: "nodeCall",
        params: [
            {
                message: "getBlocks",
                data: { start: startBlock + limit - 1, limit },
                muid: null,
            },
        ],
    }

    // 413 comes back at once: the batch is shrunk below, not resent as is
    const blocksResponse = await batch.read(() => peer.longCall(blocksRequest, true, {
        protocol: "http",
        sleepTime: 1000,
        retries: 3,
        allowedCodes: [413],
        stopRetry: batch.stopped,
    }))

    // Handle errors
    if (blocksResponse.result === 400) {
        log.error("[batchDownloadBlocks] Peer is offline")
        throw new PeerUnreachableError("Peer is offline")
    }

    if (blocksResponse.result === 404) {
        log.error("[batchDownloadBlocks] Blocks not found")
        throw new BlockNotFoundError("Blocks not found")
    }

    if (blocksResponse.result === 413 && limit > 1) {
        const smaller = Math.floor(limit / 2)
        log.warning(
            `[batchDownloadBlocks] ${limit} blocks from ${peer.identity} exceed the reply cap; asking for ${smaller}`,
        )
        rememberShrunkBatch(peer, smaller)
        return batchDownloadBlocks(peer, startBlock, endBlock, batch)
    }

    if (blocksResponse.result !== 200) {
        log.error(
            `[batchDownloadBlocks] Unexpected response: ${blocksResponse.result}`,
        )
        return false
    }

    const received = blocksResponse.response as Block[]
    if (!Array.isArray(received) || received.length === 0) {
        log.error("[batchDownloadBlocks] No blocks received")
        return false
    }
    // A page ends at the peer's byte cap from its newest end: the blocks it
    // holds fit, so the same peer is asked for that many from startBlock.
    if (limit > 1 && pageShortened(received, startBlock, limit)) {
        const smaller = received.length
        log.warning(
            `[batchDownloadBlocks] ${peer.identity} served ${smaller} of ${limit} blocks, not from ${startBlock}; asking for ${smaller}`,
        )
        rememberShrunkBatch(peer, smaller)
        return batchDownloadBlocks(peer, startBlock, endBlock, batch)
    }
    // Only the first block is verified before the transactions are fetched,
    // so the rest must be the run asked for: extra or unlinked blocks would
    // make the node fetch whatever transaction lists they name.
    const blocks = contiguousBatch(received, startBlock, limit)
    if (blocks.length === 0) {
        log.error(
            `[batchDownloadBlocks] ${peer.identity} did not serve block ${startBlock} first`,
        )
        return false
    }
    if (blocks.length < received.length) {
        log.warning(
            `[batchDownloadBlocks] kept ${blocks.length} of ${received.length} blocks from ${peer.identity}: the rest were outside ${startBlock}..${startBlock + limit - 1} or not linked`,
        )
    }

    // Process each block in order. Order matters for the height-stable
    // verify: each block's validator set (valid_at <= number-1) is already
    // persisted by the time the next block is checked.
    const sorted = blocks

    // The first block's parent and validator set are stored already, so it
    // is verified before any transaction is fetched. A later block's are
    // fetched only once it verifies (processBatchBlock): an unverified block
    // could name anything for the node to fetch and hold.
    const hashes = sorted.reduce((sum, block) => {
        const names = block.content?.ordered_transactions
        return sum + (Array.isArray(names) ? names.length : 0)
    }, 0)
    batch.deadline = batch.started + txFetchBudgetMs(hashes)
    batch.check()
    const first = await verifySyncedBlock(sorted[0], peer, batch.deadline, batch.stopped, batch)
    batch.check()
    if (first === "cancelled") throw new BatchStopped()
    if (first === "repair-timeout") {
        cooldownPeer(peer.identity, "parent repair unfinished at the batch repair timeout", true)
        return "repair-timeout"
    }
    if (!first.valid) await recoverRejectedBatchBlock(sorted[0], peer, first, batch)
    const txMap = await askTxsForBlocksBatch([sorted[0]], peer, batch)

    const tailChild = await batch.read(() => fetchChildBlock(peer, sorted.at(-1), batch))
    // A tail left out still serves as the child of the block before it.
    const ordered = tailChild === null ? sorted.slice(0, -1) : sorted
    if (tailChild === null) {
        log.warning(
            `[batchDownloadBlocks] ${peer.identity} did not serve block ${sorted.at(-1).number + 1}; ` +
                `leaving block ${sorted.at(-1).number} to a peer that can`,
        )
    }
    for (const [index, block] of ordered.entries()) {
        const processed = await processBatchBlock(
            block,
            index,
            sorted,
            tailChild,
            txMap,
            peer,
            batch,
        )
        if (processed !== true) return processed
    }

    // The caller moves on to a peer that can serve the child
    if (tailChild === null) return false

    log.debug(
        `[batchDownloadBlocks] Successfully processed batch of ${blocks.length} blocks`,
    )
    return true
}

/**
 * Wait for the next block to be generated and download it
 *
 * @param peer - The peer to wait for the next block
 * @returns True if the block was downloaded successfully, false otherwise
 */
async function waitForNextBlock() {
    try {
        log.debug(
            "[waitForNextBlock] Waiting for next block 🥳🥳🥳🥳🥳🥳🥳🥳🥳",
        )
        const [newBlock, peer] = await Waiter.wait(
            Waiter.keys.SYNC_WAIT_FOR_BLOCK,
            120_000,
        )
        log.debug("[waitForNextBlock] Block received: " + newBlock.number)

        return await syncBlockIfRunning(newBlock as Block, peer)
    } catch (error) {
        if (error instanceof TimeoutError) {
            log.error("[waitForNextBlock] Timeout waiting for next block")
            return false
        }

        handleError(error, "SYNC")
        return false
    }
}

/**
 * Trigger L2PS mempool sync with peer in background (non-blocking)
 */
function triggerL2PSSync(peer: Peer): void {
    if (!getSharedState.l2psJoinedUids?.length || !peer) {
        return
    }

    for (const l2psUid of getSharedState.l2psJoinedUids) {
        syncL2PSWithPeer(peer, l2psUid)
            .then(() => {
                log.debug(`[Sync] L2PS mempool synced: ${l2psUid}`)
            })
            .catch(error => {
                log.error(
                    `[Sync] L2PS sync failed for ${l2psUid}:`,
                    error.message,
                )
            })
    }
}

/**
 * Find the next available peer with highest block, excluding seen peers
 */
function findNextAvailablePeer(seenPeers: Set<string>): Peer | null {
    const next = selectSyncPeer(
        getSharedState.lastBlockNumber + 1,
        getSharedState.batchSyncBlockSize,
        seenPeers,
    )
    if (!next) {
        return null
    }

    log.info("[fastSync] Switched to peer: " + next.connection.string)
    return next
}

/**
 * Request the blocks from the peer
 *
 * @returns True if the blocks were synced successfully, false otherwise
 */
async function requestBlocks(): Promise<boolean> {
    const seenPeers = new Set<string>()
    let peer = selectSyncPeer(
        getSharedState.lastBlockNumber + 1,
        getSharedState.batchSyncBlockSize,
    )
    if (!peer) {
        log.error("[requestBlocks] No peer can serve the blocks we need")
        return false
    }

    while (getSharedState.lastBlockNumber < latestBlock()) {
        if (batchIsStopping()) return false
        // if (latestBlock() === SecretaryManager.lastBlockRef) {
        //     log.debug("Attempting to sync consensus block, returning ...")
        //     return true
        // }

        log.debug("[requestBlocks] Requesting blocks ... 🔄🔄🔄🔄🔄🔄🔄🔄🔄")
        const startBlock = getSharedState.lastBlockNumber + 1
        const endBlock = latestBlock()
        const blocksToSync = endBlock - startBlock + 1

        log.debug(
            `[requestBlocks] Need to sync ${blocksToSync} blocks (${startBlock} to ${endBlock})`,
        )

        try {
            // Download batch of blocks
            const ok = await batchDownloadBlocks(peer, startBlock, endBlock, new SyncBatch())
            if (!getSharedState.runMainLoop) return false
            if (ok !== true) {
                if (ok === false) discreditAdvertisedHeight(peer)
                seenPeers.add(peer.identity)
                const next = findNextAvailablePeer(seenPeers)
                if (!next) return latestBlock() === getSharedState.lastBlockNumber
                peer = next
                continue
            }
            creditAdvertisedHeight(peer)
            // Trigger L2PS sync
            triggerL2PSSync(peer)
            if (peerHeight(peer) <= getSharedState.lastBlockNumber) {
                const next = findNextAvailablePeer(seenPeers)
                if (!next) return latestBlock() === getSharedState.lastBlockNumber
                peer = next
            }

            log.debug(
                `[requestBlocks] Batch sync completed. Current block: ${getSharedState.lastBlockNumber}`,
            )
        } catch (error) {
            if (error instanceof BatchStopped) {
                if (batchDownloadIsStopping()) {
                    log.info(`[batchDownloadBlocks] Shutdown in progress, stopping before block ${getSharedState.lastBlockNumber + 1}`)
                    return false
                }
                cooldownPeer(peer.identity, "batch budget reached")
                if (getSharedState.fastSyncAborted) return false
                if (getSharedState.fastSyncCount === 0) rememberExhaustedBootSource(peer.identity)
                seenPeers.add(peer.identity)
                const next = findNextAvailablePeer(seenPeers)
                if (!next) return false
                peer = next
                continue
            }
            if (error instanceof CommittedBlockFollowUpError) return false
            if (!getSharedState.runMainLoop) return false
            // Neither cooled nor discredited: the peer served nothing wrong
            if (error instanceof SignatureCheckUnavailableError) {
                log.warning(
                    `[requestBlocks] Ending this sync round, a block's signatures could not be checked here: ${error.message}`,
                )
                return false
            }
            handleError(error, "SYNC", { source: "block download" })
            // Handle chain head reached
            if (error instanceof BlockNotFoundError) {
                log.info(
                    "[requestBlocks] Reached end of available blocks on peer",
                )
                discreditAdvertisedHeight(peer)
                seenPeers.add(peer.identity)
                const next = findNextAvailablePeer(seenPeers)
                if (!next) break
                peer = next
                continue
            }

            // Handle a forked peer: continue from the recovery source,
            // or abort the round safely when no valid variant exists
            if (error instanceof ForkedPeerError) {
                discreditAdvertisedHeight(peer)
                seenPeers.add(peer.identity)
                cooldownPeer(peer.identity, error.message)

                if (error.validSource) {
                    peer = error.validSource
                    log.info(
                        `[requestBlocks] Switched to fork-recovery source: ${peer.connection.string}`,
                    )
                    continue
                }

                log.error(
                    "[requestBlocks] No valid variant for forked block; aborting this sync round",
                )
                return false
            }

            // Handle peer unreachable - switch to next peer
            if (error instanceof PeerUnreachableError) {
                log.debug(
                    `[requestBlocks] Peer ${peer.identity} is unreachable. Switching to next peer.`,
                )
                discreditAdvertisedHeight(peer)
                seenPeers.add(peer.identity)
                cooldownPeer(peer.identity, "unreachable during batch sync")

                const next = findNextAvailablePeer(seenPeers)
                if (!next) {
                    log.error("[requestBlocks] No more peers available to sync")
                    return false
                }

                peer = next
                log.info(
                    `[requestBlocks] Switched to peer: ${peer.connection.string}`,
                )

                // Retry the current batch with new peer
                continue
            }

            // The local drift check failed: stop this round without
            // cooling the peer down.
            if (error instanceof GcrDriftProbeError) {
                log.error(
                    `[requestBlocks] Local drift check failed; stopping this sync round without blaming peer ${peer.identity}: ${error.message}`,
                )
                return false
            }

            // Unknown error - log and break
            log.error(
                `[requestBlocks] Unexpected error during batch sync: ${
                    error instanceof Error ? error.message : "Unknown error"
                }`,
            )
            // What the peer served may be what threw: the next round
            // prefers another peer instead of retrying this one first.
            cooldownPeer(peer.identity, "unexpected error during batch sync")
            return false
        }
    }

    log.info("[requestBlocks] Block sync completed successfully")
    return latestBlock() === getSharedState.lastBlockNumber
}

// REVIEW Applying GCREdits to the tables
export async function syncGCRTables(txs: Transaction[], block?: Block) {
    // apply only transaction with confirmed status
    return await applyBlockEdits(
        txs.filter(tx => tx.status === TRANSACTION_STATUS.CONFIRMED),
        block,
    )
}

/**
 * Apply the given transactions in canonical order and report which took
 * effect, which mutate nothing and which failed. With `defer`, the state is
 * returned as `pending` for the caller to commit with the block.
 */
async function applyBlockEdits(
    txs: Transaction[],
    block?: Block,
    options: ApplyTransactionsOptions = {},
) {
    // sort transactions deterministic
    const sortedTxs = orderDeterministically(txs)
    const clock = block
        ? { height: block.number, timestampSec: block.content.timestamp }
        : undefined

    const nonceTrace = debugAssertionsEnabled()
        ? readNonceTrace(block?.attrs)
        : null

    if (!nonceTrace) {
        return await HandleGCR.applyTransactions(
            sortedTxs,
            false,
            clock,
            options,
        )
    }

    return await applyWithSyncedNonceTrace(
        block.number,
        nonceTrace,
        !!options.defer,
        () => HandleGCR.applyTransactions(sortedTxs, false, clock, options),
    )
}

// Helper function to ask for the transactions in a block
/** Full block body fetch: the block endpoint, then the whole hash list. */
async function fetchAllBlockTxs(
    block: Block,
    peer: Peer,
    deadline: number,
    stop?: () => boolean,
): Promise<Transaction[]> {
    const stopRetry = () => (stop?.() ?? false) || Date.now() >= deadline
    const res = await peer.longCall(
        {
            method: "nodeCall",
            params: [
                {
                    message: "getBlockTransactions",
                    data: { blockHash: block.hash },
                },
            ],
        },
        true,
        { protocol: "http", sleepTime: 1000, retries: 3, stopRetry },
    )
    if (
        res.result === 200 &&
        Array.isArray(res.response) &&
        res.response.length > 0
    ) {
        return res.response as Transaction[]
    }
    const byHash = new Map<string, Transaction>()
    let smallPartialReplies = 0
    await fetchTxsInBatches(
        block.content.ordered_transactions,
        getSharedState.batchSyncTxSize,
        async batch => {
            const reply = await peer.longCall(
                {
                    method: "nodeCall",
                    params: [
                        {
                            message: "getTxsByHashes",
                            data: { hashes: batch },
                        },
                    ],
                },
                true,
                { protocol: "http", sleepTime: 1000, retries: 3, stopRetry },
            )
            if (reply.result !== 200 || !Array.isArray(reply.response)) {
                return null
            }
            const wanted = new Set(batch)
            const served: string[] = []
            const servedSet = new Set<string>()
            let usefulBytes = 0
            for (const tx of reply.response as Transaction[]) {
                if (!tx || !wanted.has(tx.hash)) continue
                byHash.set(tx.hash, tx)
                if (!servedSet.has(tx.hash)) {
                    servedSet.add(tx.hash)
                    served.push(tx.hash)
                    usefulBytes += canonicalTxBytes(tx, block.number)
                }
            }
            if (served.length > 0 && served.length < batch.length) {
                smallPartialReplies = usefulBytes < TX_REPLY_MAX_BYTES / 4
                    ? smallPartialReplies + 1
                    : 0
                if (smallPartialReplies >= 2) {
                    log.warning(
                        `Peer ${peer.identity} served ${smallPartialReplies} small partial replies for block ${block.number}; stopping the fetch`,
                    )
                    return null
                }
            } else {
                smallPartialReplies = 0
            }
            return served
        },
        { deadline, stop },
    )
    return [...byHash.values()]
}

/**
 * Bytes `tx` holds as its hash covers it: its content as signed, or 0 when
 * the content does not hash to `tx.hash`. A partial reply's progress is
 * measured in these, so fields the peer adds, signed or not, count nothing.
 */
function canonicalTxBytes(tx: Transaction, blockNumber: number): number {
    try {
        const serialized = serializeTransactionContent(tx.content, blockNumber)
        return Hashing.sha256(serialized) === tx.hash ? Buffer.byteLength(serialized) : 0
    } catch {
        return 0
    }
}

/**
 * Transactions for a block we are about to apply, always fetched from the
 * peer: a tx's final status and failure attrs are decided in the round and
 * only the forger's copy carries them.
 */
export async function askTxsForBlock(
    block: Block,
    peer: Peer,
    deadline?: number,
    stop?: () => boolean,
): Promise<Transaction[]> {
    const ordered = block.content.ordered_transactions
    if (!Array.isArray(ordered) || ordered.length === 0) {
        return []
    }
    deadline ??= Date.now() + txFetchBudgetMs(ordered.length)

    // Each fetch retries with sleeps in between, so a peer that stalls would
    // otherwise keep a caller holding syncLock far past its budget. Nothing
    // has been applied yet, so abandoning the fetch is safe.
    const remaining = deadline - Date.now()
    if (remaining <= 0) {
        throw new Error(
            `transactions of block ${block.number} from ${peer?.identity}: no time left to fetch them`,
        )
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
        const served = await Promise.race([
            fetchAllBlockTxs(block, peer, deadline, stop),
            new Promise<never>((_, reject) => {
                timer = setTimeout(
                    () =>
                        reject(
                            new Error(
                                `transactions of block ${block.number} from ${peer?.identity} not received within ${remaining}ms`,
                            ),
                        ),
                    remaining,
                )
            }),
        ])
        if (Date.now() > deadline) {
            throw new Error(
                `transactions of block ${block.number} from ${peer?.identity} not received by the fetch deadline`,
            )
        }
        return served
    } finally {
        clearTimeout(timer)
    }
}

// Helper function to merge the peerlist from the last block
export async function mergePeerlist(block: Block): Promise<string[]> {
    const blockPeerlist = block.content.peerlist
    const ourPeerlist = PeerManager.getInstance().getPeers()
    const mergedPeers: string[] = []

    const ourPeerIdentities = new Set(
        ourPeerlist.map(peer => peerIdentityKey(peer.identity)),
    )

    for (const peer of blockPeerlist) {
        if (typeof peer === "string") {
            continue
        }
        const peerObject = Peer.fromIPeer(peer)

        if (ourPeerIdentities.has(peerIdentityKey(peerObject.identity))) {
            continue
        }

        const [added] = peerManager.addPeer(peerObject)
        if (added) {
            mergedPeers.push(peerObject.identity)
        }
    }

    // REVIEW: Phase 3c-3 - Exchange L2PS participation with newly discovered peers
    // Inform new peers about our L2PS networks (non-blocking)
    if (mergedPeers.length > 0 && getSharedState.l2psJoinedUids?.length > 0) {
        const newPeerObjects = mergedPeers
            .map(identity => peerManager.getPeer(identity))
            .filter((peer): peer is Peer => peer !== undefined)

        if (newPeerObjects.length > 0) {
            // Run in background, don't block blockchain sync
            exchangeL2PSParticipation(newPeerObjects).catch(error => {
                log.error(
                    "[Sync] L2PS participation exchange failed:",
                    error.message,
                )
            })
            log.debug(
                `[Sync] Exchanging L2PS participation with ${newPeerObjects.length} new peers`,
            )
        }
    }

    return mergedPeers
}

async function fastSyncRoutine(peers: Peer[] = []) {
    if (latestBlock() === getSharedState.lastBlockNumber) {
        log.debug("[fastSync] We're already synced!")
        return true
    }

    if (getSharedState.fastSyncCount === 0) {
        // INFO: Only run integrity checks on first sync
        const verdict = await verifyLastBlockIntegrity(
            highestBlockPeer(),
            getSharedState.lastBlockNumber,
            getSharedState.lastBlockHash,
        )

        if (verdict === "conflict" && getSharedState.lastBlockNumber > 0) {
            log.error("[fastSync] Last block is not coherent")
            throw new Error(
                "[fastSync] Last block integrity check failed — node refusing to sync against incoherent chain",
            )
        }
        if (verdict === "unverified") {
            // Every block synced on top of the tip is still checked against
            // it, so a tip no peer vouched for is not a reason to stop.
            log.warning(
                getSharedState.lastBlockNumber === 0
                    ? "[fastSync] No reachable peer shares our genesis block; nothing to verify at height 0"
                    : "[fastSync] No peer confirmed or certifiably contradicted our last block; syncing on top of it",
            )
        }
        // The check may have dropped the peers that looked ahead of us.
        if (latestBlock() === getSharedState.lastBlockNumber) {
            log.debug("[fastSync] Nothing left to sync after the integrity check")
            return true
        }
    }

    while (!(await requestBlocks())) {
        if (batchIsStopping()) return false
        log.debug(
            "[fastSync] Request blocks failed, retrying ... ⛔️⛔️⛔️⛔️⛔️⛔️⛔️⛔️",
        )
        await sleep(500)
    }

    if (getSharedState.fastSyncCount === 0) {
        await Mempool.cleanMempool()

        // await waitForNextBlock()
        // while (!(await waitForNextBlock())) {
        //     if (getSharedState.isShuttingDown || getSharedState.fastSyncAborted)
        //         return false
        //     log.debug(
        //         "[fastSync] Failed to wait for next block, retrying ... ⛔️⛔️⛔️⛔️⛔️⛔️⛔️⛔️",
        //     )
        // }

        log.debug("[fastSync] Wait for next block complete! 🥳🥳🥳🥳🥳🥳🥳🥳🥳")
    }

    return latestBlock() === getSharedState.lastBlockNumber
}

export async function fastSync(
    peers: Peer[] = [],
    from: string,
): Promise<{ latestChainBlock: number; ourLatestBlock: number }> {
    if (process.env.SYNC_PULL_DISABLED === "true" && from !== "index.ts") {
        log.debug(`[fastSync] SYNC_PULL_DISABLED: skipping pull from ${from}`)

        return {
            latestChainBlock: getSharedState.lastBlockNumber,
            ourLatestBlock: getSharedState.lastBlockNumber,
        }
    }

    if (getSharedState.inSyncLoop) {
        log.debug("[fastSync] Sync loop already running, skipping")

        return {
            latestChainBlock: latestBlock(),
            ourLatestBlock: getSharedState.lastBlockNumber,
        }
    }

    log.debug("[fastSync] Starting sync loop")
    // Set when we bail on a timeout while a detached fastSyncRoutine is still
    // running, so the finally below does not clear the abort out from under it.
    let abortedRunPending = false
    try {
        getSharedState.inSyncLoop = true
        // fastSyncAborted is not cleared here: a run that timed out may
        // still hold syncLock, and its abort is cleared once it settles

        // if our difference is greater than 2 blocks, set our sync status to false and broadcast
        if (getSharedState.syncStatus) {
            const networkHighest = latestBlock()
            const ourHighest = getSharedState.lastBlockNumber
            const difference = networkHighest - ourHighest

            if (difference >= 2) {
                getSharedState.syncStatus = false
                void BroadcastManager.broadcastOurSyncData()
                log.debug(
                    "[fastSync] Network highest block is more than 2 blocks ahead of our highest block, setting sync status to false and broadcasting",
                )
            }
        }

        let synced: boolean
        try {
            if (getSharedState.fastSyncCount > 0) {
                const result = await Promise.race([
                    syncLock
                        .runExclusive(async () => fastSyncRoutine(peers))
                        .then(v => ({
                            kind: "done" as const,
                            value: v,
                        })),
                    sleep(FAST_SYNC_TIMEOUT_MS).then(() => ({
                        kind: "timeout" as const,
                        value: false,
                    })),
                ])

                if (result.kind === "timeout") {
                    getSharedState.fastSyncAborted = true
                    abortedRunPending = true
                    log.warn(
                        `[fastSync] Timed out after ${FAST_SYNC_TIMEOUT_MS}ms, aborting`,
                    )
                    // Clear the abort flag only once the detached routine
                    // actually settles. Clearing it in the finally below
                    // would reset it before that routine reaches its next
                    // fastSyncAborted check, making the abort a no-op.
                    void syncLock.runExclusive(async () => {
                        getSharedState.fastSyncAborted = false
                    })
                    return {
                        latestChainBlock: latestBlock(),
                        ourLatestBlock: getSharedState.lastBlockNumber,
                    }
                }

                synced = result.value
            } else {
                synced = await fastSyncRoutine(peers)
            }
        } catch (error) {
            if (
                !(error instanceof SyncAssertionError) &&
                !(error instanceof BlockInvalidError)
            ) {
                throw error
            }
            log.error(
                "[fastSync] Sync assertion failed, aborting this sync round: " +
                    (error as Error).message,
            )
            synced = latestBlock() === getSharedState.lastBlockNumber
        }

        log.debug("[fastSync] Fast sync routine ended ⚪️⚪️⚪️⚪️⚪️⚪️⚪️⚪️⚪️")
        log.debug("[fastSync] Sync status: " + synced)
        // A node at the tip with drifted GCR state is not synced: reporting it
        // as synced would start a round every tick only for that round to
        // refuse to apply on top of the drift.
        getSharedState.syncStatus =
            synced && unreconciledGcrBlockNumber() === null
        void BroadcastManager.broadcastOurSyncData()

        log.debug("[fastSync] Broadcasted our sync data 📤📤📤📤📤📤📤📤📤")
        const lastBlockNumber = await Chain.getLastBlockNumber()
        log.debug(
            "[fastSync] DB Last block number after sync: " +
                lastBlockNumber +
                " from: " +
                from,
        )

        return {
            latestChainBlock: lastBlockNumber,
            ourLatestBlock: getSharedState.lastBlockNumber,
        }
    } finally {
        // On the timeout path the detached routine still holds syncLock and
        // has not yet observed the abort, so ownership of the flag passes to
        // the queued reset above.
        if (!abortedRunPending) {
            getSharedState.fastSyncAborted = false
        }
        if (getSharedState.fastSyncCount > 0) bootExhausted.clear()
        getSharedState.inSyncLoop = false
        log.debug("[fastSync] Sync loop ended")
    }
}

/**
 * Block the consensus until peers reach the same block as us.
 *
 * Returns once every awaited peer holds our tip, or a quorum of them has
 * held it for PEER_STATUS_GRACE_MS, or at the timeout.
 *
 * @param lastBlockSignersOnly - If true, only wait for peers that signed the last block.
 *                               If false, wait for online peers that are level or 1 block behind.
 * @returns False if any peer is ahead of us (caller should abort the round); true otherwise.
 */
export async function waitForPeerStatus(
    lastBlockSignersOnly = true,
): Promise<boolean> {
    const POLL_MS = 100
    const TIMEOUT_MS = 30_000

    const ourBlock = getSharedState.lastBlockNumber
    const ourHash = getSharedState.lastBlockHash
    const selfId = getSharedState.publicKeyHex

    let signerIds: Set<string> | null = null

    if (lastBlockSignersOnly) {
        const signers = await getLastBlockSigners()
        const { wait, dropped } = stillStakedSigners(
            signers,
            await getStakedSet(),
            selfId,
        )
        if (dropped.length > 0) {
            log.debug(
                `[waitForPeerStatus] Not waiting on ${dropped.length} signer(s) no longer staked: ${dropped.join(", ")}`,
            )
        }
        if (wait.length === 0) {
            log.debug("[waitForPeerStatus] No staked prior signers, skipping")
            return true
        }
        signerIds = new Set(wait)
        log.only(
            "[waitForPeerStatus] Last block signers: " +
                JSON.stringify(Array.from(signerIds), null, 2),
        )
    }

    const start = Date.now()
    let quorumAlignedAt: number | null = null
    while (Date.now() - start < TIMEOUT_MS) {
        const onlinePeers = peerManager.getPeers()

        // Abort if any peer is ahead — we're stale and shouldn't drive consensus
        const ahead = onlinePeers.filter(
            p => p.status.online && p.sync.status && p.sync.block > ourBlock,
        )
        if (ahead.length > 0) {
            log.error(
                `[waitForPeerStatus] ${ahead.length} peer(s) ahead at block ${ourBlock}, aborting`,
            )
            return false
        }

        const waitFor = signerIds
            ? onlinePeers.filter(
                  p =>
                      signerIds.has(p.identity) &&
                      // only wait for peers that are upto 2 blocks behind us
                      getSharedState.lastBlockNumber - p.sync.block <= 2,
              )
            : onlinePeers.filter(p => p.sync.block >= ourBlock - 2)

        if (waitFor.length === 0) {
            log.only("[waitForPeerStatus] No target peers to wait for")
            return true
        }

        const isAligned = (p: Peer) =>
            p.sync.block === ourBlock && p.sync.block_hash === ourHash

        if (waitFor.every(isAligned)) {
            log.only(
                `[waitForPeerStatus] ${waitFor.length} peer(s) aligned at block ${ourBlock}, after ${Date.now() - start}ms`,
            )
            return true
        }

        // We are one of the quorum, so it needs one fewer of the others
        const aligned = waitFor.filter(isAligned).length
        const needed = Math.min(
            waitFor.length,
            Math.max(0, quorumThreshold(getSharedState.shardSize) - 1),
        )
        if (aligned >= needed) {
            quorumAlignedAt ??= Date.now()
            if (Date.now() - quorumAlignedAt >= PEER_STATUS_GRACE_MS) {
                log.warning(
                    `[waitForPeerStatus] ${aligned}/${waitFor.length} peer(s) aligned at block ${ourBlock}; not waiting longer for the rest`,
                )
                return true
            }
        } else {
            quorumAlignedAt = null
        }

        const lagging = waitFor.length - aligned
        log.only(
            `[waitForPeerStatus] Waiting on ${lagging}/${waitFor.length} at block ${ourBlock}`,
        )
        await sleep(POLL_MS)
    }

    // A degraded path an operator should see at the default level
    log.warning(
        `[waitForPeerStatus] Timeout after ${TIMEOUT_MS}ms, proceeding best-effort`,
    )
    return true
}
