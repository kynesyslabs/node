import { EntityManager, FindManyOptions, ILike, In, LessThanOrEqual, QueryFailedError, Repository } from "typeorm"
import { Mutex } from "async-mutex"
import Datasource from "@/model/datasource"

import Chain from "./chain"
import { recordDropped } from "./droppedTransactions"
import log from "src/utilities/logger"
import { hexAccountKey } from "@/libs/blockchain/gcr/normalizePubkey"
import { StateReadError, readState } from "@/libs/blockchain/gcr/stateReadError"
import { pendingTxSignatureContext, isForkActive } from "@/forks"
import { canonicalizeAmountToOs } from "@/forks/amountCanonical"
import { MempoolTx } from "@/model/entities/Mempool"
import { GCREditBalance, Transaction, ValidityData } from "@kynesyslabs/demosdk/types"
import { getSharedState } from "@/utilities/sharedState"
import { GCRMain } from "@/model/entities/GCRv2/GCR_Main"
import TxValidatorPool, { type PoolLane } from "./validation/txValidatorPool"
import { isSystemRelayTx } from "./validation/systemRelayTx"
import { verifyRelayTxInPool } from "./validation/relayVerifyPool"
import type { TxValidationResult } from "./validation/types"
import { chunkedInsert } from "./chainDb"
import {
    admissionReads,
    expectsNonceEdit,
    loadAdmissionReads,
    settlementBatchRefusal,
    verifyAdmissionEdits,
} from "./validation/editBinding"
import { checkTxAdmissible } from "./validation/txAdmission"
import { clientTxTypeRefusal, genesisTxRefusal } from "./validation/txTypes"
import { feePayer } from "./validation/feePayer"
import {
    chargedFromShippedFee,
    legacyGasRetired,
    withoutLegacyGas,
} from "./validation/legacyGas"
import { deriveFeeEditsForApply } from "./gcr/gcr_routines/applyFeeEdits"
import {
    isTlsnStore, orderTlsnMergeStores, safeTlsnArgumentsRefusal,
    TLSN_MERGE_REPLY_SOURCE_REFUSED_LIMIT, tlsnGossipRefusal, tlsnMergeRefusal, tlsnVerifiedAtTip,
} from "./gcr/tlsnTransitions"
import {
    admissionRefusal,
    transactionRowRefusal,
} from "./validation/postgresStorable"
import {
    IDENTITY_ADMISSION_TIMEOUT_MS,
    checkIdentityAdmission,
    runsFullIdentityProof,
} from "./validation/identityAdmission"
import { takeIdentityProofCheck } from "./validation/identityProofBudget"
import { proofJudgedAtAdmissionOnly } from "./validation/identityProofKind"
import { createMainThreadXmBudgets, withRebuildXmChecks } from "@/libs/identity/xmMainThreadBudget"
import { mergeRowValues } from "./mempoolRow"
import { GappedTxs, executableChainEnd, gappedSenderRefusal } from "./gappedNonces"
import SecretaryManager from "../consensus/v2/types/secretaryManager"
import {
    isReferenceBlockAllowed,
    isWithinPoolWindow,
    poolCutoffAfter,
    referenceBlockRoomAt,
    signedReferenceBlock,
} from "./referenceBlockWindow"
import { blockCapsActiveForPendingBlock } from "@/forks/blockCapsGate"
import { releasedTxSetActive } from "@/forks/releasedTxSetGate"
import { identityQuorumActive } from "@/forks/identityQuorumGate"
import { l2psGateRefusal, l2psOff } from "@/forks/l2psGate"
import { l2psSettlementActive } from "@/forks/l2psSettlementGate"
import { tlsnDisabled, tlsnDisabledRefusal } from "@/forks/tlsnDisabledGate"
import {
    SEAT_TX_TYPES,
    nftGatingActive,
    nftGatingAtTip,
} from "@/forks/nftValidatorGatingGate"
import {
    seatHolderChallengeActive,
    seatHolderChallengeAtTip,
} from "@/forks/seatHolderChallengeGate"
import {
    SEAT_JUDGE_TIMEOUT_MS,
    SEAT_TXS_JUDGED_PER_BATCH,
    SEAT_TXS_PER_SENDER_PER_BLOCK,
    recordSeatVerdict,
    seatAdmittedHere,
    seatPoolRefusal,
} from "src/features/staking/seatAdmission"
import type { SolanaReadLane } from "src/features/staking/solanaRpc"
import { oversizeTxRefusal } from "../consensus/v2/routines/blockCaps"
import {
    identitySizeRefusal,
    keepSpare,
    noteOffers,
    type SatOut,
} from "../consensus/v2/routines/identityQuorum"
import { lockedTransactionHashes } from "../consensus/v2/commitLock/lockStore"
import type { StakingTxResult } from "src/libs/network/routines/transactions/handleStakingTx"
import { roundTxHashes } from "../consensus/v2/routines/roundTxs"
import type { ProofChecks } from "@/libs/l2ps/settlement/admission"
import {
    MEMPOOL_MAX_NONCE_AHEAD,
    MEMPOOL_MAX_GAPPED_PER_SENDER,
    MERGE_POOL_CEILING_BYTES,
    READ_PAGE_MAX_BYTES,
    TLSN_PRESENTATION_CHECKS_PER_BLOCK,
    TRANSACTION_STATUS,
    MERGE_FEE_FREE_TXS_MAX,
} from "@/utilities/constants"
import { pageReplyBytes } from "./readPage"
import { normalizeAccount } from "@/libs/l2ps/editConservation"
import {
    EvictionCandidate,
    MempoolRejectReason,
    PoolUsage,
    SenderSlot,
    checkTxAge,
    chooseSenderOverflow,
    chooseVictims,
    countMempoolRejection,
    getMempoolLimits,
    holdSendersToCap,
    rejectMessage,
    txStoredBytes,
    txTotalFee,
} from "./mempoolLimits"

// Size of a stored row, measured exactly as `txStoredBytes` measures an
// incoming tx.
const STORED_BYTES_SQL =
    "octet_length(\"content\"::text) + octet_length(\"signature\"::text) + " +
    "COALESCE(octet_length(\"extra\"::text), 0) + " +
    "COALESCE(octet_length(\"ed25519_signature\"), 0) + octet_length(\"hash\")"

const INT4_MIN = -(2 ** 31)
const INT4_MAX = 2 ** 31 - 1

/** Whether an `integer` column takes `value` as it is. */
function isInt4(value: unknown): value is number {
    return Number.isInteger(value) && (value as number) >= INT4_MIN && (value as number) <= INT4_MAX
}

// The signed timestamp as a number, or NULL unless it is a JSON number that is
// a positive whole number of at most 15 digits: the same definition as
// `signedTimestampMs`, so the sweep and the admission check cannot disagree.
// Read from the signed content, not the row's own timestamp column, which a
// relaying peer fills in.
const SIGNED_TS_SQL =
    "(CASE WHEN json_typeof(\"content\"->'timestamp') = 'number' " +
    "AND \"content\"->>'timestamp' ~ '^[1-9][0-9]{0,14}$' " +
    "THEN (\"content\"->>'timestamp')::bigint END)"

// Whether a stored row carries a work-attempt replay edit, matching `isWorkReplay`.
const WORK_REPLAY_SQL =
    "EXISTS (SELECT 1 FROM json_array_elements(" +
    "CASE WHEN json_typeof(\"content\"->'gcr_edits') = 'array' " +
    "THEN \"content\"->'gcr_edits' ELSE '[]'::json END" +
    ") AS e WHERE json_typeof(e) = 'object' " +
    "AND e->>'type' = 'work-attempt' AND e->>'attemptClass' = 'replay')"

/**
 * Effective fee used for eviction ranking, in OS. Transactions that are not
 * charged their shipped `transaction_fee` (`!chargedFromShippedFee`) rank at 0.
 */
export function evictionFee(tx: Pick<Transaction, "content">): bigint {
    return chargedFromShippedFee(tx) ? txTotalFee(tx.content?.transaction_fee) : 0n
}

type PoolTx = Transaction & { reference_block: number }

/** The hashes of the rows a delete with RETURNING "hash" removed. */
function returnedHashes(raw: unknown): string[] {
    return Array.isArray(raw) ? raw.map((row: { hash: string }) => row.hash) : []
}

/**
 * Where a tx entered from. Only an RPC submit or a gossiped tx may displace
 * other txs at a full pool; see `checkAdmission`.
 */
export type AdmissionOrigin = "rpc" | "gossip" | "internal"

export interface AddTransactionOptions {
    origin?: AdmissionOrigin
    /** The reads and pending rows shared by the gossiped txs admitted in one hold of the pool lock. */
    batch?: AdmissionBatch
}

/**
 * What one hold of the pool lock read once for the gossiped txs it admits,
 * kept current as each is accepted, and the rows waiting for one insert.
 */
export interface AdmissionBatch {
    /** Set once the pool changed in a way the reads below do not follow. */
    stale: boolean
    tip: number
    onChain: Set<string>
    pooled: Set<string>
    senderCounts: Map<string, number>
    usage: PoolUsage
    nonces: Map<string, number>
    pending: Map<string, number[]>
    balances: Map<string, bigint>
    committed: Map<string, bigint>
    hashes: Set<string>
    rows: Array<{ hash: string }>
    /** Called with whether the insert went through, once `rows` are written. */
    stored: Array<(ok: boolean) => void>
    /** Writes `rows`, so a read of the pool sees them. */
    flush: () => Promise<void>
}

interface GossipAdmission {
    tx: Transaction & { reference_block: number }
    options: AddTransactionOptions
    refusal?: (batch?: AdmissionBatch) => Promise<string | null>
    done: (result: { confirmationBlock: number | null; error: string }) => void
}

export interface ReceiveOptions {
    /**
     * The txs restore a block being rebuilt (a locked or proof-of-lock
     * candidate): the per-sender cap does not refuse them, since the block
     * was voted with them and cannot be rebuilt without them. A released
     * list's fetch passes it too; the list judges its own per-sender cap and
     * staking txs (see rebuildReleasedSet).
     */
    rebuild?: boolean
    /**
     * The authenticated member whose merge request carried the txs, and the
     * block its round forges. Under identityQuorum the request vouches for
     * the identity txs in it (see consensus/v2/routines/identityQuorum).
     */
    from?: string
    round?: unknown
    /**
     * A quorum of the committee vouched for the txs' identity proofs: they
     * are pooled without this node's own check of them. So are the txs of
     * a block that has a proof of lock, once it is rebuilt (see `held`).
     */
    vouched?: boolean
    /**
     * With `rebuild`, under identityQuorum: takes the txs that pass every
     * check but this node's own check of their identity proof, by hash,
     * instead of dropping them. None of them is pooled here: the caller
     * pools them (`vouched`) once the rebuilt block has the hash its proof
     * of lock was verified for, and drops them otherwise.
     */
    held?: Map<string, Transaction>
    /**
     * The txs restore a locked or proof-of-lock candidate, which a quorum
     * prevoted: a settlement batch's proof is left to block apply, which fails
     * the batch, not the block, when it does not verify, and is checked once
     * no lock binds the batch (see Mempool.dropUnprovenBatches). The round's
     * released list is not one: a listed batch this node refuses is reported
     * untaken.
     */
    lockedCandidate?: boolean
    /** The txs are fetched for the round's released list: their settlement batches' new proof checks count for the list, not their senders. */
    listChecks?: ProofChecks
    /** The txs are fetched for the round's released list: their TLSNotary stores' fresh verification checks count for the list. */
    tlsnListChecks?: { remaining: number }
    /** The validator a merge transport authenticated as this merge request's sender. */
    mergePeer?: string
    /**
     * Our own merge's replies: the committee member each tx came from (by
     * hash). Their full identity proof checks come out of that member's
     * budget, as its requests' do.
     */
    replySources?: ReadonlyMap<string, string>
}

const AGE_SWEEP_MIN_INTERVAL_MS = 2_000

// The merge's insert takes the pool lock ahead of queued single admissions.
const MERGE_LOCK_PRIORITY = 1

// Gossiped txs admitted in one hold of the pool lock.
const GOSSIP_BATCH_MAX = 64

const ADMISSION_FAILED = { confirmationBlock: null, error: "Error: Failed to add transaction to mempool" }

// At a full pool, a gossiped tx may try to evict at most once per interval.
// A try reads every held tx under the mempool lock, and gossip brings every
// peer's submissions here; the others are refused as full, as before.
const MEMPOOL_GOSSIP_EVICT_INTERVAL_MS = 1_000

// Most hashes capExempt names in one read: a statement takes a limited
// number of bind parameters.
export const EXEMPT_READ_HASHES = 5_000

/**
 * System relay transaction types: node-generated txs that carry no
 * balance edits and no `nonce` GCR edit, so they never advance the
 * sender's account.nonce. Their `content.nonce` is monotonic-for-
 * uniqueness (see L2PSBatchAggregator.getNextBatchNonce), NOT a
 * sequential per-account counter, so the value-transfer nonce TOCTOU
 * check in `addTransaction` must not apply to them. Admission is still
 * gated on the tx originating from THIS node's own identity (see
 * `addTransaction`) so an arbitrary signer cannot label a tx with one
 * of these types to bypass the per-account nonce throttle.
 */
const SYSTEM_RELAY_TX_TYPES = new Set<string>(["l2psBatch"])

// The node's own relay txs are neither aged out nor evicted: their timestamp
// is a network clock in seconds, not the signer's milliseconds, and the
// aggregator cannot re-create one the pool dropped before a block took it.
// Matched on the sender as well as the type, since anyone can label a tx with
// a relay type, and that label must not make it immortal.
function notOwnRelaySql(): string {
    const own = getSharedState.publicKeyHex?.toLowerCase()
    if (!own || !/^(0x)?[0-9a-f]+$/.test(own)) return "TRUE"
    const types = [...SYSTEM_RELAY_TX_TYPES]
        .map(t => `'${t.replace(/'/g, "''")}'`)
        .join(", ")
    return (
        `COALESCE(NOT (("content"->>'type') IN (${types}) ` +
        `AND LOWER("content"->>'from') = '${own}'), TRUE)`
    )
}

/** Whether a pool row is one of the node's own relay txs (see notOwnRelaySql). */
function isOwnRelay(sender: string, type: unknown): boolean {
    const own = getSharedState.publicKeyHex?.toLowerCase()
    return (
        typeof own === "string" &&
        own !== "" &&
        sender === own &&
        typeof type === "string" &&
        SYSTEM_RELAY_TX_TYPES.has(type)
    )
}

/** The block the pool is gathered for: the one forged on the current tip. */
function pendingHeight(): number {
    return (getSharedState.lastBlockNumber ?? 0) + 1
}

/**
 * Whether block `height` takes no `genesis` transaction (`genesisTxBinding`):
 * judged from the tip the block is applied on, as admission and apply judge
 * it. The pool decides on this and the row's type alone, so every member
 * reads the same pool for a block whatever its own rows are.
 */
function genesisBoundFor(height: number): boolean {
    return isForkActive("genesisTxBinding", height - 1)
}

export default class Mempool {
    public static lock = new Mutex()

    public static repo: Repository<MempoolTx> = null
    public static async init() {
        const db = await Datasource.getInstance()
        this.repo = db.getDataSource().getRepository(MempoolTx)
    }

    /**
     * Returns the mempool. If `blockNumber` is not provided, returns all transactions.
     * When `blockNumber` is transaction past from a previous block number are included.
     *
     * With `blockNumber` this is the pool a round selects from and offers
     * peers, so under `genesisTxBinding` it leaves out the `genesis` rows a
     * node may still hold from before the fork: block `blockNumber` takes
     * none (see dropGenesisRows, which removes them).
     *
     * @param blockNumber - The block number to filter by
     */
    public static async getMempool(blockNumber?: number) {
        const options: FindManyOptions<MempoolTx> = {
            order: {
                timestamp: "ASC",
                reference_block: "ASC",
                hash: "ASC",
            },
        }

        if (blockNumber) {
            options.where = {
                blockNumber: LessThanOrEqual(blockNumber),
            }
        }

        const rows = (await this.repo.find(options)) as (Transaction & {
            reference_block: number
        })[]
        return blockNumber && genesisBoundFor(blockNumber)
            ? rows.filter(tx => genesisTxRefusal(tx) === null)
            : rows
    }

    /**
     * Removes the `genesis` rows from the pool when block `height` takes none
     * (`genesisTxBinding`), and returns how many went. A node can hold such
     * rows from before the fork, in the database across a restart too; they
     * are removed after each block, by the startup clean and when a round
     * begins.
     */
    public static async dropGenesisRows(
        height: number = pendingHeight(),
    ): Promise<number> {
        if (!genesisBoundFor(height)) return 0
        const res = await this.repo
            .createQueryBuilder()
            .delete()
            .from(MempoolTx)
            .where("\"content\"->>'type' = :type", { type: "genesis" })
            .execute()
        const removed = res.affected ?? 0
        if (removed > 0) {
            log.warning(
                `[Mempool.dropGenesisRows] Removed ${removed} genesis tx(s): block ${height} takes none`,
            )
        }
        return removed
    }

    /** Set by dropUnprovenBatches once a call with `l2psSettlement` active at the tip ends, unless intake cleared it since the call began; cleared while such a call runs, by a call while not active, and (null) once addTransaction or receive has stored a batch it admitted at a tip where it is not active. */
    private static pooledBatchesChecked: boolean | null = false

    /** Pooled settlement batches whose proof is not checked because a lock bound them: those a locked candidate's rebuild pooled (ReceiveOptions.lockedCandidate) and those dropUnprovenBatches kept as locked or in flight. Kept in memory only. */
    private static unprovenLocked = new Set<string>()

    /** Removes the pooled settlement batches admission refuses (proof checked last) while `l2psSettlement` is active at the tip: all at the first such call in a process, or after a call or intake below activation or a call that threw; else each in unprovenLocked once no lock binds it. */
    public static async dropUnprovenBatches(height?: number, inFlight: ReadonlySet<string> = new Set()): Promise<number> {
        return (await this.judgePooledBatches(height, inFlight))(inFlight)
    }

    /** dropUnprovenBatches's checks, with no lock held, skipping what our lock at `height` or `inFlight` binds. The deletes it returns (a round runs them under its locks) keep, tracked, a refused batch a lock or `inFlight` binds by then, and delete (1000 per query, under syncLock unless none) only while the judged tip is still the tip, else throw a StateReadError. */
    public static async judgePooledBatches(height?: number, inFlight: ReadonlySet<string> = new Set()): Promise<(inFlight: ReadonlySet<string>) => Promise<number>> {
        // lockedCandidate: admission's checks stop before the proof, which pooledProofRefusal checks next.
        const reads = admissionReads({ lockedCandidate: true })
        const { tip, settling: active } = await reads.state()
        if (!active) this.pooledBatchesChecked = false
        if (!active || (this.pooledBatchesChecked && this.unprovenLocked.size === 0)) return async () => 0
        const checked = this.pooledBatchesChecked
        this.pooledBatchesChecked = false
        // Lazy: the settlement checks reach gcr.ts, which imports this module.
        const { pooledProofRefusal } = await import("@/libs/l2ps/settlement/admission")
        const locked = this.lockedHashes(height ?? tip + 1)
        // Taken and cleared at once: a batch tracked after this (receive tracks after its insert) stays tracked.
        const tracked = [...this.unprovenLocked]
        this.unprovenLocked.clear()
        const batches = (await (checked
            ? this.repo.find({ where: { hash: In(tracked) } })
            : this.repo
                  .createQueryBuilder()
                  .where("\"content\"->>'type' = :type", { type: "l2psBatch" })
                  .getMany())) as unknown as Transaction[]
        const refused: string[] = []
        for (const tx of batches) {
            if (locked.has(tx.hash) || inFlight.has(tx.hash)) this.unprovenLocked.add(tx.hash)
            else if (((await settlementBatchRefusal(tx, reads)) ?? (await pooledProofRefusal(tx, tip))) !== null)
                refused.push(tx.hash)
        }
        return async inFlightNow => {
            const lockedNow = this.lockedHashes(height ?? tip + 1)
            for (const hash of refused) if (lockedNow.has(hash) || inFlightNow.has(hash)) this.unprovenLocked.add(hash)
            const unproven = refused.filter(hash => !lockedNow.has(hash) && !inFlightNow.has(hash))
            // Lazy: Sync.ts imports this module. A block applied since the tip was read may admit what was refused on it.
            const deleteAtTip = async () => {
                if ((await admissionReads().state()).tip !== tip) throw new StateReadError("chain tip", `the tip moved from ${tip} while pooled batches were checked`)
                let deleted = 0
                for (let i = 0; i < unproven.length; i += 1000) {
                    deleted += (await this.repo.delete({ hash: In(unproven.slice(i, i + 1000)) })).affected ?? 0
                }
                return deleted
            }
            const removed = await (unproven.length > 0 ? (await import("@/libs/blockchain/routines/Sync")).syncLock.runExclusive(() => this.lock.runExclusive(deleteAtTip)) : deleteAtTip())
            if (this.pooledBatchesChecked === false) this.pooledBatchesChecked = true
            if (removed > 0) {
                log.warning(
                    `[Mempool.dropUnprovenBatches] Removed ${removed} pooled settlement batch(es) that settlement admission or its proof check refuses on this node`,
                )
            }
            return removed
        }
    }

    /** dropUnprovenBatches for the startup clean: a StateReadError is logged and leaves every pooled batch to the first round's call. */
    public static async dropUnprovenBatchesAtStartup(): Promise<void> {
        await this.dropUnprovenBatches().catch((error: unknown) => {
            if (!(error instanceof StateReadError)) throw error
            log.warning(`[Mempool.dropUnprovenBatches] Left to the first round: ${error.message}`)
        })
    }

    /**
     * One page of the whole pool in getMempool's order, with the pool size.
     */
    /**
     * A page of the pool, sizes first so rows past the page's byte cap
     * (pageReplyBytes) are never loaded; it holds at least one row.
     */
    public static async getMempoolPage(start: number, limit: number) {
        const sized: Array<{ hash: string; bytes: string | number }> = await this.repo
            .createQueryBuilder("m")
            .select("m.hash", "hash")
            .addSelect("octet_length(m::text)", "bytes")
            .orderBy("m.timestamp", "ASC")
            .addOrderBy("m.reference_block", "ASC")
            .addOrderBy("m.hash", "ASC")
            .offset(start)
            .limit(limit)
            .getRawMany()
        const total = await this.repo.count()
        const maxBytes = pageReplyBytes(READ_PAGE_MAX_BYTES)
        const hashes: string[] = []
        let used = 0
        for (const row of sized) {
            const bytes = Number(row.bytes) || 0
            if (hashes.length > 0 && used + bytes > maxBytes) break
            used += bytes
            hashes.push(row.hash)
        }
        const rows = hashes.length === 0 ? [] : await this.repo.find({ where: { hash: In(hashes) } })
        const order = new Map(hashes.map((hash, i) => [hash, i]))
        rows.sort((a, b) => (order.get(a.hash) ?? 0) - (order.get(b.hash) ?? 0))
        return {
            txs: rows as (Transaction & { reference_block: number })[],
            total,
        }
    }

    /**
     * Returns a map of mempool hashes (for lookup only)
     */
    public static async getMempoolHashMap(blockNumber: number) {
        const hashes = await this.repo.find({
            select: ["hash"],
            where: { blockNumber: LessThanOrEqual(blockNumber) },
        })

        return hashes.reduce((acc, tx) => {
            acc[tx.hash] = true
            return acc
        }, {})
    }

    /** Of `hashes`, the ones a merge in this round would not find pooled. */
    public static async unpooledAtRound(hashes: string[]): Promise<string[]> {
        const pooled = await this.getMempoolHashMap(SecretaryManager.lastBlockRef)
        return hashes.filter(hash => !pooled[hash])
    }

    public static async getTransactionsByHashes(hashes: string[]) {
        return await this.repo.find({ where: { hash: In(hashes) } })
    }

    public static async checkTransactionByHash(hash: string) {
        return await this.repo.exists({ where: { hash: hash } })
    }

    /**
     * Cheap mempool size lookup — used by /health.
     */
    public static async count(): Promise<number> {
        return await this.repo.count()
    }

    /**
     * Audit-sweep batch C PR 2 — count pending txs from a given sender.
     *
     * Counts every tx whose `content.from` matches the supplied
     * lowercase hex address AND whose `reference_block` is still
     * inside the allowed window
     * (`lastBlock - referenceBlockRoomAt(lastBlock) ..= lastBlock`) — the same
     * cut-off that `cleanMempool` uses to mark a tx stale and that
     * `isReferenceBlockAllowed` enforces on inbound RPC. Without the
     * window filter, expired-but-not-yet-swept rows would inflate
     * the count.
     *
     * Cross-node correctness is not the goal here: another node may hold
     * a different pending set. The block-time nonce check
     * (`nonceIntegrity`) is the cross-node safety net.
     *
     * Case sensitivity: the SDK and the rest of the codebase emit
     * addresses as lowercase hex (`0x` + 64 hex chars). Stored
     * `content.from` strings can in principle carry mixed case, so
     * the comparison is lowercased on both sides via the SQL
     * `LOWER(...)` function. Callers should still lowercase their
     * input as defence in depth.
     *
     * @param address Lowercase hex pubkey of the sender.
     * @returns Number of in-window mempool rows from this sender.
     */
    public static async countPendingByAddress(
        address: string,
    ): Promise<number> {
        const lastBlock = await Chain.getLastBlockNumber()
        const cutoff = lastBlock - referenceBlockRoomAt(lastBlock)
        return await this.repo
            .createQueryBuilder("tx")
            .where("LOWER(tx.content->>'from') = LOWER(:address)", {
                address,
            })
            .andWhere("tx.reference_block >= :cutoff", { cutoff })
            .getCount()
    }

    /** Row count and stored bytes of the whole pool, for the admission caps. */
    public static async getUsage(): Promise<PoolUsage> {
        const rows = await this.repo.query(
            `SELECT COUNT(*)::int AS count, COALESCE(SUM(${STORED_BYTES_SQL}), 0)::bigint AS bytes FROM "mempooltx"`,
        )
        return { count: Number(rows[0].count), bytes: Number(rows[0].bytes) }
    }

    /**
     * Pending txs per sender, whatever their reference block: a cap that
     * only counted in-window rows would let a sender hold one full quota
     * per block still inside the deep window.
     */
    public static async countPendingBySenders(
        addresses: string[],
    ): Promise<Map<string, number>> {
        const counts = new Map<string, number>()
        if (addresses.length === 0) return counts
        const rows = await this.repo.query(
            `SELECT LOWER("content"->>'from') AS sender, COUNT(*)::int AS count FROM "mempooltx" WHERE LOWER("content"->>'from') = ANY($1) GROUP BY 1`,
            [addresses.map(a => a.toLowerCase())],
        )
        for (const row of rows) {
            counts.set(row.sender, Number(row.count))
        }
        return counts
    }

    /**
     * The highest signed nonce among `sender`'s pending txs, 0 if none. The
     * node's relay txs are left out: their nonce is a timestamp, not a count.
     */
    public static async highestPendingNonce(sender: string): Promise<number> {
        const rows = await this.repo.query(
            `SELECT MAX(("content"->>'nonce')::numeric) AS nonce FROM "mempooltx" WHERE LOWER("content"->>'from') = $1 AND NOT ("content"->>'type' = ANY($2))`,
            [sender.toLowerCase(), [...SYSTEM_RELAY_TX_TYPES]],
        )
        return Number(rows[0]?.nonce ?? 0)
    }

    /**
     * Whether a `validatorChallenge` naming `validator` waits in the pool and
     * can execute: inside the pool window, with a nonce on its sender's
     * executable chain (the confirmed nonce + 1 and on through the sender's
     * pending nonces). One that waits on a nonce nobody sent never reaches a
     * block, so it must not keep a watcher from filing its own.
     */
    public static async hasPendingChallenge(validator: string): Promise<boolean> {
        const head = getSharedState.lastBlockNumber ?? 0
        const rows: Array<{ sender: string | null; signer: string | null; nonce: string | null; reference: number }> =
            await this.repo.query(
                `SELECT LOWER(COALESCE(NULLIF("content"->>'from_ed25519_address', ''), "content"->>'from')) AS sender, COALESCE(NULLIF("content"->>'from_ed25519_address', ''), "content"->>'from') AS signer, "content"->>'nonce' AS nonce, "content"->'reference_block' AS reference FROM "mempooltx" WHERE "content"->>'type' = 'validatorChallenge' AND LOWER("content"->'data'->1->>'validator') = $1 AND "reference_block" >= $2 LIMIT 16`,
                [validator.toLowerCase(), head - referenceBlockRoomAt(head)],
            )
        for (const row of rows) {
            const nonce = Number(row.nonce)
            if (!row.sender || !row.signer || !Number.isSafeInteger(nonce)) continue
            const signer = hexAccountKey(row.signer)
            const account = await this.repo.manager
                .getRepository(GCRMain)
                .findOne({ where: { pubkey: signer } })
            const confirmed = account?.nonce ?? 0
            if (nonce <= confirmed || nonce > confirmed + MEMPOOL_MAX_NONCE_AHEAD) continue
            if (!Number.isSafeInteger(row.reference) || !isReferenceBlockAllowed(row.reference, head)) continue
            const byAccount = await this.pendingByAccount(this.repo, [signer], head)
            const pending = byAccount.get(signer) ?? []
            if (nonce <= executableChainEnd(confirmed, [...pending, nonce])) return true
        }
        return false
    }

    /** Hash, sender, signed nonce and type of every pending tx from `addresses`. */
    public static async listPendingBySenders(
        addresses: string[],
    ): Promise<Array<SenderSlot & { type?: unknown }>> {
        if (addresses.length === 0) return []
        const rows = await this.repo.query(
            `SELECT "hash", LOWER("content"->>'from') AS sender, "content"->>'nonce' AS nonce, "content"->>'type' AS type FROM "mempooltx" WHERE LOWER("content"->>'from') = ANY($1)`,
            [addresses.map(a => a.toLowerCase())],
        )
        return rows.map((row: SenderSlot & { type?: unknown }) => ({
            hash: row.hash,
            sender: row.sender,
            nonce: row.nonce,
            type: row.type,
        }))
    }

    public static async listPendingSettlementBatches(): Promise<Array<{ hash: string; content?: unknown }>> {
        return this.repo.query(
            `SELECT "hash", "content" FROM "mempooltx" WHERE "content"->>'type' = 'l2psBatch' ORDER BY "timestamp", "reference_block", "hash"`,
        )
    }

    /**
     * Txs of the block our commit lock binds at `height`. Kept from every
     * eviction: a validator that cannot rebuild its locked block cannot vote
     * at that height at all, and members rebuilding it fetch them from us.
     */
    public static lockedHashes(height: number = pendingHeight()): Set<string> {
        return lockedTransactionHashes(
            getSharedState.identityFile,
            getSharedState.genesisBlockHash,
            height,
        )
    }

    /**
     * Txs no eviction takes at `height`: those of our locked block and those
     * of the lists the running round forges from (see roundTxs). A member
     * forging the round's list fetches them from us until the round ends.
     */
    private static keptHashes(height: number = pendingHeight()): Set<string> {
        const keep = this.lockedHashes(height)
        for (const hash of roundTxHashes(height)) keep.add(hash)
        return keep
    }

    /**
     * Held identity txs the last merge left out (see identityQuorum): fewer
     * than a quorum of the committee vouched for them, or the merge was a
     * later one at its height. Each with the height it first sat out at and
     * this node's vouches for it since (SatOut). They stay pooled and are
     * offered again every round, in the place offerOrder gives them, and
     * the round is forged without them.
     */
    public static sittingOut: ReadonlyMap<string, SatOut> = new Map()

    /**
     * The hashes the per-sender cap neither evicts nor counts at `height`:
     * the kept txs (see keptHashes) and, under identityQuorum, the identity
     * txs whose proof only admission judges, among the pooled `slots` and
     * the arriving `txs`. Every member reads the kind from the signed
     * content, so it keeps the rest of their sender's txs as a member that
     * holds none of them does. The round holds them to the cap after the
     * merge, once it is settled which of them it forges with.
     */
    private static async capExempt(
        height: number,
        slots: ReadonlyArray<{ hash: string; type?: unknown }>,
        txs: readonly Transaction[] = [],
    ): Promise<Set<string>> {
        const keep = this.keptHashes(height)
        if (!identityQuorumActive(height)) return keep
        const hashes = slots.filter(slot => slot.type === "identity").map(slot => slot.hash)
        const rows: MempoolTx[] = []
        for (let from = 0; from < hashes.length; from += EXEMPT_READ_HASHES) {
            const part = hashes.slice(from, from + EXEMPT_READ_HASHES)
            rows.push(...(await this.getTransactionsByHashes(part)))
        }
        const outside = [...rows, ...txs].filter(tx => proofJudgedAtAdmissionOnly(tx as Transaction))
        return new Set([...keep, ...outside.map(tx => tx.hash)])
    }

    /** Under blockCaps, why no block can take `tx` (see oversizeTxRefusal), or null. */
    private static blockSizeRefusal(tx: Transaction): string | null {
        if (!blockCapsActiveForPendingBlock()) return null
        return oversizeTxRefusal(tx, isForkActive("osDenomination", pendingHeight()))
    }

    /**
     * Under identityQuorum, why RPC and gossip intake do not pool `tx` (see
     * identitySizeRefusal), or null. Measured as it arrived, as the row
     * addTransaction stores, which this node's merge requests carry, and as
     * the row a member stores from such a request.
     */
    private static identityRowRefusal(tx: Transaction, blockRef?: number): string | null {
        if (!identityQuorumActive(pendingHeight())) return null
        let timestamp: unknown = tx.content?.timestamp
        try {
            timestamp = BigInt(timestamp as number)
        } catch {
            // The insert throws on it too.
        }
        const own = {
            ...tx,
            timestamp,
            nonce: tx.content?.nonce,
            blockNumber: blockRef ?? this.nextBlockRef(),
        }
        return identitySizeRefusal(tx, [own, mergeRowValues(own)])
    }

    /**
     * Why the pool would refuse this transaction whatever it holds and
     * however often it is offered: unstorable, or larger than a block.
     */
    public static permanentRefusal(tx: Transaction): string | null {
        return admissionRefusal(tx) ?? this.blockSizeRefusal(tx)
    }

    /** Every row's eviction ranking inputs. Only read when the pool is full. */
    public static async listEvictionCandidates(): Promise<EvictionCandidate[]> {
        const rows = await this.repo.query(
            `SELECT "hash", ${SIGNED_TS_SQL} AS ts, "content"->>'type' AS type, "content"->'transaction_fee' AS fee, ${WORK_REPLAY_SQL} AS is_replay, (${STORED_BYTES_SQL}) AS bytes FROM "mempooltx" WHERE ${notOwnRelaySql()}`,
        )
        const locked = this.keptHashes()
        return rows.filter((row: { hash: string }) => !locked.has(row.hash)).map(
            (row: {
                hash: string
                ts: string | null
                type: string | null
                fee: unknown
                is_replay: boolean
                bytes: string
            }) => ({
                hash: row.hash,
                timestamp: row.ts === null ? 0 : Number(row.ts),
                // A tx waiting on an unsent nonce cannot apply, so never pays.
                fee: this.gapped.has(row.hash) ? 0n : evictionFee({
                    content: {
                        type: row.type ?? "",
                        transaction_fee: row.fee,
                        ...(row.is_replay
                            ? { gcr_edits: [{ type: "work-attempt", attemptClass: "replay" }] }
                            : {}),
                    } as unknown as Transaction["content"],
                }),
                bytes: Number(row.bytes),
            }),
        )
    }

    private static lastAgeSweep = 0
    private static lastGossipEvictAttempt = 0

    /** The txs this node pooled that wait on a nonce nobody has sent (see gappedNonces). */
    public static readonly gapped = new GappedTxs()

    /**
     * Drops txs whose signed timestamp is past the pool lifetime, or is not
     * a usable timestamp at all. The
     * reference-block window already ages txs out, but only as blocks are
     * produced; a stalled chain would otherwise keep a flood forever.
     * Throttled, since every admission asks for it. The txs no eviction
     * takes (keptHashes) stay: a member locked on a block holding an aged tx
     * could otherwise never rebuild it, nor could anyone it would fetch it from.
     */
    public static async pruneExpiredByAge(
        now = Date.now(),
        force = false,
    ): Promise<number> {
        if (!force && now - this.lastAgeSweep < AGE_SWEEP_MIN_INTERVAL_MS) {
            return 0
        }
        this.lastAgeSweep = now
        const cutoff = now - getMempoolLimits().ttlMs
        const kept = [...this.keptHashes()]
        const query = this.repo
            .createQueryBuilder()
            .delete()
            .from(MempoolTx)
            .where(`${notOwnRelaySql()} AND COALESCE(${SIGNED_TS_SQL} < :cutoff, TRUE)`, { cutoff })
        if (kept.length > 0) query.andWhere("\"hash\" NOT IN (:...kept)", { kept })
        const res = await query.returning(this.removalFields).execute()
        await this.pruneStranded(this.repo, pendingHeight() - 1, res.raw)
        const removed = res.affected ?? 0
        for (let i = 0; i < removed; i++) countMempoolRejection("expired")
        recordDropped(returnedHashes(res.raw), "expired")
        return removed
    }

    /**
     * Admission gate for the paths that take a tx from outside the validator
     * set: RPC submit and gossip ingest. Checks lifetime, the per-sender cap
     * and the pool-wide count and byte caps, and decides, without changing
     * anything, which held txs would have to go to make room.
     *
     * Only an RPC submit or a gossiped tx may displace held txs, and only when
     * the sender can pay the fee it offers: a tx that pays nothing it can lose
     * must not be able to push out others. A gossiped tx is judged by the
     * same fee rule as an RPC one, but only the first gossiped tx to get here
     * in each MEMPOOL_GOSSIP_EVICT_INTERVAL_MS is considered; the rest are
     * refused as full. RPC is not limited. Internal txs are turned away at a
     * full pool instead.
     * The caller deletes the returned victims in the same database
     * transaction as the insert, after its own nonce and duplicate checks, so
     * a tx that then fails never costs anyone their place.
     *
     * The peer merge does not come through here: every committee member
     * must end it with the same pool, so it is not subject to caps or
     * lifetime.
     *
     * `exempt` marks the node's own txs: `sender` skips the per-sender cap,
     * `all` skips every check (a relay tx must not be locked out by a flood
     * it is not part of).
     */
    public static async checkAdmission(
        tx: PoolTx,
        origin: AdmissionOrigin,
        exempt: "sender" | "all" | false = false,
        batch?: AdmissionBatch,
    ): Promise<{ reason: MempoolRejectReason } | { evict: string[] }> {
        const refuse = (reason: MempoolRejectReason) => {
            countMempoolRejection(reason)
            return { reason }
        }
        // The node's own relay tx is held to nothing here (see notOwnRelaySql).
        if (exempt === "all") return { evict: [] }

        const limits = getMempoolLimits()
        const now = Date.now()

        const stale = checkTxAge(tx, now, limits)
        if (stale) return refuse(stale)

        // The sweep deletes rows, and the merge round must see a stable pool.
        if (!batch && !getSharedState.inConsensusLoop) {
            await this.pruneExpiredByAge(now)
        }

        const sender =
            typeof tx.content?.from === "string"
                ? tx.content.from.toLowerCase()
                : null
        if (sender !== null && !exempt) {
            const counts = batch ? batch.senderCounts : await this.countPendingBySenders([sender])
            if ((counts.get(sender) ?? 0) >= limits.maxPerSender) {
                return refuse("sender_limit")
            }
        }

        const usage = batch ? batch.usage : await this.getUsage()
        const bytes = txStoredBytes(tx)
        const countFull = usage.count + 1 > limits.maxTxs
        const bytesFull = usage.bytes + bytes > limits.maxBytes
        if (!countFull && !bytesFull) {
            return { evict: [] }
        }
        // The reads below go to the pool.
        await batch?.flush()

        const full: MempoolRejectReason = countFull ? "pool_full" : "bytes_full"
        // Deleting a held tx while a round runs would change the pool the
        // committee is exchanging: members that already received it keep it,
        // and this node's final read would not.
        if (origin === "internal" || sender === null || getSharedState.inConsensusLoop) {
            return refuse(full)
        }
        const fee = evictionFee(tx)
        if (fee <= 0n) {
            return refuse(full)
        }
        // A try counts from here, refused or failed, timed when it gets here:
        // the queries above can be slow. Gossip only comes in under
        // Mempool.lock (addTransactionWithLock), so no other lock. A clock
        // stepped back behind the last try counts as a lapsed interval.
        if (origin === "gossip") {
            const at = Date.now()
            const last = this.lastGossipEvictAttempt
            if (at >= last && at - last < MEMPOOL_GOSSIP_EVICT_INTERVAL_MS) {
                return refuse(full)
            }
            this.lastGossipEvictAttempt = at
        }

        // One balance read, and only at a full pool: the fee payer's, which
        // is `sender` before feePayerBinding.
        try {
            const { default: GCR } = await import("./gcr/gcr")
            const payer = feePayer(tx)
            if (payer === null || (await GCR.getAccountBalance(payer.toLowerCase())) < fee) {
                return refuse("unfunded")
            }
        } catch (e) {
            log.error(
                `[Mempool.checkAdmission] balance read for ${sender} failed: ${e instanceof Error ? e.message : String(e)}`,
            )
            return refuse(full)
        }

        const victims = chooseVictims(
            await this.listEvictionCandidates(),
            { fee, bytes },
            usage,
            limits,
        )
        return victims ? { evict: victims.map(v => v.hash) } : refuse(full)
    }

    /**
     * Case-insensitive mempool lookup by transaction hash. Returns the
     * MempoolTx row or null if the hash is not in the mempool.
     */
    public static async findByHash(hash: string): Promise<MempoolTx | null> {
        return await this.repo.findOne({ where: { hash: ILike(hash) } })
    }

    private static nonceAdmissionRefusal(nonce: number, confirmedNonce: number, pending: number[]) {
        if (!Number.isSafeInteger(nonce) || nonce <= confirmedNonce) return "Invalid nonce"
        if (nonce > confirmedNonce + MEMPOOL_MAX_NONCE_AHEAD) {
            return (
                `Nonce ${nonce} is too far ahead: at most ${MEMPOOL_MAX_NONCE_AHEAD} ` +
                `past the confirmed nonce ${confirmedNonce}`
            )
        }
        return pending.includes(nonce)
            ? `A transaction with nonce ${nonce} from this sender is already pending`
            : null
    }

    private static currentReference(tx: Transaction, head: number) {
        const ref = signedReferenceBlock(tx)
        return ref !== null && isReferenceBlockAllowed(ref, head)
    }

    private static readonly signerSql = "'0x' || regexp_replace(lower(COALESCE(NULLIF(content->>'from_ed25519_address',''),content->>'from')), '^0x', '')"
    private static readonly removalFields = `"hash", ${this.signerSql} AS account`

    private static async nonceRows(repo: Repository<MempoolTx>, accounts: string[] | null, confirmed = false) {
        const join = confirmed ? `LEFT JOIN gcr_main g ON g.pubkey = ${this.signerSql}` : ""
        const filter = accounts ? `WHERE ${this.signerSql} = ANY($1)` : ""
        const rows: { hash: string; nonce_content: Transaction["content"]; confirmed: number }[] = await repo.query(
            `SELECT "hash", json_build_object(
                'type', content->'type', 'from', content->'from',
                'from_ed25519_address', content->'from_ed25519_address',
                'nonce', content->'nonce', 'reference_block', content->'reference_block',
                'data', json_build_array(CASE WHEN content->'data'->>0 = 'awardPoints' THEN 'awardPoints' END),
                'gcr_edits', CASE WHEN content->'gcr_edits'->0 IS NULL THEN '[]' ELSE '[1]' END::json
             ) AS nonce_content,
                ${confirmed ? "COALESCE(g.nonce, 0)" : "NULL"} AS confirmed
             FROM "mempooltx" ${join} ${filter}`,
            accounts ? [accounts] : [],
        )
        return rows
    }

    /** Keep only reserved waiting rows. A block can change the signed window even without a delete. */
    private static async pruneStranded(repo: Repository<MempoolTx>, head: number, removed?: { account: string }[], deferred?: string[]) {
        if (!releasedTxSetActive(head + 1)) return
        const accounts = removed ? [...new Set(removed.map(row => row.account).filter(Boolean))] : null
        if (accounts?.length === 0) return
        const rows = await this.nonceRows(repo, accounts, true)
        const chains = new Map<string, number[]>()
        const candidates = []
        for (const { hash, nonce_content: content, confirmed } of rows) {
            const tx = { content } as Transaction
            if (!expectsNonceEdit(tx)) continue
            const key = hexAccountKey(content.from_ed25519_address || content.from)
            const current = this.currentReference(tx, head)
            const chain = chains.get(key) ?? []
            if (current) chain.push(content.nonce)
            chains.set(key, chain)
            candidates.push({ key, hash, current, nonce: content.nonce, confirmed })
        }
        const keep = this.keptHashes(head + 1)
        const waiting = new Map<string, number>()
        const drop: string[] = []
        for (const { key, hash, current, nonce, confirmed } of candidates) {
            if (current && nonce <= executableChainEnd(confirmed, chains.get(key))) continue
            const count = waiting.get(key) ?? 0
            if (keep.has(hash) || (this.gapped.has(hash) && count < MEMPOOL_MAX_GAPPED_PER_SENDER)) {
                waiting.set(key, count + 1)
            } else drop.push(hash)
        }
        if (drop.length) {
            const result = await repo.createQueryBuilder().delete().from(MempoolTx)
                .where('"hash" = ANY(:hashes)', { hashes: drop }).returning('"hash"').execute()
            const deleted = returnedHashes(result.raw)
            if (deferred) deferred.push(...deleted)
            else recordDropped(deleted, "nonce_stranded", head)
        }
    }

    /** Read only the signed fields needed for nonce binding and the reference window. */
    private static async pendingByAccount(
        repo: Repository<MempoolTx>,
        accounts: string[],
        head: number,
        exclude = new Set<string>(),
        pooled?: Set<string>,
    ) {
        const pending = new Map<string, number[]>()
        if (!accounts.length) return pending
        const rows = await this.nonceRows(repo, accounts)
        for (const { hash, nonce_content: content } of rows) {
            const tx = { content } as Transaction
            pooled?.add(hash)
            if (exclude.has(hash) || !expectsNonceEdit(tx) || !this.currentReference(tx, head)) continue
            const key = hexAccountKey(content.from_ed25519_address || content.from)
            const values = pending.get(key) ?? []
            if (Number.isSafeInteger(content.nonce)) values.push(content.nonce)
            pending.set(key, values)
        }
        return pending
    }

    /** Which of `hashes` are still pooled. */
    private static async pooledHashes(
        repo: Repository<MempoolTx>,
        hashes: string[],
    ): Promise<Set<string>> {
        const pooled = new Set<string>()
        for (let i = 0; i < hashes.length; i += 500) {
            const rows = await repo.find({
                select: { hash: true },
                where: { hash: In(hashes.slice(i, i + 500)) },
            })
            for (const row of rows) pooled.add(row.hash)
        }
        return pooled
    }

    /** The sender, nonce and account the insert-time nonce rules judge a tx by. */
    private static nonceTarget(transaction: Transaction, blockHeight: number) {
        const senderFromRaw = transaction.content?.from
        const senderFrom =
            typeof senderFromRaw === "string"
                ? senderFromRaw.toLowerCase()
                : null
        const txNonce = transaction.content?.nonce
        // Under nonceIntegrity the nonce is read where the nonce edit acts,
        // the ed25519 sender, which a PQC-signed tx does not carry in `from`.
        const nonceRule =
            isForkActive("nonceIntegrity", blockHeight) &&
            expectsNonceEdit(transaction)
        const ed25519Raw = transaction.content?.from_ed25519_address
        const byEd25519 =
            nonceRule && typeof ed25519Raw === "string" && ed25519Raw !== ""
        const nonceAccount = hexAccountKey(byEd25519 ? ed25519Raw : senderFrom)
        return { senderFrom, txNonce, nonceRule, nonceAccount }
    }

    /**
     * The nonce refusal the insert would give `transaction` as the pool and
     * the confirmed nonce stand now, or null. Read without the sender's
     * lock, for a caller that runs something it cannot take back before the
     * insert: a nonce already taken is refused before that runs, and the
     * insert still decides under the lock.
     */
    public static async pendingNonceRefusal(
        transaction: Transaction,
    ): Promise<string | null> {
        const blockHeight = getSharedState.lastBlockNumber ?? 0
        const { senderFrom, txNonce, nonceRule, nonceAccount } =
            this.nonceTarget(transaction, blockHeight)
        if (
            !senderFrom ||
            typeof txNonce !== "number" ||
            (isSystemRelayTx(transaction) &&
                senderFrom === getSharedState.publicKeyHex?.toLowerCase()) ||
            !(nonceRule || isForkActive("nonceEnforcement", blockHeight))
        ) {
            return null
        }
        const account = await this.repo.manager
            .getRepository(GCRMain)
            .findOne({ where: { pubkey: nonceAccount } })
        const accountNonce = account?.nonce ?? 0
        if (txNonce <= accountNonce) {
            return `Invalid nonce for transaction: ${transaction.hash} (expected >= ${accountNonce + 1})`
        }
        if (!nonceRule) return null
        const pending = await this.pendingByAccount(this.repo, [nonceAccount], blockHeight)
        return this.nonceAdmissionRefusal(txNonce, accountNonce, pending.get(nonceAccount) ?? [])
    }

    /**
     * Add a transaction to the mempool with exclusive lock
     *
     * @param transaction - The transaction to add to the mempool
     * @param blockRef - The block number to add the transaction to
     * @returns The confirmation block and error if any
     */
    /**
     * `refusal`, when given, runs under the same lock just before the insert,
     * so a check that reads the pool sees every transaction admitted before
     * this one; a non-null reason refuses the transaction.
     */
    public static async addTransactionWithLock(
        transaction: Transaction & { reference_block: number },
        blockRef?: number,
        options?: AddTransactionOptions,
        refusal?: (batch?: AdmissionBatch) => Promise<string | null>,
    ) {
        // Gossiped txs wait for the lock together and share its reads.
        if (options?.origin === "gossip" && blockRef === undefined) {
            return await new Promise<Parameters<GossipAdmission["done"]>[0]>(done => {
                this.gossipQueue.push({ tx: transaction, options, refusal, done })
                void this.drainGossip()
            })
        }
        return await this.lock.runExclusive(async () => {
            const reason = refusal ? await refusal() : null
            if (reason !== null) return { confirmationBlock: null, error: reason }
            return await this.storeTransaction(transaction, blockRef, options)
        })
    }

    /**
     * Single-transaction ingest for the gossip path. The envelope was
     * already verified by the topic validator (staked publisher, envelope
     * signature); this runs the per-tx admission checks shared with RPC
     * intake, the forged-edit guard, the identity proof checks, and then the normal
     * `addTransaction` nonce and persistence rules — under the mempool
     * lock, since gossip delivery is concurrent with consensus.
     *
     * `Mempool.receive` is the batch path for the consensus mempool merge
     * and is not used here.
     */
    public static async ingestGossiped(
        validityData: ValidityData,
    ): Promise<{ accepted: boolean; reason?: string; confirmationBlock?: number }> {
        if (validityData.data?.valid !== true) {
            return { accepted: false, reason: "envelope does not approve its tx" }
        }
        // The envelope's reference block is not read: the row takes the one
        // the sender signed, in addTransaction.
        const tx = validityData.data.transaction as Transaction & {
            reference_block: number
        }
        const head = getSharedState.lastBlockNumber ?? 0

        const admission = await checkTxAdmissible(tx, {
            head,
            checkWindow: true,
            checkMempool: true,
        })
        if (!admission.ok) {
            return { accepted: false, reason: `${admission.code}: ${admission.reason}` }
        }

        // Node-authored types reach peers through the merge, never as gossip.
        const typeRefusal = clientTxTypeRefusal(tx, nftGatingActive(head))
        if (typeRefusal) {
            return { accepted: false, reason: typeRefusal }
        }

        // handleGCR applies gcr_edits of any type as written, so every type
        // is bound to the edits regenerated from its signed body.
        const edits = await verifyAdmissionEdits(tx)
        if (!edits.ok) {
            return { accepted: false, reason: edits.reason }
        }

        const identity = await checkIdentityAdmission(tx, IDENTITY_ADMISSION_TIMEOUT_MS, "gossip")
        if (identity.ok === false) {
            return { accepted: false, reason: identity.reason }
        }

        if (isTlsnStore(tx) && isForkActive("tlsnVerified", head)) {
            const argRefusal = safeTlsnArgumentsRefusal(tx, head)
            if (argRefusal !== null) return { accepted: false, reason: argRefusal }
            try {
                const balanceRefusal = await this.feePayerBalanceRefusal(tx, head)
                if (balanceRefusal !== null) return { accepted: false, reason: balanceRefusal }
            } catch (e) {
                log.error(`[Mempool.ingestGossiped] fee payer balance read failed for ${tx.hash}: ${e instanceof Error ? e.message : String(e)}`)
                return { accepted: false, reason: "failed to read fee payer balance" }
            }
        }
        const tlsnRefusal = await tlsnGossipRefusal(tx, head, validityData.rpc_public_key?.data)
        if (tlsnRefusal !== null) return { accepted: false, reason: tlsnRefusal }

        const seatRefusal = await this.gossipSeatRefusal(tx)
        if (seatRefusal !== null) {
            return { accepted: false, reason: seatRefusal }
        }

        // The balance is judged under the lock that inserts, so two
        // transactions of one payer arriving together see each other.
        const { confirmationBlock, error } = await this.addTransactionWithLock(
            tx,
            undefined,
            { origin: "gossip" },
            async batch => {
                try {
                    return await this.feePayerBalanceRefusal(tx, batch?.tip ?? head, batch?.balances, batch?.committed, batch?.hashes)
                } catch (e) {
                    // The database error stays in the log; the reason goes back to the publisher.
                    log.error(`[Mempool.ingestGossiped] fee payer balance read failed for ${tx.hash}: ${e instanceof Error ? e.message : String(e)}`)
                    return "failed to read fee payer balance"
                }
            },
        )
        if (error) {
            return { accepted: false, reason: error }
        }
        return { accepted: true, confirmationBlock }
    }

    private static gossipQueue: GossipAdmission[] = []
    private static gossipDraining = false

    /** Admits the queued gossiped txs, up to GOSSIP_BATCH_MAX in each hold of the pool lock. */
    private static async drainGossip(): Promise<void> {
        if (this.gossipDraining) return
        this.gossipDraining = true
        try {
            while (this.gossipQueue.length > 0) {
                await this.lock.runExclusive(() => this.admitBatch(this.gossipQueue.splice(0, GOSSIP_BATCH_MAX)))
            }
        } finally {
            this.gossipDraining = false
        }
    }

    private static async admitBatch(items: GossipAdmission[]): Promise<void> {
        let next = 0
        while (next < items.length) {
            let batch: AdmissionBatch | null = null
            try {
                batch = await this.seedBatch(items.slice(next).map(item => item.tx))
            } catch (error) {
                log.warning(`[Mempool.ingestGossiped] shared reads failed, admitting one by one: ${error instanceof Error ? error.message : String(error)}`)
            }
            if (batch === null) {
                while (next < items.length) await this.admitOne(items[next++], null)
                return
            }
            while (next < items.length && !batch.stale && batch.tip === (getSharedState.lastBlockNumber ?? 0)) {
                await this.admitOne(items[next++], batch)
            }
            await batch.flush()
        }
    }

    /** One read of what admitting each of `txs` reads: see AdmissionBatch. */
    private static async seedBatch(txs: Transaction[]): Promise<AdmissionBatch> {
        const tip = getSharedState.lastBlockNumber ?? 0
        if (!getSharedState.inConsensusLoop) await this.pruneExpiredByAge()
        const hashes = txs.map(tx => tx.hash)
        const senders = new Set<string>()
        const accounts = new Set<string>()
        const ruled = new Set<string>()
        for (const tx of txs) {
            const { senderFrom, nonceAccount, nonceRule } = this.nonceTarget(tx, tip)
            if (senderFrom) senders.add(senderFrom)
            if (nonceAccount) accounts.add(nonceAccount)
            if (nonceAccount && nonceRule) ruled.add(nonceAccount)
        }
        const onChain = await Chain.getExistingTransactionHashes(hashes)
        const pooled = await this.pooledHashes(this.repo, hashes)
        const senderCounts = await this.countPendingBySenders([...senders])
        const usage = await this.getUsage()
        const nonceRows = accounts.size === 0 ? [] : await this.repo.manager.getRepository(GCRMain).find({
            where: { pubkey: In([...accounts]) },
            select: ["pubkey", "nonce"],
        })
        const pending = await this.pendingByAccount(this.repo, [...ruled], tip)
        const batch: AdmissionBatch = {
            stale: false,
            tip,
            onChain,
            pooled,
            senderCounts,
            usage,
            nonces: new Map(nonceRows.map(row => [row.pubkey, row.nonce])),
            pending,
            balances: new Map(),
            committed: new Map(),
            // A tx the pool already holds keeps its debit in the payer's pooled total
            hashes: new Set(hashes.filter(hash => !pooled.has(hash))),
            rows: [],
            stored: [],
            flush: async () => {
                if (batch.rows.length === 0) return
                const rows = batch.rows.splice(0)
                const stored = batch.stored.splice(0)
                let ok = true
                try {
                    await chunkedInsert(this.repo, MempoolTx, rows)
                } catch (error) {
                    ok = false
                    batch.stale = true
                    log.error(`[Mempool.ingestGossiped] Error saving ${rows.length} txs: ${error instanceof Error ? error.message : String(error)}`)
                }
                for (const settle of stored) settle(ok)
            },
        }
        if (isForkActive("mempoolBalanceCheck", tip)) {
            const judgeable = txs.filter(tx => {
                try {
                    this.feePayerDebit(tx, tip)
                    return true
                } catch {
                    return false
                }
            })
            await this.seedPooledDebits(judgeable, tip, batch.committed, batch.hashes)
            await this.seedPayerBalances(judgeable, tip, batch.balances)
        }
        return batch
    }

    /**
     * Judges one gossiped tx against `batch` and queues its row, or stores it
     * on its own where the batch's reads do not cover it (or there are none).
     */
    private static async admitOne(item: GossipAdmission, batch: AdmissionBatch | null): Promise<void> {
        const { tx, options, refusal } = item
        const type = tx.content?.type as string | undefined
        // Seat and L2PS batch txs read the pool their own way.
        if (batch && (type === "l2psBatch" || (type !== undefined && SEAT_TX_TYPES.has(type)))) {
            await batch.flush()
            batch.stale = true
        }
        const shared = batch && !batch.stale ? batch : undefined
        const committed = new Map(shared?.committed)
        let result: Parameters<GossipAdmission["done"]>[0]
        try {
            const reason = refusal ? await refusal(shared) : null
            result = reason !== null
                ? { confirmationBlock: null, error: reason }
                : await this.storeTransaction(tx, undefined, { ...options, batch: shared })
        } catch {
            result = ADMISSION_FAILED
        }
        if (shared && !result.error && shared.rows.at(-1)?.hash === tx.hash) {
            shared.stored.push(ok => item.done(ok ? result : ADMISSION_FAILED))
            return
        }
        if (shared && result.error) {
            // A refused tx debits its payer nothing.
            shared.committed.clear()
            for (const [key, total] of committed) shared.committed.set(key, total)
        }
        item.done(result)
    }

    /**
     * Why a transaction entering from another node (merge or gossip) is refused
     * for insufficient fee-payer balance at `tip`, or null. Gated by
     * `mempoolBalanceCheck` at the live tip; compares the fee payer's balance
     * once against the sum, in ledger units, of the signed balance-remove edits
     * on the fee payer's account (dropping the retired flat gas edit on native
     * transactions when `legacyGasRetired(tx)` holds) plus the fee-payer
     * balance-remove edits derived at apply (`deriveFeeEditsForApply`), on top
     * of what the payer's pooled transactions and those admitted earlier in
     * the batch (`committed`) already debit it. Throws `StateReadError` when
     * a read fails.
     */
    private static async feePayerBalanceRefusal(
        tx: Transaction,
        tip: number,
        balances?: Map<string, bigint>,
        committed: Map<string, bigint> = new Map(),
        batchHashes: ReadonlySet<string> = new Set([tx.hash]),
    ): Promise<string | null> {
        if (!isForkActive("mempoolBalanceCheck", tip)) return null
        const debit = this.feePayerDebit(tx, tip)
        if (debit === null) return null
        if (typeof debit === "string") return debit
        const { payer, payerKey, requiredDebit } = debit

        // A payer's other pooled transactions are applied first or with this
        // one, so this one is funded only by what they leave.
        let alreadyDebited = committed.get(payerKey)
        if (alreadyDebited === undefined) {
            const pooled = await readState("fee payer pooled debits", () =>
                this.pooledPayerDebits(new Set([payerKey]), tip, batchHashes),
            )
            alreadyDebited = pooled.get(payerKey) ?? 0n
        }

        const lookupKey = payer.toLowerCase()
        let balance = balances?.get(lookupKey)
        if (balance === undefined) {
            balance = await readState("fee payer balance", async () => {
                const { default: GCR } = await import("./gcr/gcr")
                return GCR.getAccountBalanceOrThrow(lookupKey)
            })
            balances?.set(lookupKey, balance)
        }
        const required = alreadyDebited + requiredDebit
        if (balance < required) {
            committed.set(payerKey, alreadyDebited)
            return `fee payer balance ${balance.toString()} < required debit ${required.toString()}`
        }
        committed.set(payerKey, required)
        return null
    }

    /**
     * What applying `tx` debits its fee payer at `tip`, in ledger units: null
     * when nothing, a refusal reason when it cannot be judged.
     */
    private static feePayerDebit(
        tx: Pick<Transaction, "content" | "hash">,
        tip: number,
    ): { payer: string; payerKey: string; requiredDebit: bigint } | string | null {
        const rawEdits = Array.isArray(tx.content?.gcr_edits) ? tx.content.gcr_edits : []
        const edits = legacyGasRetired(tx) ? withoutLegacyGas(rawEdits) : rawEdits
        const removes = edits.filter(
            (edit): edit is GCREditBalance =>
                edit.type === "balance" && edit.operation === "remove",
        )
        let feeRemoves: GCREditBalance[]
        try {
            feeRemoves = deriveFeeEditsForApply(tx, true).filter(
                edit => edit.type === "balance" && edit.operation === "remove",
            )
        } catch {
            return "fee payer cannot be resolved"
        }
        if (removes.length === 0 && feeRemoves.length === 0) return null

        let payer: string | null
        try {
            payer = feePayer(tx)
        } catch {
            return "fee payer cannot be resolved"
        }
        if (payer === null) return "fee payer cannot be resolved"

        const norm = hexAccountKey
        const payerKey = norm(payer)
        const postFork = isForkActive("osDenomination", tip)
        let requiredDebit = 0n
        for (const edit of removes) {
            if (norm(edit.account) !== payerKey) continue
            try {
                requiredDebit += canonicalizeAmountToOs(
                    (edit as unknown as { amount?: number | string | bigint }).amount,
                    postFork,
                )
            } catch (e) {
                return `invalid signed debit amount: ${e instanceof Error ? e.message : String(e)}`
            }
        }
        // Derived fee edits already carry ledger-unit amounts as JS numbers;
        // GCRBalanceRoutines.apply coerces them with BigInt(amount) without scaling.
        for (const edit of feeRemoves) {
            if (norm(edit.account) !== payerKey) continue
            try {
                const amount = BigInt(edit.amount as bigint | number | string)
                if (amount <= 0n) return `invalid fee debit amount: ${String(edit.amount)}`
                requiredDebit += amount
            } catch (e) {
                return `invalid fee debit amount: ${e instanceof Error ? e.message : String(e)}`
            }
        }
        if (requiredDebit <= 0n) return null
        return { payer, payerKey, requiredDebit }
    }

    /**
     * What the pooled transactions paid by each of `payerKeys` debit it, in
     * one read, those of the batch being judged left out (they count as
     * admitted). Only rows still inside the reference window count: an
     * expired one is kept for a block to list as failed, and its edits never
     * run. One whose debit cannot be judged counts as zero: it is refused at
     * apply anyway.
     */
    private static async pooledPayerDebits(
        payerKeys: ReadonlySet<string>,
        tip: number,
        batchHashes: ReadonlySet<string>,
    ): Promise<Map<string, bigint>> {
        const totals = new Map<string, bigint>([...payerKeys].map(key => [key, 0n]))
        if (payerKeys.size === 0) return totals
        const keys = [...payerKeys].flatMap(key => [key, key.replace(/^0x/, "")])
        const rows: Array<Pick<Transaction, "hash" | "content">> = await this.repo.query(
            `SELECT "hash", "content" FROM "mempooltx" WHERE "reference_block" >= $2 AND (LOWER("content"->>'from_ed25519_address') = ANY($1) OR LOWER("content"->>'from') = ANY($1))`,
            [keys, tip - referenceBlockRoomAt(tip)],
        )
        for (const row of rows) {
            if (batchHashes.has(row.hash)) continue
            const content = typeof row.content === "string" ? JSON.parse(row.content) : row.content
            const debit = this.feePayerDebit({ hash: row.hash, content }, tip)
            if (debit === null || typeof debit === "string" || !totals.has(debit.payerKey)) continue
            totals.set(debit.payerKey, (totals.get(debit.payerKey) ?? 0n) + debit.requiredDebit)
        }
        return totals
    }

    /**
     * `txs` with at most MERGE_FEE_FREE_TXS_MAX of those that debit their fee
     * payer nothing at `tip` (or a debit that cannot be judged), in their
     * order; the others are left out for now.
     */
    private static withinFeeFreeMergeCap(txs: Transaction[], tip: number): Transaction[] {
        let feeFree = 0
        let leftOut = 0
        const kept = txs.filter(tx => {
            // A debit that cannot be judged is no fee either
            let paying = false
            try {
                const debit = this.feePayerDebit(tx, tip)
                paying = debit !== null && typeof debit === "object"
            } catch {
                paying = false
            }
            if (paying) return true
            if (feeFree < MERGE_FEE_FREE_TXS_MAX) {
                feeFree++
                return true
            }
            leftOut++
            return false
        })
        if (leftOut > 0) {
            log.warning(
                `[Mempool.receive] Leaving out ${leftOut} txs with no fee debit for now: over ${MERGE_FEE_FREE_TXS_MAX} in one merge`,
            )
        }
        return kept
    }

    /**
     * Seeds `committed` with what the pool already debits each fee payer of
     * `txs`, in one read, so judging the batch reads the pool once.
     */
    private static async seedPooledDebits(
        txs: Transaction[],
        tip: number,
        committed: Map<string, bigint>,
        batchHashes: ReadonlySet<string>,
    ): Promise<void> {
        const payers = new Set<string>()
        for (const tx of txs) {
            const debit = this.feePayerDebit(tx, tip)
            if (debit !== null && typeof debit !== "string" && !committed.has(debit.payerKey)) payers.add(debit.payerKey)
        }
        const pooled = await readState("fee payer pooled debits", () =>
            this.pooledPayerDebits(payers, tip, batchHashes),
        )
        for (const [key, total] of pooled) committed.set(key, total)
    }

    /**
     * Reads the balance of every fee payer of `txs` that `balances` lacks,
     * in batched reads, keyed as feePayerBalanceRefusal looks them up.
     */
    private static async seedPayerBalances(
        txs: Transaction[],
        tip: number,
        balances: Map<string, bigint>,
    ): Promise<void> {
        const wanted = new Set<string>()
        for (const tx of txs) {
            let debit: ReturnType<typeof Mempool.feePayerDebit>
            try {
                debit = this.feePayerDebit(tx, tip)
            } catch {
                continue
            }
            if (debit === null || typeof debit === "string") continue
            const key = debit.payer.toLowerCase()
            if (!balances.has(key)) wanted.add(key)
        }
        if (wanted.size === 0) return
        const read = await readState("fee payer balances", async () => {
            const { default: GCR } = await import("./gcr/gcr")
            return GCR.getAccountBalancesOrThrow([...wanted])
        })
        for (const [key, balance] of read) balances.set(key, balance)
    }

    /**
     * `txs` less those whose fee payer cannot fund them at `tip` on top of
     * what its pooled txs debit it, judged before a peer's merge pays for
     * signature checks. Each tx is judged on its own here: one not verified
     * yet must not use up its payer's funds for another. The batch is judged
     * cumulatively once verified (store, feePayerBalanceRefusal).
     */
    private static async fundedBeforeVerification(
        txs: Transaction[],
        tip: number,
    ): Promise<{ kept: Transaction[]; refused: Array<[string, string]> }> {
        const batchHashes = new Set(txs.map(tx => tx.hash))
        const pooled = new Map<string, bigint>()
        const balances = new Map<string, bigint>()
        const judgeable = txs.filter(tx => {
            try {
                this.feePayerDebit(tx, tip)
                return true
            } catch {
                return false
            }
        })
        await this.seedPooledDebits(judgeable, tip, pooled, batchHashes)
        await this.seedPayerBalances(judgeable, tip, balances)
        const kept: Transaction[] = []
        const refused: Array<[string, string]> = []
        for (const tx of txs) {
            let debit: ReturnType<typeof Mempool.feePayerDebit>
            try {
                debit = this.feePayerDebit(tx, tip)
            } catch {
                refused.push([String(tx?.hash), "fee payer cannot be resolved"])
                continue
            }
            if (debit === null) {
                kept.push(tx)
                continue
            }
            if (typeof debit === "string") {
                refused.push([tx.hash, debit])
                continue
            }
            const balance = balances.get(debit.payer.toLowerCase()) ?? 0n
            const required = (pooled.get(debit.payerKey) ?? 0n) + debit.requiredDebit
            if (balance < required) {
                refused.push([tx.hash, `fee payer balance ${balance.toString()} < required debit ${required.toString()}`])
                continue
            }
            kept.push(tx)
        }
        return { kept, refused }
    }

    /** Logs the first few of a batch's refusals and a count of the rest: a peer chooses how many there are. */
    private static logRefusals(refused: ReadonlyArray<[string, string]>): void {
        for (const [hash, reason] of refused.slice(0, 3)) {
            log.error(`[Mempool.receive] Rejecting tx ${String(hash).slice(0, 80)}: ${reason}`)
        }
        if (refused.length > 3) {
            log.error(`[Mempool.receive] Rejected ${refused.length - 3} more txs of the batch on their fee payer's funds`)
        }
    }

    /**
     * Why a gossiped seat transaction may not enter the pool, or null. Judges
     * every seat transaction type (`SEAT_TX_TYPES`) under `nftValidatorGating`
     * via `judgeSeatTransactions` and records the local verdict.
     */
    public static async gossipSeatRefusal(tx: Transaction): Promise<string | null> {
        const type = tx.content?.type as string | undefined
        if (!type || !SEAT_TX_TYPES.has(type) || !nftGatingAtTip()) return null
        const [verdict] = await this.judgeSeatTransactions([tx], recordSeatVerdict, "intake", true)
        if (verdict === null || verdict === undefined) return "seat transaction not judged"
        return verdict.success ? null : verdict.message
    }

    /**
     * The block a transaction admitted now is queued for: the next block,
     * or, while a consensus round runs, the one after the block it forges.
     */
    public static nextBlockRef(): number {
        if (getSharedState.inConsensusLoop) {
            return SecretaryManager.lastBlockRef + 1
        }
        return getSharedState.lastBlockNumber + 1
    }

    public static async addTransaction(
        transaction: Transaction & { reference_block: number },
        blockRef?: number,
        options: AddTransactionOptions = {},
    ) {
        return this.lock.runExclusive(() => this.storeTransaction(transaction, blockRef, options))
    }

    private static async storeTransaction(
        transaction: Transaction & { reference_block: number },
        blockRef?: number,
        options: AddTransactionOptions = {},
    ) {
        // The node builds some transactions itself from user input (instant
        // messages, L2PS batches); they enter here without passing admission.
        // Their row is held to the limits the merge and the block re-check
        // apply, so the pool holds only what its peers take.
        const unstorable =
            admissionRefusal(transaction) ?? transactionRowRefusal(transaction)
        if (unstorable !== null) {
            return { confirmationBlock: null, error: unstorable }
        }
        // The row's reference block is the signed one, whatever the caller
        // attached beside the transaction.
        const signedReference = signedReferenceBlock(transaction)
        if (signedReference === null) {
            return {
                confirmationBlock: null,
                error: "Error: Transaction content has no valid reference_block",
            }
        }
        transaction = { ...transaction, reference_block: signedReference }
        // Node-built L2PS batches and hash updates come here directly, so the
        // feature gates hold here too, not only at RPC and gossip intake.
        const featureOff =
            l2psGateRefusal(transaction, l2psOff()) ??
            tlsnDisabledRefusal(transaction, tlsnDisabled()) ??
            safeTlsnArgumentsRefusal(transaction)
        if (featureOff !== null) {
            return { confirmationBlock: null, error: featureOff }
        }
        const oversize =
            this.blockSizeRefusal(transaction) ??
            this.identityRowRefusal(transaction, blockRef)
        if (oversize !== null) {
            return { confirmationBlock: null, error: oversize }
        }
        // Judged as it arrived; pooled, the row is pending whatever status a
        // gossiped envelope gave it, and keeps no unsigned extra (see
        // mergeRowValues).
        transaction = {
            ...transaction,
            status: TRANSACTION_STATUS.PENDING,
            extra: null,
        } as typeof transaction
        // The producer pools its batch on the verdict the merge gives it on
        // every peer: one only its producer holds keeps blocks from agreeing.
        const uncheckedBatch = (transaction.content?.type as string) === "l2psBatch" && !l2psSettlementActive()
        if ((transaction.content?.type as string) === "l2psBatch" && l2psSettlementActive()) {
            let refusal: string | null
            try {
                refusal = await settlementBatchRefusal(transaction)
            } catch (error) {
                refusal = `settlement batch could not be checked: ${error instanceof Error ? error.message : String(error)}`
            }
            if (refusal !== null) {
                return { confirmationBlock: null, error: refusal }
            }
        }

        let batch = options.batch && !options.batch.stale ? options.batch : undefined
        const txExists = batch ? batch.onChain.has(transaction.hash) : await Chain.checkTxExists(transaction.hash)
        if (txExists) {
            return {
                confirmationBlock: null,
                error: "Transaction already executed",
            }
        }

        const mempoolTx = batch ? batch.pooled.has(transaction.hash) : await this.checkTransactionByHash(transaction.hash)
        if (mempoolTx) {
            return {
                confirmationBlock: null,
                error: "Transaction already in mempool",
            }
        }

        const seatRefusal = await this.seatPoolCapRefusal(transaction)
        if (seatRefusal !== null) {
            return { confirmationBlock: null, error: seatRefusal }
        }

        if (blockRef === undefined) {
            blockRef = this.nextBlockRef()
        }

        // Audit-sweep batch C PR 4 — re-check the nonce at the insert
        // point for `nonceEnforcement`.
        //
        // `confirmTransaction` checked the nonce in a separate RPC
        // round-trip, so two concurrent ingress paths for the same
        // sender can both pass validation and reach here. Apply only
        // compares the nonce under `nonceIntegrity`, which also refuses
        // a second pending tx for the same nonce and a nonce more than
        // MEMPOOL_MAX_NONCE_AHEAD past the confirmed one.
        //
        // Design: wrap re-check + insert in a Postgres txn with a
        // per-sender `pg_advisory_xact_lock`. Lock released at
        // commit/rollback. Re-query account nonce + mempool count
        // INSIDE the locked section so the values reflect any
        // concurrent winner that beat us into the lock. If the
        // re-check fails, return error without inserting.
        //
        // Skip when not native, when no sender (genesis path), when
        // fork inactive, when the tx doesn't carry a nonce, or when the
        // tx is a system relay type (see below) — those paths preserve
        // the legacy behaviour bit-identically.
        const blockHeight = getSharedState.lastBlockNumber ?? 0
        const { senderFrom, txNonce, nonceRule, nonceAccount } =
            this.nonceTarget(transaction, blockHeight)

        // System relay transactions (SYSTEM_RELAY_TX_TYPES, e.g.
        // `l2psBatch`) carry a node-generated monotonic-for-uniqueness
        // nonce, not a sequential per-account counter, and never advance
        // the sender's account.nonce (no `nonce` GCR edit). The nonce
        // window below (above the confirmed nonce, at most
        // MEMPOOL_MAX_NONCE_AHEAD past it, one pending tx per nonce) is
        // built for value-transfer txs and would reject every batch (a
        // timestamp nonce is far past the window), trapping the
        // L2PSBatchAggregator in a permanent retry loop.
        //
        // The exemption is gated on the tx originating from THIS node's
        // OWN identity. The aggregator only ever submits batch txs from
        // the node's own keypair, via a direct local addTransaction call;
        // legitimate batch txs reach other nodes through the consensus
        // merge (Mempool.receive), not this RPC admission. Gating on own-identity means an arbitrary
        // signer (or a remote peer) cannot self-label a tx `l2psBatch`
        // to skip the per-account nonce throttle and flood the mempool —
        // their `from` won't match this node's identity and they stay on
        // the enforced path. Replay safety for the node's own batches
        // comes from the in-mempool hash dedup above, not the nonce.
        const ownIdentityHex =
            getSharedState.publicKeyHex?.toLowerCase() ?? null
        const isOwnSystemRelayTx =
            typeof transaction.content?.type === "string" &&
            SYSTEM_RELAY_TX_TYPES.has(transaction.content.type) &&
            ownIdentityHex !== null &&
            senderFrom === ownIdentityHex

        const verdict = await this.checkAdmission(
            transaction,
            options.origin ?? "internal",
            isOwnSystemRelayTx
                ? "all"
                : senderFrom !== null && senderFrom === ownIdentityHex
                  ? "sender"
                  : false,
            batch,
        )
        if ("reason" in verdict) {
            const refusal = rejectMessage(verdict.reason)
            return { confirmationBlock: null, error: refusal }
        }
        // Removed in the same database transaction as the insert, once the
        // checks below have passed. `evicted` is what that delete removed.
        const evict = verdict.evict
        let evicted: string[] = []
        const stranded: string[] = []
        // The bytes of a tx that waits on an unsent nonce, noted once pooled.
        let waitingBytes = 0
        const noteEvicted = () => {
            for (let i = 0; i < evicted.length; i++) countMempoolRejection("evicted")
            recordDropped(evicted, "evicted_fee")
            recordDropped(stranded, "nonce_stranded")
        }

        const onNoncePath =
            senderFrom &&
            typeof txNonce === "number" &&
            !isOwnSystemRelayTx &&
            (nonceRule || isForkActive("nonceEnforcement", blockHeight))
        // Stored on its own: the batch's rows go in first, and its reads do
        // not follow what this store does to the pool.
        if (batch && (evict.length > 0 || !onNoncePath)) {
            await batch.flush()
            batch.stale = true
            batch = undefined
        }
        const shared = batch

        if (onNoncePath) {
            try {
                // `em` is null in a batch: the pool lock is held, both hashes
                // were looked up above, and the row waits for the batch's insert.
                const admit = async (em: EntityManager | null) => {
                    const mempoolRepo = em ? em.getRepository(MempoolTx) : this.repo
                    let accountNonce = shared?.nonces.get(nonceAccount) ?? 0
                    if (em) {
                        // Postgres advisory locks operate on signed
                        // bigint keys. `hashtext()` returns a 32-bit
                        // signed int — ample collision space for
                        // distinct senders, no false-positive
                        // interference with other lock keyspaces in
                        // the project (none exist yet).
                        await em.query(
                            "SELECT pg_advisory_xact_lock(hashtext($1))",
                            [`nonce:${nonceAccount}`],
                        )

                        // Check transaction hash in transaction table
                        const tx = await Chain.getTransactionFromHash(
                            transaction.hash,
                        )
                        if (tx) {
                            return {
                                confirmationBlock: null,
                                error:
                                    "Transaction already executed in block number: " +
                                    tx.blockNumber,
                            }
                        }

                        const hashExists = await mempoolRepo.exists({
                            where: { hash: transaction.hash },
                        })
                        if (hashExists) {
                            return {
                                confirmationBlock: null,
                                error: "Transaction already in mempool",
                            }
                        }

                        const gcrRepo = em.getRepository(GCRMain)
                        const account = await gcrRepo.findOne({
                            where: { pubkey: nonceAccount },
                        })
                        accountNonce = account?.nonce ?? 0
                    }

                    if (txNonce <= accountNonce) {
                        log.error(
                            `[Mempool.addTransaction] Invalid nonce for ${nonceAccount}: ` +
                                `tx.content.nonce=${txNonce}, expected >=${accountNonce + 1} `,
                        )

                        return {
                            confirmationBlock: null,
                            error:
                                "Invalid nonce for transaction: " +
                                transaction.hash +
                                " (expected >= " +
                                (accountNonce + 1) +
                                ")",
                        }
                    }

                    if (nonceRule) {
                        const pending = shared ? shared.pending : await this.pendingByAccount(
                            mempoolRepo, [nonceAccount], blockHeight, new Set(evict),
                        )
                        const decision = await this.checkNonce(
                            transaction, accountNonce, pending.get(nonceAccount) ?? [], blockHeight, mempoolRepo, undefined, shared?.flush,
                        )
                        if (decision.error) return { confirmationBlock: null, error: decision.error }
                        waitingBytes = decision.bytes
                    }

                    if (em && evict.length > 0) {
                        // A round can start between the admission check
                        // and this delete.
                        if (getSharedState.inConsensusLoop) {
                            countMempoolRejection("pool_full")
                            return {
                                confirmationBlock: null,
                                error: rejectMessage("pool_full"),
                            }
                        }
                        evicted = await this.removeTransactionsByHashes(evict, em, stranded)
                    }
                    const row = {
                        ...transaction,
                        timestamp: BigInt(transaction.content.timestamp),
                        nonce: transaction.content.nonce,
                        blockNumber: blockRef as number,
                    }
                    if (shared) {
                        shared.rows.push(row)
                        return { confirmationBlock: row.blockNumber, error: "" }
                    }
                    const saved = await mempoolRepo.save(row)

                    return {
                        confirmationBlock: saved.blockNumber,
                        error: "",
                    }
                }
                const result = shared
                    ? await admit(null)
                    : await this.repo.manager.transaction("READ COMMITTED", admit)
                if (result.error === "" && shared) {
                    // What the batch read, as the pool will stand with this row in.
                    shared.pooled.add(transaction.hash)
                    shared.senderCounts.set(senderFrom, (shared.senderCounts.get(senderFrom) ?? 0) + 1)
                    shared.usage = { count: shared.usage.count + 1, bytes: shared.usage.bytes + txStoredBytes(transaction) }
                    if (expectsNonceEdit(transaction) && this.currentReference(transaction, blockHeight) && Number.isSafeInteger(txNonce)) {
                        const key = hexAccountKey(transaction.content.from_ed25519_address || transaction.content.from)
                        shared.pending.set(key, [...(shared.pending.get(key) ?? []), txNonce])
                    }
                    const bytes = waitingBytes
                    if (bytes > 0) shared.stored.push(ok => { if (ok) this.gapped.note(transaction.hash, bytes) })
                    return result
                }
                // Only once the commit has removed the victims; a refusal
                // returned from inside the callback evicts nothing.
                if (result.error === "") {
                    noteEvicted()
                    for (const hash of evicted) this.gapped.forget(hash)
                    if (waitingBytes > 0) this.gapped.note(transaction.hash, waitingBytes)
                }
                return result
            } catch (error) {
                let message = "Error: Failed to add transaction to mempool"
                if (error instanceof QueryFailedError) {
                    log.error(`Error saving tx: ${transaction.hash}`)
                    log.error(error.message)
                    message = "Error: Transaction already in mempool"
                }
                return {
                    confirmationBlock: null,
                    error: message,
                }
            }
        }

        try {
            const row = {
                ...transaction,
                timestamp: BigInt(transaction.content.timestamp),
                nonce: transaction.content.nonce,
                blockNumber: blockRef,
            }
            if (evict.length > 0 && getSharedState.inConsensusLoop) {
                // A round can start between the admission check and the delete.
                countMempoolRejection("pool_full")
                return {
                    confirmationBlock: null,
                    error: rejectMessage("pool_full"),
                }
            }
            const saved =
                evict.length === 0
                    ? await this.repo.save(row)
                    : await this.repo.manager.transaction(async em => {
                          evicted = await this.removeTransactionsByHashes(evict, em, stranded)
                          return await em.getRepository(MempoolTx).save(row)
                      })
            if (uncheckedBatch) this.pooledBatchesChecked = null // once stored, so a check of pooled batches that read the pool before it ends unmarked
            noteEvicted()

            return {
                confirmationBlock: saved.blockNumber,
                error: "",
            }
        } catch (error) {
            let message = "Error: Failed to add transaction to mempool"

            if (error instanceof QueryFailedError) {
                log.error(`Error saving tx: ${transaction.hash}`)
                log.error(error.message)
                message = "Error: Transaction already in mempool"
            }

            return {
                confirmationBlock: null,
                error: message,
            }
        }
    }

    /**
     * Post-block hygiene: drop the txs the block included and anything
     * whose reference block has aged out of the deep window at the new
     * height (under `executedTxsOnly`, out of the window of the next block:
     * no later block lists it). Two indexed deletes, no table scan — cheap
     * enough to run after every inserted block (see
     * chainBlocks.insertBlock).
     */
    public static async pruneAfterBlock(
        blockNumber: number,
        includedHashes: string[],
    ): Promise<{ included: number; expired: number }> {
        return this.lock.runExclusive(() => this.pruneBlockRows(blockNumber, includedHashes))
    }

    private static async pruneBlockRows(blockNumber: number, includedHashes: string[]) {
        let included = 0
        if (includedHashes.length > 0) {
            const res = await this.repo.delete({ hash: In(includedHashes) })
            included = res.affected ?? 0
        }
        const res = await this.repo
            .createQueryBuilder()
            .delete()
            .from(MempoolTx)
            .where("\"reference_block\" < :cutoff", { cutoff: poolCutoffAfter(blockNumber) })
            .returning("\"hash\"")
            .execute()
        recordDropped(returnedHashes(res.raw), "reference_block_expired", blockNumber)
        const aged = await this.pruneExpiredByAge(Date.now(), true)
        // The next block is applied on this one.
        await this.dropGenesisRows(blockNumber + 1)
        await this.pruneStranded(this.repo, blockNumber)
        return { included, expired: (res.affected ?? 0) + aged }
    }

    /**
     * Deletes the rows of `hashes` and returns the hashes of the rows the
     * delete removed, so a caller records a drop only for those: a row
     * another removal took first keeps the reason that removal recorded.
     */
    public static async removeTransactionsByHashes(
        hashes: string[],
        transactionalEntityManager?: EntityManager,
        stranded?: string[],
    ): Promise<string[]> {
        if (hashes.length === 0) return []
        // Use transactional EM for atomicity if provided by caller
        const repo = transactionalEntityManager
            ? transactionalEntityManager.getRepository(this.repo.target)
            : this.repo
        const res = await repo
            .createQueryBuilder()
            .delete()
            .from(MempoolTx)
            .where("\"hash\" IN (:...hashes)", { hashes })
            .returning(this.removalFields)
            .execute()
        await this.pruneStranded(repo, pendingHeight() - 1, res.raw, stranded)
        return returnedHashes(res.raw)
    }

    /**
     * Why `tx`, a seat transaction under `nftValidatorGating`, may not join
     * the pool beside its sender's other pending seat transactions, or null.
     * The merge does not apply it so committee members end a merge with the
     * same pool.
     */
    private static async seatPoolCapRefusal(tx: Transaction): Promise<string | null> {
        const type = tx.content?.type as string | undefined
        if (!type || !SEAT_TX_TYPES.has(type) || !nftGatingAtTip()) return null
        const from = tx.content?.from
        if (typeof from !== "string" || from === "") return null
        const pending = await this.listPendingBySenders([from])
        return seatPoolRefusal(pending.map(row => row.type))
    }

    /**
     * Seat transactions of this pool a fresh re-judge refused, by hash, with
     * the reason, waiting for applySeatRefusals at the start of the next
     * round. The reads run in the background, so the refusal must not land
     * mid-round: between the round's pool read and its precommit, a deletion
     * would leave members forging different blocks, or drop a tx the
     * precommit is about to lock with nothing left to rebuild it from.
     */
    private static pendingSeatRefusals = new Map<string, string>()
    /**
     * The re-judge's verdicts, held like its refusals for applySeatRefusals:
     * the round's candidate reads seatAdmittedHere, so a verdict landing
     * mid-round would let members choose different seat txs from one pool.
     */
    private static pendingSeatVerdicts = new Map<string, StakingTxResult>()
    private static seatRejudge: Promise<Map<string, string>> | null = null

    /**
     * Judges the staking policy again on the seat transactions this node
     * holds, the way `receive` judges those from peers, so a stake whose NFT
     * moved since admission leaves this pool as it leaves theirs. An
     * unanswerable one stays. Only under `nftValidatorGating`, the rule whose
     * verdict can change after admission. The txs of our locked block are
     * not judged: the committee voted that block with them.
     *
     * Runs in the background, one at a time, and never deletes: the round's
     * peer exchange must not wait on Solana, and what it refuses is only
     * recorded for applySeatRefusals.
     */
    public static startSeatRejudge(): Promise<Map<string, string>> {
        if (this.seatRejudge !== null) return this.seatRejudge
        const running = this.judgeOwnSeatTransactions()
            .then(refused => {
                for (const [hash, reason] of refused) this.pendingSeatRefusals.set(hash, reason)
                return refused
            })
            .catch((e: unknown) => {
                log.warning(
                    `[Mempool] Seat re-judge failed: ${e instanceof Error ? e.message : String(e)}`,
                )
                return new Map<string, string>()
            })
            .finally(() => {
                this.seatRejudge = null
            })
        this.seatRejudge = running
        return running
    }

    private static async judgeOwnSeatTransactions(): Promise<Map<string, string>> {
        const refused = new Map<string, string>()
        if (!nftGatingAtTip()) return refused
        const { isStakingTxType } = await import("src/features/staking/types")
        const locked = this.lockedHashes()
        const seats = (await this.getMempool()).filter(
            tx => isStakingTxType(tx.content?.type ?? "") && !locked.has(tx.hash),
        )
        const verdicts = await this.judgeSeatTransactions(seats, (hash, verdict) =>
            this.pendingSeatVerdicts.set(hash, verdict), "pool",
        )
        seats.forEach((tx, i) => {
            const verdict = verdicts[i]
            if (verdict !== null && !verdict.success && !verdict.unreachable) {
                refused.set(tx.hash, verdict.message)
            }
        })
        return refused
    }

    /**
     * Applies the background re-judge's verdicts to this node's admissions
     * and drops the seat transactions it refused, except
     * the txs of the lock at `height` and `inFlight` (the candidate our open
     * prevote names). The caller holds the pool lock and the commit lock
     * mutex and calls this before it reads the round's pool, so the check
     * and the deletion see the same lock the precommit writes.
     */
    public static async applySeatRefusals(
        height: number,
        inFlight: ReadonlySet<string> = new Set(),
    ): Promise<string[]> {
        for (const [hash, verdict] of this.pendingSeatVerdicts) recordSeatVerdict(hash, verdict)
        this.pendingSeatVerdicts.clear()
        if (this.pendingSeatRefusals.size === 0) return []
        const refused = new Map(this.pendingSeatRefusals)
        this.pendingSeatRefusals.clear()
        const locked = this.lockedHashes(height)
        const drop: string[] = []
        for (const [hash, reason] of refused) {
            if (locked.has(hash) || inFlight.has(hash)) continue
            log.error(`[Mempool] Dropping own tx ${hash}: ${reason}`)
            drop.push(hash)
        }
        recordDropped(await this.removeTransactionsByHashes(drop), "seat_refused")
        return drop
    }

    /**
     * The round's candidate `txs` with only the seat txs this node admitted
     * itself, and of those at most SEAT_TXS_JUDGED_PER_BATCH, lowest hashes
     * first, whose nonces can run (chooseRunnableSeats); the rest stay
     * pooled for a later round. A merge judges and imports that
     * many per peer batch, so one member may hold more than another, but
     * the lowest hashes of all of them reach every member's pool, and taking
     * only those keeps the members' blocks equal. Our locked block's txs are
     * left as they are: the merge does not judge them either.
     */
    public static async boundSeatTransactions<T extends Transaction>(txs: T[]): Promise<T[]> {
        if (!nftGatingAtTip()) return txs
        const { isStakingTxType } = await import("src/features/staking/types")
        const locked = this.lockedHashes()
        const counted = (tx: T) => isStakingTxType(tx.content?.type ?? "") && !locked.has(tx.hash)
        const eligible = txs.filter(tx => counted(tx) && seatAdmittedHere(tx.hash))
        const chosen = await this.chooseRunnableSeats(txs, counted, eligible)
        return txs.filter(tx => !counted(tx) || chosen.has(tx.hash))
    }

    /**
     * The hashes of at most SEAT_TXS_JUDGED_PER_BATCH txs of `eligible`,
     * lowest hash first, each taken with the seat txs its nonce needs: each
     * nonce it edits must follow its account's confirmed nonce with no gap,
     * through nonces the round's other txs take (they stay listed) or seat
     * txs taken with it, and at most SEAT_TXS_PER_SENDER_PER_BLOCK of one
     * sender's seat txs in all. A seat tx whose nonce cannot run this round would
     * hold a slot until it expires and keep runnable ones out, and one taken
     * without the seat tx before it would fail the nonce filter the same way
     * each round. Judged on the list and the tip alone, so every member
     * holding the list judges it alike.
     */
    private static async chooseRunnableSeats<T extends Transaction>(
        txs: T[],
        isSeat: (tx: T) => boolean,
        eligible: T[],
    ): Promise<Set<string>> {
        const chosen = new Set<string>()
        if (eligible.length === 0) return chosen
        const nonceAccounts = (tx: T): string[] =>
            (Array.isArray(tx.content?.gcr_edits) ? tx.content.gcr_edits : [])
                .filter(edit => edit?.type === "nonce")
                .map(edit => normalizeAccount((edit as { account: string }).account))
        const byHash = [...eligible].sort((a, b) => (a.hash < b.hash ? -1 : a.hash > b.hash ? 1 : 0))
        const seatAccounts = new Set(byHash.flatMap(nonceAccounts))
        const listed = new Map<string, Set<number>>()
        for (const tx of txs) {
            const nonce = tx.content?.nonce
            if (isSeat(tx) || !Number.isSafeInteger(nonce)) continue
            for (const account of nonceAccounts(tx)) {
                if (!seatAccounts.has(account)) continue
                let nonces = listed.get(account)
                if (!nonces) listed.set(account, (nonces = new Set()))
                nonces.add(nonce)
            }
        }
        // The lowest-hash eligible seat tx at each account and nonce.
        const seatAt = new Map<string, T>()
        for (const tx of byHash) {
            for (const account of nonceAccounts(tx)) {
                const key = `${account}:${tx.content?.nonce}`
                if (!seatAt.has(key)) seatAt.set(key, tx)
            }
        }
        const { default: GCR } = await import("./gcr/gcr")
        const confirmed = seatAccounts.size > 0 ? await GCR.getAccountNonces([...seatAccounts]) : {}
        // Adds `tx` and the seat txs before it to `need`; false when a nonce has no tx.
        const withPredecessors = (tx: T, need: Set<T>): boolean => {
            if (need.has(tx)) return true
            need.add(tx)
            const nonce = tx.content?.nonce
            return nonceAccounts(tx).every(account => {
                const base = confirmed[account] ?? 0
                if (!Number.isSafeInteger(nonce) || nonce <= base) return false
                const others = listed.get(account)
                if (nonce - base - 1 > (others?.size ?? 0) + byHash.length) return false
                for (let next = base + 1; next < nonce; next++) {
                    if (others?.has(next)) continue
                    const before = seatAt.get(`${account}:${next}`)
                    if (!before || !withPredecessors(before, need)) return false
                }
                return true
            })
        }
        // The accounts a seat tx is charged to: its sender and the accounts it bumps.
        const sendersOf = (tx: T): string[] => {
            const from = tx.content?.from
            return [...new Set([...nonceAccounts(tx), ...(typeof from === "string" ? [normalizeAccount(from)] : [])])]
        }
        const perSender = new Map<string, number>()
        for (const tx of byHash) {
            if (chosen.size >= SEAT_TXS_JUDGED_PER_BATCH) break
            if (chosen.has(tx.hash)) continue
            const need = new Set<T>()
            if (!withPredecessors(tx, need)) continue
            const added = [...need].filter(t => !chosen.has(t.hash))
            if (chosen.size + added.length > SEAT_TXS_JUDGED_PER_BATCH) continue
            const adding = new Map<string, number>()
            for (const t of added) {
                for (const sender of sendersOf(t)) adding.set(sender, (adding.get(sender) ?? 0) + 1)
            }
            if ([...adding].some(([sender, n]) => (perSender.get(sender) ?? 0) + n > SEAT_TXS_PER_SENDER_PER_BLOCK)) {
                continue
            }
            for (const [sender, n] of adding) perSender.set(sender, (perSender.get(sender) ?? 0) + n)
            for (const t of added) chosen.add(t.hash)
        }
        return chosen
    }

    /**
     * The staking txs of `txs`, the list the secretary released for block
     * `height`, that this member does not forge, each with the reason. When
     * `nftValidatorGating` holds for block `height`, the block applied on tip
     * `height - 1` (nftGatingActive), each one it has not admitted itself,
     * and that is not of its locked block at `height`, is judged fresh as a
     * merge judges it; only a success takes it. No vote binds the list yet,
     * so one that cannot be judged now is refused, as a merge leaves it out.
     */
    public static async releasedSeatRefusals(
        txs: Transaction[],
        height: number,
    ): Promise<Map<string, string>> {
        const refused = new Map<string, string>()
        if (!nftGatingActive(height - 1)) return refused
        const { isStakingTxType } = await import("src/features/staking/types")
        const locked = this.lockedHashes(height)
        const seats = txs.filter(
            tx =>
                isStakingTxType(tx.content?.type ?? "") &&
                !locked.has(tx.hash) &&
                !seatAdmittedHere(tx.hash),
        )
        if (seats.length === 0) return refused
        const holderActive = seatHolderChallengeActive(height - 1)
        const verdicts = await this.judgeSeatTransactions(
            seats,
            recordSeatVerdict,
            "list",
            false,
            holderActive || seatHolderChallengeAtTip() ? holderActive : undefined,
        )
        seats.forEach((tx, i) => {
            const verdict = verdicts[i]
            if (verdict === null) {
                refused.set(tx.hash, `over ${SEAT_TXS_JUDGED_PER_BATCH} seat transactions to judge`)
            } else if (!verdict.success) {
                refused.set(tx.hash, verdict.message)
            }
        })
        return refused
    }

    /**
     * Staking verdicts (fresh except on the intake lane) on the SEAT_TXS_JUDGED_PER_BATCH seat txs with
     * the lowest hashes, each unanswered after SEAT_JUDGE_TIMEOUT_MS; null
     * for the rest, which are not judged this round. By hash rather than by
     * position: members receive the same txs in different orders, and must
     * judge the same ones to keep the same pool.
     */
    private static async judgeSeatTransactions(
        seats: Transaction[],
        record: (hash: string, verdict: StakingTxResult) => void = recordSeatVerdict,
        lane: SolanaReadLane = "intake",
        parallel = false,
        seatHolderChallenge?: boolean,
    ): Promise<Array<StakingTxResult | null>> {
        const { handleStakingTx } = await import(
            "src/libs/network/routines/transactions/handleStakingTx"
        )
        const judged = new Set(
            seats
                .map(tx => tx.hash)
                .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
                .slice(0, SEAT_TXS_JUDGED_PER_BATCH),
        )
        return Promise.all(
            seats.map(tx => {
                if (!judged.has(tx.hash)) return null
                let timer: ReturnType<typeof setTimeout> | undefined
                const late = new Promise<StakingTxResult>(resolve => {
                    timer = setTimeout(
                        () =>
                            resolve({
                                success: false,
                                unreachable: true,
                                message: `no staking verdict within ${SEAT_JUDGE_TIMEOUT_MS}ms`,
                            }),
                        SEAT_JUDGE_TIMEOUT_MS,
                    )
                })
                const readOptions = {
                    fresh: lane !== "intake",
                    lane,
                    ...(parallel ? { parallel: true } : {}),
                    // A released list is judged at its own height, not at the tip
                    ...(seatHolderChallenge === undefined ? {} : { seatHolderChallenge }),
                }
                return Promise.race([handleStakingTx(tx, readOptions), late])
                    .then(verdict => {
                        record(tx.hash, verdict)
                        return verdict
                    })
                    .finally(() => clearTimeout(timer))
            }),
        )
    }

    /**
     * Holds the senders of merged-in `txs` to the per-sender cap (see
     * chooseSenderOverflow), evicting the held txs that no longer fit, and
     * returns the txs still to insert. Runs under the pool lock.
     */
    private static async enforceSenderCap(txs: Transaction[]) {
        const incoming = new Map<string, SenderSlot>()
        for (const tx of txs) {
            const from = tx.content?.from
            if (typeof from !== "string") continue
            incoming.set(tx.hash, {
                hash: tx.hash,
                sender: from.toLowerCase(),
                nonce: tx.content.nonce,
            })
        }
        const slots = [...incoming.values()]
        // A `genesis` row the pending block does not take (see getMempool)
        // is not counted, so the sender ranks here as on a member without it.
        const leftOut = genesisBoundFor(pendingHeight())
        const held = (
            await this.listPendingBySenders([
                ...new Set(slots.map(slot => slot.sender)),
            ])
        ).filter(slot => !(leftOut && slot.type === "genesis"))
        // The node's own relay txs past the cap stay queued, as do the txs
        // of a locked block and of the running round's lists; the round's
        // own judgement leaves them out (see holdSendersToCap).
        const keep = await this.capExempt(pendingHeight(), held, txs)
        for (const slot of held) {
            if (isOwnRelay(slot.sender, slot.type)) keep.add(slot.hash)
        }
        // A held tx can arrive again (inserted by an overlapping exchange,
        // or held past lastBlockRef where the hash check does not look). It
        // is ranked once, as incoming; if it does not fit, its row leaves.
        const { refuse, evict } = chooseSenderOverflow(
            held.filter(slot => !incoming.has(slot.hash)),
            slots,
            getMempoolLimits().maxPerSender,
            keep,
        )
        for (const slot of held) {
            if (refuse.has(slot.hash) && !keep.has(slot.hash)) evict.push(slot.hash)
        }
        if (refuse.size > 0 || evict.length > 0) {
            log.warning(
                `[Mempool.receive] Sender cap: refusing ${refuse.size} merged tx(s), evicting ${evict.length} held tx(s)`,
            )
        }
        const evicted = await this.removeTransactionsByHashes(evict)
        evicted.forEach(() => countMempoolRejection("evicted"))
        recordDropped(evicted, "evicted_sender_cap")
        refuse.forEach(() => countMempoolRejection("sender_limit"))
        return { kept: txs.filter(tx => !refuse.has(tx.hash)), changed: !!(evicted.length || refuse.size) }
    }

    /**
     * Holds every sender in the pool to the per-sender cap by the merge's
     * rule (see chooseSenderOverflow), evicting what does not fit, and
     * returns the evicted hashes. The node's own txs skip the cap at
     * admission and the merge caps only the senders it receives txs from,
     * so without this a member keeps more of one sender than its peers do
     * and forges a different block from the same txs. Runs under the pool
     * lock.
     *
     * Two kinds stay queued past the cap instead: the node's own relay txs,
     * which the aggregator cannot create again, and the txs of the block
     * our lock binds at `height`. The round still leaves them out of what
     * it exchanges and forges from (holdSendersToCap), as every peer does.
     * The txs of a running round's lists stay as well (see keptHashes).
     * What capExempt names under identityQuorum stays too, and is offered.
     */
    public static async capPoolSenders(
        height: number = pendingHeight(),
    ): Promise<string[]> {
        const limit = getMempoolLimits().maxPerSender
        const rows = await this.repo.query(
            `SELECT "hash", LOWER("content"->>'from') AS sender, "content"->>'nonce' AS nonce, "content"->>'type' AS type FROM "mempooltx" WHERE LOWER("content"->>'from') IN (SELECT LOWER("content"->>'from') FROM "mempooltx" GROUP BY 1 HAVING COUNT(*) > $1)`,
            [limit],
        )
        const keep = await this.capExempt(height, rows)
        const slots: SenderSlot[] = rows.map(
            (row: SenderSlot & { type?: unknown }) => {
                if (isOwnRelay(row.sender, row.type)) keep.add(row.hash)
                return { hash: row.hash, sender: row.sender, nonce: row.nonce }
            },
        )
        const { refuse } = chooseSenderOverflow([], slots, limit, keep)
        if (refuse.size === 0) return []
        const evict = [...refuse]
        log.warning(
            `[Mempool.capPoolSenders] Sender cap: evicting ${evict.length} held tx(s)`,
        )
        const evicted = await this.removeTransactionsByHashes(evict)
        evicted.forEach(() => countMempoolRejection("evicted"))
        recordDropped(evicted, "evicted_sender_cap")
        return evict
    }

    private static async checkNonce(
        tx: Transaction, confirmed: number, pending: number[], head: number,
        repo: Repository<MempoolTx>, batchBytes?: number, beforePoolRead?: () => Promise<void>,
    ) {
        const nonce = tx.content.nonce
        const error = this.nonceAdmissionRefusal(nonce, confirmed, pending)
        if (error) return { error, bytes: 0 }
        const next = executableChainEnd(confirmed, pending) + 1
        const current = this.currentReference(tx, head)
        if (current && nonce <= next) return { error: null, bytes: 0 }
        if (tx.content.type === "validatorChallenge") {
            return { bytes: 0, error: current
                ? `A challenge must take its sender's next nonce (${next}), not ${nonce}`
                : "Challenge reference is outside the current window" }
        }
        const bytes = txStoredBytes(batchBytes === undefined ? tx : mergeRowValues(tx) as Transaction)
        await beforePoolRead?.()
        const refusal = gappedSenderRefusal(nonce, confirmed, pending) ??
            await this.gapped.refusal((batchBytes ?? 0) + bytes, hashes => this.pooledHashes(repo, hashes))
        return { error: refusal, bytes }
    }

    /** Apply the same nonce window and waiting limits as single intake, under the pool lock. */
    private static async mergeNonces(txs: Transaction[], head: number, waiting: Map<string, number>) {
        const targets = new Map<string, string>()
        for (const tx of txs) {
            if (!expectsNonceEdit(tx)) continue
            const { nonceAccount } = this.nonceTarget(tx, head + 1)
            targets.set(tx.hash, nonceAccount ?? "")
        }
        if (!targets.size) return txs
        const keys = [...new Set(targets.values())]
        const accounts = await this.repo.manager.getRepository(GCRMain).find({
            where: { pubkey: In(keys) },
            select: ["pubkey", "nonce"],
        })
        const confirmed = new Map(accounts.map(row => [row.pubkey, row.nonce]))
        const pooled = new Set<string>()
        const pending = await this.pendingByAccount(this.repo, keys, head, undefined, pooled)
        const gap = (tx: Transaction) => {
            const key = targets.get(tx.hash)
            return key === undefined ? 0 : tx.content.nonce - (confirmed.get(key) ?? 0) - 1
        }
        const kept: Transaction[] = []
        let bytes = 0
        // Process predecessors first. Only rows retained here can complete a chain.
        const ordered = [...txs].sort((a, b) =>
            gap(a) - gap(b) || (a.hash < b.hash ? -1 : a.hash > b.hash ? 1 : 0),
        )
        for (const tx of ordered) {
            const key = targets.get(tx.hash)
            if (key !== undefined && !pooled.has(tx.hash)) {
                const nonce = tx.content.nonce
                if (!key) continue
                const sender = key.toLowerCase()
                const prior = pending.get(sender) ?? []
                const decision = await this.checkNonce(tx, confirmed.get(key) ?? 0, prior, head, this.repo, bytes)
                if (decision.error) continue
                if (decision.bytes) {
                    waiting.set(tx.hash, decision.bytes)
                    bytes += decision.bytes
                }
                if (this.currentReference(tx, head)) {
                    prior.push(nonce)
                    pending.set(sender, prior)
                }
            }
            kept.push(tx)
        }
        return kept
    }

    private static async withinMergeCeiling(
        txs: Transaction[],
    ): Promise<Transaction[]> {
        let bytes = (await this.getUsage()).bytes
        const kept: Transaction[] = []
        for (const tx of txs) {
            bytes += txStoredBytes(mergeRowValues(tx) as Transaction)
            if (bytes > MERGE_POOL_CEILING_BYTES) break
            kept.push(tx)
        }
        if (kept.length < txs.length) {
            log.warning(
                `[Mempool.receive] Pool at its merge ceiling: ${txs.length - kept.length} merged tx(s) not added`,
            )
        }
        return kept
    }

    /** Hashes a member's merge request is checking and storing right now. */
    private static merging = new Set<string>()

    public static async receive(
        incoming: Transaction[],
        returnDiff = true,
        options: ReceiveOptions = {},
    ) {
        if (options.mergePeer === undefined || options.rebuild === true || options.lockedCandidate === true) {
            return this.receiveNow(incoming, returnDiff, options)
        }
        // Members send the same txs within the same second: the first
        // request to carry a hash checks and stores it, the others skip it.
        const mine = new Set<string>()
        const busy = new Set<string>()
        for (const tx of incoming) {
            const hash = tx?.hash
            if (typeof hash !== "string" || hash.length === 0) continue
            if (mine.has(hash)) continue
            if (this.merging.has(hash)) {
                busy.add(hash)
            } else {
                this.merging.add(hash)
                mine.add(hash)
            }
        }
        try {
            return await this.receiveNow(incoming, returnDiff, options, busy)
        } finally {
            for (const hash of mine) this.merging.delete(hash)
        }
    }

    private static async receiveNow(
        incoming: Transaction[],
        returnDiff: boolean,
        options: ReceiveOptions,
        busy?: Set<string>,
    ) {
        const capped = blockCapsActiveForPendingBlock()
        if (incoming.length === 0) {
            // Nothing to merge, but a member with an empty pool, or one
            // asking for the next page of ours, still gets our pool back.
            if (!returnDiff) return { success: true, mempool: [] }
            const blockNumber = SecretaryManager.lastBlockRef
            const pool = await this.getMempool(blockNumber)
            // Under blockCaps a block leaves txs pooled for later ones, and
            // their rows keep the block number they entered with: the round's
            // pool is every row through this block, as the merge reads it.
            return {
                success: true,
                mempool: capped
                    ? holdSendersToCap(
                          pool.filter(tx => tx.blockNumber <= blockNumber),
                      )
                    : pool.filter(tx => tx.blockNumber === blockNumber),
            }
        }

        // One copy of each hash: a later copy is work for nothing, and for an
        // identity tx a full proof check. Entries without a non-empty string
        // hash are refused here without stringifying the value.
        const seenHashes = new Set<string>()
        const uniqueIncoming: Transaction[] = []
        for (const tx of incoming) {
            const hash = tx?.hash
            if (typeof hash !== "string" || hash.length === 0) {
                log.error(
                    `[Mempool.receive] Rejecting tx (${hash === "" ? "empty" : typeof hash} hash): missing transaction hash`,
                )
                continue
            }
            if (seenHashes.has(hash)) continue
            seenHashes.add(hash)
            uniqueIncoming.push(tx)
        }
        incoming = uniqueIncoming

        // Under identityQuorum a member's request vouches for the identity
        // txs it carries, whether this node holds, pools or refuses them.
        // Judged at the round the request names, which can be one past the
        // block this node prepares.
        const offeredBy =
            typeof options.from === "string" &&
            options.from !== "" &&
            typeof options.round === "number" &&
            identityQuorumActive(options.round)
                ? options.from
                : null
        if (offeredBy !== null) noteOffers(options.round, offeredBy, incoming)
        // Under the fork no path takes an identity tx whose copy is over the
        // size limit (see identitySizeRefusal): merges, rebuilt blocks,
        // released lists and quorum vouches alike, so no member stores one
        // that its own intake would refuse. Judged where the vouch is: at the
        // round the request names when that is one past the block this node
        // prepares, else at that block.
        const pending = pendingHeight()
        const sizeBar = identityQuorumActive(
            options.round === pending + 1 ? pending + 1 : pending,
        )

        // INFO: Transactions not to send back back
        const noSendBackTxs = new Map<string, string>()

        const blockNumber = SecretaryManager.lastBlockRef
        const existingHashes = await this.getMempoolHashMap(blockNumber)

        // Drop gossiped txs whose reference block has aged out of the deep
        // window (5x the room of the head) before they reach validation.
        // Expired-but-recent txs — outside the inclusion window that
        // isReferenceBlockAllowed enforces on the endpoint admission path,
        // but inside the deep window — are admitted so consensus can
        // include them in a block as failed.
        const lastBlock = await Chain.getLastBlockNumber()

        // The merge holds what admission would have let in, whatever a peer
        // sends: an unstorable string the block re-check does not look for,
        // in the json body, still reaches the rows the edits write. Checked
        // first, since the chain lookup below queries by the hash.
        const unseenCandidates = incoming.filter(tx => {
            if (existingHashes[tx.hash] || busy?.has(tx.hash)) return false
            // One peer's tx that a check throws on is refused alone; it must
            // not end the merge of every other tx with it.
            let unstorable: string | null
            try {
                unstorable =
                    this.permanentRefusal(tx) ?? (sizeBar ? identitySizeRefusal(tx) : null)
            } catch (error) {
                unstorable = `its checks failed: ${error instanceof Error ? error.name : "error"}`
            }
            if (unstorable !== null) {
                log.error(
                    `[Mempool.receive] Rejecting tx ${String(tx?.hash).slice(0, 80)}: ${unstorable}`,
                )
                return false
            }
            return true
        })
        const onChain =
            unseenCandidates.length > 0
                ? await Chain.getExistingTransactionHashes(
                      unseenCandidates.map(tx => tx.hash),
                  )
                : new Set<string>()

        const unseenTransactions = unseenCandidates.filter(tx => {
            // blockNumber is unsigned and copied into an integer column as
            // the peer sent it: one Postgres refuses fails the insert of
            // every tx merged with it (the stored row takes this node's round,
            // see the insert). The reference block is the signed one; the
            // peer's own value beside the tx is replaced by it.
            const peerColumns = tx as unknown as { blockNumber?: unknown; reference_block?: unknown }
            const signedReference = signedReferenceBlock(tx)
            if (!isInt4(peerColumns.blockNumber) || signedReference === null) {
                log.error(
                    `[Mempool.receive] Rejecting tx ${tx.hash}: blockNumber is not an integer or the content has no valid reference_block`,
                )
                return false
            }
            peerColumns.reference_block = signedReference
            if (onChain.has(tx.hash)) {
                log.error(
                    `[Mempool.receive] Rejecting tx ${tx.hash}: already recorded on chain`,
                )
                return false
            }
            if (!isWithinPoolWindow(signedReference, lastBlock)) {
                log.error(
                    `[Mempool.receive] Rejecting tx ${tx.hash}: reference block ` +
                        `${signedReference} outside the allowed window at block ${lastBlock}`,
                )
                return false
            }
            return true
        })

        log.only(
            "[Mempool.receive] Unseen transcations: " +
                JSON.stringify(
                    unseenTransactions.map(tx => tx.hash),
                    null,
                    2,
                ),
        )
        log.only(
            `[Mempool.receive] Unseen transactions: ${unseenTransactions.length}`,
        )

        // A peer's merge (its request, or its reply to ours) chooses how many
        // txs we verify. Those with no fee debit cost it nothing, so only
        // MERGE_FEE_FREE_TXS_MAX of them are verified per call; the rest wait
        // for a later exchange. They are verified on the merge lane, which
        // leaves the worker consensus signs and verifies on to it.
        const peerSupplied =
            options.mergePeer !== undefined || options.replySources !== undefined
        const verifyLane: PoolLane = peerSupplied ? "merge" : "consensus"
        // Only where the block is forged from the secretary's released list,
        // as the merge ceiling: without it each member forges its own pool,
        // so a cut would split the committee.
        if (
            peerSupplied &&
            options.rebuild !== true &&
            releasedTxSetActive((getSharedState.lastBlockNumber ?? 0) + 1)
        ) {
            const kept = this.withinFeeFreeMergeCap(
                unseenTransactions,
                getSharedState.lastBlockNumber ?? 0,
            )
            unseenTransactions.length = 0
            unseenTransactions.push(...kept)
        }

        // A peer's txs whose payer cannot fund them are refused before their
        // signatures are checked, with the payers' balances read in batches.
        const precheckTip = getSharedState.lastBlockNumber ?? 0
        if (
            peerSupplied &&
            options.rebuild !== true &&
            options.lockedCandidate !== true &&
            unseenTransactions.length > 0 &&
            isForkActive("mempoolBalanceCheck", precheckTip)
        ) {
            const { kept, refused } = await this.fundedBeforeVerification(unseenTransactions, precheckTip)
            this.logRefusals(refused)
            unseenTransactions.length = 0
            unseenTransactions.push(...kept)
        }

        if (unseenTransactions.length === 0) {
            if (!returnDiff) return { success: true, mempool: [] }
            const pool = await this.getMempool(blockNumber)
            const finalPool = capped
                ? holdSendersToCap(pool.filter(tx => tx.blockNumber <= blockNumber))
                : pool
            const final = finalPool.filter(
                tx =>
                    tx.blockNumber <= blockNumber &&
                    !seenHashes.has(tx.hash),
            )

            return {
                success: true,
                mempool: final,
            }
        }

        const now = Date.now()
        // Coherence must canonicalize tx amounts the same way the
        // signer/consensus do (audit H1). Compute the osDenomination fork
        // state at the node-local chain tip here and thread it into the
        // validator (the worker has no forkConfig/height). Height from local
        // state — never tx.blockNumber.
        const coherenceIsPostFork = isForkActive(
            "osDenomination",
            getSharedState.lastBlockNumber ?? 0,
        )
        // Same story for the signature preimage: resolved here, where the
        // fork config and the chain tip live, and threaded into the workers.
        // Small-order ed25519 keys and out-of-range S are refused on entry;
        // a block being rebuilt keeps the rule its block is judged by.
        const signatureDomain = {
            ...pendingTxSignatureContext(),
            ed25519SmallOrderRefusal:
                !options.rebuild ||
                isForkActive("ed25519SmallOrderRefusal", (getSharedState.lastBlockNumber ?? 0) + 1),
            canonicalAmounts:
                !options.rebuild ||
                isForkActive("canonicalTxAmounts", (getSharedState.lastBlockNumber ?? 0) + 1),
        }
        // A relay tx is hashed and signed by its producer's rule, which the
        // standard check never accepts. Judged here by the rule block and
        // sync verification apply, every member pools a peer's batch; refused,
        // only its producer forms a block with it and no block is agreed on.
        // Not behind l2psSettlement: what a member pools is no apply rule,
        // and block and Sync verification judge relay txs this way on both
        // sides of the fork, so the old refusal stalled pre-fork batches too.
        // Small-order ed25519 keys and out-of-range S: as for standard txs.
        const standardTxs = unseenTransactions.filter(tx => !isSystemRelayTx(tx))
        // Every caller is consensus work (a member's merge, a rebuild, a
        // released list): outside requests fill only the general lane.
        const standardResults = await TxValidatorPool.getInstance().validate(
            standardTxs,
            coherenceIsPostFork,
            signatureDomain,
            verifyLane,
        )
        const verdictByTx = new Map<Transaction, TxValidationResult>()
        standardTxs.forEach((tx, i) => verdictByTx.set(tx, standardResults[i]))
        // The main thread checks the original row and serializes each relay to JSON.
        // The worker parses it and verifies the content hash and signature.
        const relayVerdicts = await Promise.all(
            unseenTransactions
                .filter(isSystemRelayTx)
                .map(async tx => [
                    tx,
                    await verifyRelayTxInPool(
                        tx,
                        signatureDomain.ed25519SmallOrderRefusal,
                        verifyLane,
                    ),
                ] as const),
        )
        for (const [tx, verdict] of relayVerdicts) verdictByTx.set(tx, verdict)
        const results = unseenTransactions.map(tx => verdictByTx.get(tx)!)
        const end = Date.now()
        log.only(
            `[Mempool.receive] TxValidatorPool.validate() took ${end - now}ms for ${unseenTransactions.length} transactions`,
        )

        const validTransactions: Transaction[] = []
        for (let i = 0; i < unseenTransactions.length; i++) {
            const r = results[i]
            if (!r.valid) {
                const status = r.undecided ? "Skipped" : "Invalid"
                log.error(`[Mempool.receive] ${status} tx ${r.hash}: ${r.reason}`)
                continue
            }
            validTransactions.push(unseenTransactions[i])
        }

        // The worker pool checks coherence and signature only, not that the
        // attached gcr_edits are what the signed body implies. A self-signed
        // tx carrying a forged edit passes both and would enter the mempool
        // and be gossiped shard-wide, and handleGCR applies the edits of any
        // type as written. So the edits are re-derived here on the main
        // thread (the worker deliberately avoids the SDK encryption index)
        // and a tx whose edits differ is dropped.
        //
        // At ingress a gossiped tx is byte-identical to what the sender
        // signed: fee edits are derived at apply, so neither side of the
        // comparison carries them.
        // A peer's merge checks the proofs of each sender's first settlement batches by rank, not arrival order (mergeUncheckedBatches).
        const { lockedCandidate, listChecks, mergePeer } = options
        const reads = admissionReads({ lockedCandidate: lockedCandidate === true, listChecks, merge: !options.rebuild, mergePeer })
        {
            const editVerifiedTransactions: Transaction[] = []
            // The tip and the validator set are read once for the merge. A
            // failed read fails the merge rather than drop transactions the
            // peers keep.
            await loadAdmissionReads(validTransactions, reads)
            for (const tx of validTransactions) {
                // Relay integrity and signature checks ran in workers. Settlement
                // proof verification remains on the main thread at admission.
                const edits = await verifyAdmissionEdits(tx, reads)
                if (!edits.ok) {
                    log.error(
                        `[Mempool.receive] Rejecting tx ${tx.hash}: ${edits.reason}`,
                    )
                    continue
                }
                editVerifiedTransactions.push(tx)
                reads.acceptedBatch?.(tx)
            }
            validTransactions.length = 0
            validTransactions.push(...editVerifiedTransactions)
        }

        if (lockedCandidate !== true) {
            const tlsnTip = getSharedState.lastBlockNumber ?? 0
            const kept = validTransactions.filter(tx => {
                const refusal = safeTlsnArgumentsRefusal(tx, tlsnTip)
                if (refusal !== null) log.error(`[Mempool.receive] Rejecting tx ${tx.hash}: ${refusal}`)
                return refusal === null
            })
            validTransactions.length = 0
            validTransactions.push(...kept)

            let tlsnStores = tlsnVerifiedAtTip() ? orderTlsnMergeStores(validTransactions.filter(isTlsnStore), tlsnTip + 1) : []
            if (tlsnStores.length > 0) {
                const rejectedStores = new Set<string>()
                if (options.rebuild !== true && isForkActive("mempoolBalanceCheck", tlsnTip)) {
                    const balances = new Map<string, bigint>(), committed = new Map<string, bigint>()
                    const storeHashes = new Set(tlsnStores.map(tx => tx.hash))
                    await this.seedPooledDebits(tlsnStores, tlsnTip, committed, storeHashes)
                    const funded: Transaction[] = []
                    for (const tx of tlsnStores) {
                        const refusal = await this.feePayerBalanceRefusal(tx, tlsnTip, balances, committed, storeHashes)
                        if (refusal !== null) { log.error(`[Mempool.receive] Rejecting tx ${tx.hash}: ${refusal}`); rejectedStores.add(tx.hash) }
                        else funded.push(tx)
                    }
                    tlsnStores = funded
                }
                const freshBudget = (options.rebuild === true ? options.tlsnListChecks : undefined) ?? { remaining: TLSN_PRESENTATION_CHECKS_PER_BLOCK }
                const sourceRefused = new Map<string, { remaining: number }>()
                const tipTime: { value?: number } = {}
                for (const tx of tlsnStores) {
                    const source = mergePeer === undefined ? options.replySources?.get(tx.hash)?.toLowerCase().replace(/^0x/, "") : undefined
                    let replySourceBudget = source ? sourceRefused.get(source) : undefined
                    if (source && !replySourceBudget) { replySourceBudget = { remaining: TLSN_MERGE_REPLY_SOURCE_REFUSED_LIMIT }; sourceRefused.set(source, replySourceBudget) }
                    const before = freshBudget.remaining
                    const refusal = await tlsnMergeRefusal(tx, {
                        lockedCandidate: false, rebuild: options.rebuild === true, mergePeer, freshBudget, replySourceBudget, tipTime,
                    })
                    if (refusal !== null) { log.error(`[Mempool.receive] Rejecting tx ${tx.hash}: ${refusal}`); rejectedStores.add(tx.hash) }
                    if (freshBudget.remaining < before) await new Promise<void>(resolve => setImmediate(resolve))
                }
                if (rejectedStores.size > 0) {
                    const remaining = validTransactions.filter(tx => !rejectedStores.has(tx.hash))
                    validTransactions.length = 0
                    validTransactions.push(...remaining)
                }
            }
        }

        // Staking policy is judged again here by every node that merges the
        // tx, not only by the RPC node that admitted it, so a seat needs a
        // voting quorum to agree the NFT proof holds. A tx no Solana
        // endpoint could answer for is left out and comes back at the next
        // merge; one a healthy endpoint rejected is dropped. Solana is read
        // fresh here, past the admission caches, so members do not split on
        // an outage or a refusal one of them saw earlier. Only under
        // nftValidatorGating: before it the staking policy reads the chain
        // alone, which the block's apply already judges. Not for the txs of
        // a block being rebuilt or of our locked block: the committee voted
        // that block with them, and a verdict that changed since would leave
        // it unbuildable at that height. A released list is not voted yet:
        // its staking txs are judged where it is forged
        // (releasedSeatRefusals).
        if (nftGatingAtTip() && !options.rebuild) {
            const { isStakingTxType } = await import("src/features/staking/types")
            const locked = this.lockedHashes()
            const seats = validTransactions.filter(
                tx => isStakingTxType(tx.content?.type ?? "") && !locked.has(tx.hash),
            )
            // Solana is asked for every judged seat tx at once, so a batch of
            // unanswerable proofs costs one timeout, not one per tx.
            const seatVerdicts = await this.judgeSeatTransactions(seats, recordSeatVerdict, "pool")
            const verdictOf = new Map(seats.map((tx, i) => [tx, seatVerdicts[i]]))
            const policyVerified: Transaction[] = []
            validTransactions.forEach(tx => {
                if (!verdictOf.has(tx)) {
                    policyVerified.push(tx)
                    return
                }
                const verdict = verdictOf.get(tx)
                if (verdict === null || verdict === undefined) {
                    log.warning(
                        `[Mempool.receive] Leaving out tx ${tx.hash} for now: over ${SEAT_TXS_JUDGED_PER_BATCH} seat transactions in one batch`,
                    )
                } else if (verdict.success) {
                    policyVerified.push(tx)
                } else if (verdict.unreachable) {
                    log.warning(
                        `[Mempool.receive] Leaving out tx ${tx.hash} for now: ${verdict.message}`,
                    )
                } else {
                    log.error(
                        `[Mempool.receive] Rejecting tx ${tx.hash}: ${verdict.message}`,
                    )
                }
            })
            validTransactions.length = 0
            validTransactions.push(...policyVerified)
        }

        // Proofs are checked concurrently so that provider latency is paid
        // once per merge rather than once per identity transaction. Txs a
        // quorum of the committee vouched for (identityQuorum) are not
        // judged again here.
        if (!options.vouched) {
            const mode = !capped ? "ingest" : options.rebuild === true ? "rebuild" : "merge"
            // A merge sender's full proof checks come out of its budget; a tx
            // over it is left for a later round, not refused
            const judged = validTransactions.filter(tx => {
                const source = options.mergePeer ?? options.replySources?.get(tx.hash)
                if (
                    source === undefined ||
                    !runsFullIdentityProof(tx, mode) ||
                    takeIdentityProofCheck(source)
                ) {
                    return true
                }
                log.warning(
                    `[Mempool.receive] Leaving out tx ${tx.hash} for now: over the identity proof budget of ${source}`,
                )
                // Its vouch is counted (noteOffers): kept aside like a refused
                // one, so the round can still take it if a quorum vouches
                if (offeredBy !== null) keepSpare(options.round, offeredBy, tx)
                return false
            })
            const budgets = options.rebuild ? null : createMainThreadXmBudgets()
            const started: Array<ReturnType<typeof checkIdentityAdmission>> = []
            let identityCount = 0
            for (const tx of judged) {
                if (tx.content?.type === "identity") {
                    if (identityCount > 0 && identityCount % 64 === 0) {
                        await new Promise(resolve => setImmediate(resolve))
                    }
                    identityCount++
                }
                const check = () => checkIdentityAdmission(tx, IDENTITY_ADMISSION_TIMEOUT_MS, mode)
                const source = options.mergePeer ?? options.replySources?.get(tx.hash)
                started.push(
                    budgets
                        ? budgets.run(source, check, performance.now() + IDENTITY_ADMISSION_TIMEOUT_MS)
                        : withRebuildXmChecks(check),
                )
            }
            const verdicts = await Promise.all(started)
            const proofChecked: Transaction[] = []
            verdicts.forEach((verdict, i) => {
                const tx = judged[i]
                if (verdict.ok === false) {
                    log.error(
                        `[Mempool.receive] Rejecting tx ${tx.hash}: ${verdict.reason}`,
                    )
                    // Kept aside: the round takes it if a quorum vouches.
                    if (offeredBy !== null) {
                        keepSpare(options.round, offeredBy, tx)
                    }
                    if (options.rebuild && options.held && proofJudgedAtAdmissionOnly(tx)) {
                        // Pending, as its row would be stored.
                        tx.status = TRANSACTION_STATUS.PENDING
                        options.held.set(tx.hash, tx)
                    }
                    return
                }
                proofChecked.push(tx)
            })
            validTransactions.length = 0
            validTransactions.push(...proofChecked)
        }

        log.only(
            `[Mempool.receive] Valid transactions: ${validTransactions.length}`,
        )

        // The merge is not subject to the pool caps or the tx lifetime:
        // every committee member must end it holding the same pool, and a
        // cap or a clock applied per node would have each one drop
        // different txs. Callers bound the batch size. Under blockCaps the
        // per-sender cap does apply, by a rule that depends only on the txs
        // seen (see chooseSenderOverflow), so members still converge. The
        // cap's read and the insert run under the pool lock: overlapping
        // exchanges must see each other's txs, or each admits up to the cap
        // and the sender ends over it on this member alone.
        // Under mempoolBalanceCheck, merge intake requires each transaction's
        // fee payer to hold its signed debit plus its apply-time fee at the
        // live tip, on top of what its pooled transactions and those admitted
        // earlier in the batch debit it. Judged under the pool lock with the
        // insert, so a gossiped or concurrently merged transaction of the same
        // payer is seen. Skipped on rebuilds (fetching a released list or
        // rebuilding a locked candidate). A failed read throws StateReadError
        // and fails the merge rather than drop transactions the peers keep.
        const balanceTip = getSharedState.lastBlockNumber ?? 0
        const judgeBalances =
            options.rebuild !== true &&
            lockedCandidate !== true &&
            isForkActive("mempoolBalanceCheck", balanceTip)
        // Whatever peers send in a round, as request or reply, adds rows only
        // up to the ceiling; a rebuild restores a block's own txs. Judged
        // under the pool lock with the insert, so concurrent merges cannot
        // each spend the same room. Only where the block is forged from the
        // secretary's released list: members whose pools the ceiling cut
        // differently still forge one list, fetching what they lack as a
        // rebuild. Without it each forges its own pool, so a cut would split
        // the committee.
        const heldToCeiling =
            options.rebuild !== true &&
            releasedTxSetActive((getSharedState.lastBlockNumber ?? 0) + 1)
        const store = async () => {
            if (judgeBalances && validTransactions.length > 0) {
                const balances = new Map<string, bigint>()
                const committed = new Map<string, bigint>()
                const batchHashes = new Set(validTransactions.map(tx => tx.hash))
                await this.seedPooledDebits(validTransactions, balanceTip, committed, batchHashes)
                await this.seedPayerBalances(validTransactions, balanceTip, balances)
                const fundedTransactions: Transaction[] = []
                const refused: Array<[string, string]> = []
                for (const tx of validTransactions) {
                    const refusal = await this.feePayerBalanceRefusal(
                        tx,
                        balanceTip,
                        balances,
                        committed,
                        batchHashes,
                    )
                    if (refusal !== null) {
                        refused.push([tx.hash, refusal])
                        continue
                    }
                    fundedTransactions.push(tx)
                }
                this.logRefusals(refused)
                validTransactions.length = 0
                validTransactions.push(...fundedTransactions)
            }
            const waiting = new Map<string, number>()
            const head = getSharedState.lastBlockNumber ?? 0
            if (heldToCeiling && validTransactions.length) {
                const kept = await this.mergeNonces(validTransactions, head, waiting)
                validTransactions.splice(0, validTransactions.length, ...kept)
            }
            if (capped && !options.rebuild && validTransactions.length > 0) {
                const cap = await this.enforceSenderCap(validTransactions)
                // The cap may remove a predecessor from either the batch or the pool.
                if (heldToCeiling && cap.changed) {
                    waiting.clear()
                    cap.kept = await this.mergeNonces(cap.kept, head, waiting)
                }
                validTransactions.length = 0
                validTransactions.push(...cap.kept)
            }

            if (heldToCeiling && validTransactions.length > 0) {
                const kept = await this.withinMergeCeiling(validTransactions)
                if (head !== (getSharedState.lastBlockNumber ?? 0)) throw new Error("Tip changed during merge admission")
                validTransactions.length = 0
                validTransactions.push(...kept)
            }

            for (const tx of validTransactions) {
                noSendBackTxs.set(tx.hash, tx.hash)
                tx.status = TRANSACTION_STATUS.PENDING
            }

            if (validTransactions.length > 0) {
                // The peer's own timestamp, nonce and reference block are
                // unsigned: the row takes the signed ones, which the validator
                // checked Postgres reads, as addTransaction does. The block the
                // row is queued for is unsigned too and is this node's to say,
                // as it is at RPC and gossip intake: the round this merge
                // serves, which the next pool read takes. The upsert below
                // writes it on a row this node already holds as well. The size
                // check measured the signed values.
                const rows = validTransactions.map(tx => ({
                    ...mergeRowValues(tx),
                    reference_block: signedReferenceBlock(tx),
                    blockNumber,
                }))
                try {
                    const { inserted } = await chunkedInsert(
                        this.repo,
                        MempoolTx,
                        rows as any[],
                        {
                            conflictTarget: ["hash"],
                            overwrite: ["blockNumber"],
                        },
                    )
                    for (const tx of validTransactions) {
                        const bytes = waiting.get(tx.hash)
                        if (bytes) this.gapped.note(tx.hash, bytes)
                    }
                    log.only(
                        `[Mempool.receive] Inserted ${inserted}/${validTransactions.length} transactions`,
                    )
                } catch (error) {
                    log.error("[Mempool.receive] Error saving received mempool:")
                    console.error(error)
                }
            }
            // After the insert, so a check of pooled batches that read the pool before it still covers them: tracked until no lock binds them, or the pool unmarked.
            for (const tx of validTransactions) if (options.lockedCandidate && (tx.content?.type as string) === "l2psBatch") this.unprovenLocked.add(tx.hash)
            if (validTransactions.some(tx => (tx.content?.type as string) === "l2psBatch") && !(await reads.state()).settling) this.pooledBatchesChecked = null
        }
        if (capped || judgeBalances || heldToCeiling) await this.lock.runExclusive(store, MERGE_LOCK_PRIORITY)
        else await store()

        if (!returnDiff) {
            return {
                success: true,
                mempool: [],
            }
        }

        // DEBUG: Confirm all inserted transactions are in the mempool

        const finalPool = await this.getMempool(blockNumber)
        log.only("[Mempool.receive] Final pool size: " + finalPool.length)

        // INFO: Redundancy
        // INFO: Return the difference to the caller node
        if (capped) {
            // Every row through this block, as in the empty-request reply,
            // less what the caller sent: a reply is paged, and pages spent on
            // txs it holds would leave out ones it lacks.
            return {
                success: true,
                mempool: holdSendersToCap(
                    finalPool.filter(tx => tx.blockNumber <= blockNumber),
                ).filter(
                    tx =>
                        !noSendBackTxs.has(tx.hash) &&
                        !seenHashes.has(tx.hash),
                ),
            }
        }
        const final = finalPool.filter(
            tx => tx.blockNumber === blockNumber && !noSendBackTxs.has(tx.hash),
        )
        return {
            success: true,
            mempool: final,
        }
    }

    /**
     * Returns the difference between the mempool and the given transaction hashes
     *
     * @param txHashes - Array of transaction hashes
     * @returns Array of transaction hashes that are not in the mempool
     */
    public static async getDifference(txHashes: string[]) {
        const incomingSet = new Set(txHashes)
        const mempool = await this.getMempool(SecretaryManager.lastBlockRef)
        return mempool.filter(tx => !incomingSet.has(tx.hash))
    }

    /**
     * Removes a specific transaction from the mempool by hash
     * @param txHash - Hash of the transaction to remove
     * @returns {Promise<void>}
     */
    static async removeTransaction(txHash: string): Promise<void> {
        try {
            const result = await this.repo.delete({ hash: txHash })

            if (result.affected > 0) {
                log.debug(
                    `[Mempool] Removed transaction ${txHash} (DTR relay success)`,
                )
            } else {
                log.debug(
                    `[Mempool] Transaction ${txHash} not found for removal`,
                )
            }
        } catch (error) {
            log.error(
                `[Mempool] Error removing transaction ${txHash}: ${error}`,
            )
            throw error
        }
    }

    /**
     * Removes old and executed transactions from the mempool.
     *
     * Old: reference_block falls outside the deep window
     * (5x the room of the head). Rows in the expired-but-includable band —
     * outside the inclusion window isReferenceBlockAllowed enforces on
     * inbound RPC, but inside the deep window — are retained so consensus
     * can include them as failed. Under `executedTxsOnly` no block lists
     * them, so they are old as well (`poolCutoffAfter`).
     *
     * Executed: already committed to the chain.
     */
    static async cleanMempool(): Promise<{
        staleRemoved: number
        executedRemoved: number
    }> {
        const lastBlock = await Chain.getLastBlockNumber()
        // Rows the database kept across a restart that the next block does
        // not take.
        await this.dropGenesisRows(lastBlock + 1)

        const all = await this.repo.find({
            select: ["hash", "reference_block"],
        })
        if (all.length === 0) {
            log.debug("[Mempool.cleanMempool] Mempool is empty")
            return { staleRemoved: 0, executedRemoved: 0 }
        }

        const cutoff = poolCutoffAfter(lastBlock)

        const staleHashes: string[] = []
        const survivorHashes: string[] = []
        for (const tx of all) {
            if (tx.reference_block < cutoff) staleHashes.push(tx.hash)
            else survivorHashes.push(tx.hash)
        }

        const existing =
            survivorHashes.length > 0
                ? await Chain.getExistingTransactionHashes(survivorHashes)
                : new Set<string>()
        const executedHashes = survivorHashes.filter(h => existing.has(h))

        log.debug(
            `[Mempool.cleanMempool] Stale (${staleHashes.length}): ${staleHashes.join(", ")}`,
        )
        log.debug(
            `[Mempool.cleanMempool] Executed (${executedHashes.length}): ${executedHashes.join(", ")}`,
        )

        // No mempool lock is held, so rows may change after the read. Stale
        // rows are deleted by the cutoff alone, with no per-hash list: a hash
        // admitted again with a fresh reference block is kept, and a drop is
        // recorded only for the rows the delete returns. Executed rows are
        // deleted by hash, so a tx admitted since the read stays pooled.
        let staleRemoved: string[] = []
        if (staleHashes.length > 0) {
            const res = await this.repo
                .createQueryBuilder()
                .delete()
                .from(MempoolTx)
                .where("\"reference_block\" < :cutoff", { cutoff })
                .returning("\"hash\"")
                .execute()
            staleRemoved = returnedHashes(res.raw)
            recordDropped(staleRemoved, "reference_block_expired", lastBlock)
        }
        let executedRemoved = 0
        if (executedHashes.length > 0) {
            const res = await this.repo.delete({ hash: In(executedHashes) })
            executedRemoved = res.affected ?? 0
        }
        log.debug(
            `[Mempool.cleanMempool] Deleted ${staleRemoved.length} stale and ${executedRemoved} executed txs`,
        )

        await this.lock.runExclusive(() => this.pruneStranded(this.repo, lastBlock))
        return { staleRemoved: staleRemoved.length, executedRemoved }
    }
}
