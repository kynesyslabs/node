import { blockReadBudget, BlockReadBudget } from "./blockReadBudget"
import { Between, In, MoreThan } from "typeorm"
import { READ_PAGE_MAX_BYTES } from "src/utilities/constants"
import { leadingWithinBytes, pageReplyBytes } from "./readPage"
import {
    boundedBlockAttrs,
    boundedValidationData,
} from "src/libs/blockchain/validation/unhashedFields"
import log from "src/utilities/logger"
import Block from "./block"
import Mempool from "./mempool"
import Transaction, { toTransactionsEntity } from "./transaction"
import Datasource from "src/model/datasource"
import { Blocks } from "src/model/entities/Blocks"
import { Transactions } from "src/model/entities/Transactions"
import { IdentityCommitment } from "src/model/entities/GCRv2/IdentityCommitment"
import { getSharedState } from "src/utilities/sharedState"
import { updateMerkleTreeAfterBlock } from "@/features/zk/merkle/updateMerkleTreeAfterBlock"
import { chunkedInsert, getBlocksRepo } from "./chainDb"
import { persistConfirmedTransactionProjection } from "./chainTransactions"
import tallyUpgradeVotes from "./routines/tallyUpgradeVotes"
import applyNetworkUpgrade from "./routines/applyNetworkUpgrade"
import dropPreGovernanceRows from "./routines/dropPreGovernanceRows"
import { loadNetworkParameters } from "./routines/loadNetworkParameters"
import { getStakedSet } from "src/libs/consensus/stakedSet"
import { NetworkUpgrade } from "@/model/entities/NetworkUpgrade"
import { NetworkUpgradeVote } from "@/model/entities/NetworkUpgradeVote"
import {
    isOsDenominationMigrationApplied,
    runOsDenominationMigration,
} from "@/forks/migrations/osDenomination"
import {
    isGasFeeSeparationMigrationApplied,
    runGasFeeSeparationMigration,
} from "@/forks/migrations/gasFeeSeparation"
import { isForkActive } from "@/forks/forkGates"
import { isForkMachineryDisabled } from "@/forks/loadForkConfig"
import { BlockInvalidError } from "@/errors"
import {
    BlockCommitUnknownError,
    CommittedBlockFollowUpError,
} from "./committedBlockError"
import { debugAssertionsEnabled } from "src/libs/debug/nonceTrace"
import { gcrWriteMutex } from "./gcr/gcrWriteMutex"
import type { PendingGCRWrite } from "./gcr/handleGCR"
import type { FindManyOptions } from "typeorm"
import { TRANSACTION_STATUS } from "@/utilities/constants"
import { countIncludedTransactions } from "@/features/metrics/consensusMetrics"
import {
    blockRowRefusal,
    withStorableText,
} from "./validation/postgresStorable"
import {
    pruneValidatorSetSnapshots,
    recordValidatorSetSnapshot,
} from "./finality/validatorSet"
import { withBlockTime } from "./gcr/applyTime"
import { l2psOffAt } from "@/forks/l2psGate"
import { pruneStorageHistory, resetStorageHistory } from "./finality/storageHistory"

export function isGenesis(block: Block): boolean {
    if (block.number === 0) {
        return true
    }
    return false
}

// Size and load the same row in one snapshot, including when the tip moves.
async function readSingleBlock(
    budget: BlockReadBudget,
    where?: { hash: string } | { number: number },
): Promise<Blocks> {
    return getBlocksRepo().manager.transaction("REPEATABLE READ", async manager => {
        const query = manager.getRepository(Blocks).createQueryBuilder("b").limit(1)
        if (where) query.where(where)
        else query.orderBy("b.number", "DESC")
        const row = await query.clone()
            .select("b.id", "id")
            .addSelect("octet_length(b::text)", "bytes")
            .getRawOne()
        if (!row) return null
        budget.take(row.bytes)
        return query.where("b.id = :id", { id: row.id }).getOne()
    })
}

export async function getLastBlock(): Promise<Blocks> {
    const blocks = getBlocksRepo()
    if (!getSharedState.lastBlockNumber) {
        const budget = blockReadBudget.getStore()
        if (budget) return readSingleBlock(budget)
        return await blocks
            .createQueryBuilder("block")
            .orderBy("block.number", "DESC")
            .limit(1)
            .getOne()
    }

    return await getBlockByNumber(getSharedState.lastBlockNumber)
}

/**
 * The highest block row in the database. A block's row and state commit
 * together, but the head this node publishes moves only after the commit's
 * side effects; a reader of committed state compares against this.
 */
export async function getLastStoredBlock(): Promise<Blocks | null> {
    return await getBlocksRepo()
        .createQueryBuilder("block")
        .orderBy("block.number", "DESC")
        .limit(1)
        .getOne()
}

/** Read the durable chain height without loading the block payload. */
export async function getLastStoredBlockNumber(): Promise<number> {
    const block = await getBlocksRepo()
        .createQueryBuilder("block")
        .select("block.number")
        .orderBy("block.number", "DESC")
        .limit(1)
        .getOne()
    return block?.number ?? 0
}

export async function getLastBlockNumber(): Promise<number> {
    if (!getSharedState.lastBlockNumber) {
        const block = await getBlocksRepo()
            .createQueryBuilder("block")
            .select("block.number")
            .orderBy("block.number", "DESC")
            .limit(1)
            .getOne()

        return block ? block.number : 0
    }

    return getSharedState.lastBlockNumber
}

export async function getLastBlockHash() {
    if (!getSharedState.lastBlockHash) {
        const block = await getBlocksRepo()
            .createQueryBuilder("block")
            .select("block.hash")
            .orderBy("block.number", "DESC")
            .limit(1)
            .getOne()

        return block ? block.hash : null
    }

    return getSharedState.lastBlockHash
}

export async function getBlockHash(number: number) {
    const block = await getBlocksRepo().findOne({
        where: { number },
        select: { hash: true },
    })
    return block ? block.hash : null
}

export async function getLastBlockTransactionSet(): Promise<Set<string>> {
    const query = getBlocksRepo()
        .createQueryBuilder("block")
        .select("block.content")

    if (getSharedState.lastBlockNumber) {
        query.where("block.number = :number", {
            number: getSharedState.lastBlockNumber,
        })
    } else {
        query.orderBy("block.number", "DESC").limit(1)
    }

    const block = await query.getOne()
    return new Set(block?.content?.ordered_transactions ?? [])
}

export async function getLastBlockSigners(): Promise<string[]> {
    const lastBlock = await getBlocksRepo().findOne({
        where: { number: getSharedState.lastBlockNumber },
        select: ["validation_data"],
    })

    const sigs = lastBlock?.validation_data?.signatures
    return sigs ? Object.keys(sigs) : []
}

/** The hash, signatures and round of stored block `number`, or null. */
export async function getBlockCertificate(
    number: number,
): Promise<Pick<Blocks, "hash" | "validation_data"> | null> {
    return await getBlocksRepo().findOne({
        where: { number },
        select: ["hash", "validation_data"],
    })
}

/**
 * Adds `signer`'s signature to stored block `number` with hash `hash`, in
 * one statement. False when the block is not stored or already carries it.
 */
export async function addBlockSignature(
    number: number,
    hash: string,
    signer: string,
    signature: string,
): Promise<boolean> {
    forgetRecentBlocks()
    const result = await getBlocksRepo().query(
        `UPDATE blocks
            SET validation_data = jsonb_set(
                validation_data::jsonb,
                ARRAY['signatures', $3::text],
                to_jsonb($4::text),
                true
            )::json
          WHERE number = $1
            AND hash = $2
            AND NOT jsonb_exists(validation_data::jsonb -> 'signatures', $3::text)
          RETURNING id`,
        [number, hash, signer, signature],
    )
    forgetRecentBlocks()
    // The driver answers [rows, count] for a write and rows alone for a read.
    const rows = Array.isArray(result?.[0]) ? result[0] : result
    return Array.isArray(rows) && rows.length > 0
}

export async function getBlocks(
    start: "latest" | number,
    limit: number,
): Promise<Blocks[]> {
    const blocks = getBlocksRepo()
    const calculatedLimit = Math.min(limit, getSharedState.batchSyncBlockLimit)

    // Sizes first, so rows past the page's byte cap are never loaded
    const query = blocks
        .createQueryBuilder("b")
        .select("b.number", "key")
        .addSelect("octet_length(b::text)", "bytes")
        .orderBy("b.number", "DESC")
        .limit(calculatedLimit)
    if (start !== "latest") query.where("b.number <= :start", { start })
    const numbers = leadingWithinBytes(await query.getRawMany(), pageReplyBytes(READ_PAGE_MAX_BYTES))
    if (numbers.length === 0) return []

    const options: FindManyOptions<Blocks> = {
        order: { number: "DESC" },
        where: { number: In(numbers) },
    }
    return await blocks.find(options)
}

/** Blocks `from..to` inclusive, ascending; the caller bounds the range. */
export async function getBlockRange(from: number, to: number): Promise<Blocks[]> {
    return await getBlocksRepo().find({
        where: { number: Between(from, to) },
        order: { number: "ASC" },
    })
}

/** How many blocks below the head, the head included, are kept in memory. */
const RECENT_BLOCKS = 3
const recentBlocks = new Map<number, Blocks>()
let recentBlocksEpoch = 0

/** Drops the in-memory blocks; called around every write to a stored block. */
export function forgetRecentBlocks(): void {
    recentBlocks.clear()
    recentBlocksEpoch++
}

function copyOfBlock(block: Blocks): Blocks {
    return Object.assign(new Blocks(), structuredClone({ ...block }))
}

/** Keeps a row just read at `epoch` when it is one of the last blocks and no write happened since. */
function rememberRecentBlock(block: Blocks | null, epoch: number): void {
    const head = getSharedState.lastBlockNumber
    if (
        !block ||
        epoch !== recentBlocksEpoch ||
        !Number.isInteger(head) ||
        block.number > head ||
        block.number <= head - RECENT_BLOCKS
    ) {
        return
    }
    for (const key of recentBlocks.keys()) {
        if (key <= head - RECENT_BLOCKS) recentBlocks.delete(key)
    }
    recentBlocks.set(block.number, copyOfBlock(block))
}

export async function getBlockByNumber(number: number): Promise<Blocks> {
    const budget = blockReadBudget.getStore()
    if (budget) return readSingleBlock(budget, { number })

    const recent = recentBlocks.get(number)
    if (recent) return copyOfBlock(recent)

    const epoch = recentBlocksEpoch
    const block = await getBlocksRepo().findOneBy({ number })
    rememberRecentBlock(block, epoch)
    return block
}

export async function getBlockByHash(hash: string): Promise<Blocks> {
    const budget = blockReadBudget.getStore()
    if (budget) return readSingleBlock(budget, { hash })

    for (const recent of recentBlocks.values()) {
        if (recent.hash === hash) return copyOfBlock(recent)
    }
    const epoch = recentBlocksEpoch
    const block = await getBlocksRepo().findOneBy({ hash: hash })
    rememberRecentBlock(block, epoch)
    return block
}

export async function getGenesisBlock(): Promise<Blocks> {
    return await getBlockByNumber(0)
}

export async function getGenesisBlockHash(): Promise<string> {
    const genesisBlock = await getBlocksRepo().findOne({
        where: { number: 0 },
        select: { hash: true },
    })
    return genesisBlock ? genesisBlock.hash : null
}

export async function getOnlinePeersForLastThreeBlocks(): Promise<any[]> {
    const lastBlockNumber = await getLastBlockNumber()

    if (lastBlockNumber < 3) {
        return []
    }

    const blocks = await getBlocks("latest", 3)

    try {
        const { getTransactionsFromHashes } =
            await import("./chainTransactions")

        const processedBlocks = await Promise.all(
            blocks.map(async block => {
                const transactions = await getTransactionsFromHashes(
                    block.content.ordered_transactions,
                )

                const onlinePeersInBlockTransactions = transactions
                    .filter(
                        transaction =>
                            transaction?.content.type === "NODE_ONLINE",
                    )
                    .map(transaction => (transaction?.content as any).data)

                const onlinePeersInBlock = onlinePeersInBlockTransactions.map(
                    onlineTxRaw => {
                        const onlineTx = JSON.parse(onlineTxRaw[0])
                        return onlineTx.data
                    },
                )

                return onlinePeersInBlock
            }),
        )

        const commonPeers = processedBlocks.reduce((common, peersInBlock) => {
            return common.filter(peer => peersInBlock.includes(peer))
        }, processedBlocks[0] || [])

        return commonPeers
    } catch (e) {
        return []
    }
}

/**
 * Inserts a block and, when given, the state its transactions produced.
 * `pendingGCR` is written in the block's own database transaction: the
 * balances, nonces, assignment stamps and the block that authorises them
 * commit together or not at all.
 */
export async function insertBlock(
    block: Block,
    blockTxs: Transaction[],
    position?: number,
    pendingGCR?: PendingGCRWrite,
): Promise<Blocks> {
    forgetRecentBlocks()
    try {
        return await insertBlockRow(block, blockTxs, position, pendingGCR)
    } finally {
        forgetRecentBlocks()
    }
}

async function insertBlockRow(
    block: Block,
    blockTxs: Transaction[],
    position?: number,
    pendingGCR?: PendingGCRWrite,
): Promise<Blocks> {
    // verifyBlock refuses these for a served block; checked again here so no
    // path can carry them into the block's database transaction.
    const unstorable = blockRowRefusal(block)
    if (unstorable !== null) {
        throw new BlockInvalidError(`${unstorable} (block ${block.number})`)
    }

    const blocksRepo = getBlocksRepo()
    const orderedTransactionsHashes = block.content.ordered_transactions

    const newBlock = new Blocks()
    newBlock.hash = block.hash
    newBlock.number = block.number
    newBlock.proposer = block.proposer
    newBlock.next_proposer = block.next_proposer
    newBlock.status = block.status
    // Only the signatures and the round: other keys are signed by nobody
    newBlock.validation_data = boundedValidationData(block.validation_data)
    newBlock.content = block.content
    newBlock.status = "confirmed"
    newBlock.content.ordered_transactions = orderedTransactionsHashes
    // attrs are not hashed and a peer serves them as it likes: only the keys
    // a forger writes, held to the block's size, are kept. jsonb refuses
    // U+0000 and unpaired surrogates, so they are cleaned as transaction
    // attrs are.
    newBlock.attrs = withStorableText(
        boundedBlockAttrs(block.attrs, orderedTransactionsHashes ?? []),
    )

    let existingBlock = null

    existingBlock = await blocksRepo.findOneBy({
        hash: block.hash,
    })

    if (existingBlock && pendingGCR) {
        // The state of a block commits with the block, so a block already on
        // disk already carries it.
        log.warning(
            `[ChainDB] block ${block.number} (${block.hash}) already exists; its state was committed with it, dropping the pending edits`,
        )
        return existingBlock
    }

    if (existingBlock && position) {
        log.info(
            "[ChainDB] [ INFO ]: Block with position " +
                position +
                " does exist: updating a new block",
        )
        existingBlock.content = block.content
        existingBlock.number = block.number
        existingBlock.hash = block.hash
        existingBlock.status = block.status
        existingBlock.proposer = block.proposer
        existingBlock.validation_data = boundedValidationData(block.validation_data)
        log.info("about to save block")
        return await blocksRepo.save(existingBlock)
    }

    if (existingBlock && !position) {
        log.info(
            "[ChainDB] [ INFO ]: Block with hash " +
                block.hash +
                " already exists: returning existing block",
        )
        return existingBlock
    }

    let transactionEntities: Transaction[] = []

    if (blockTxs.length > 0 && block.content.ordered_transactions.length > 0) {
        // NODE_CRITICAL_DEBUG (DO NOT REMOVE COMMENTED OUT CODE):
        // confirm array contains all the txs in the block
        const blockTxsHashes = blockTxs.map(tx => tx.hash)
        const blockOrderedTransactionsHashes =
            block.content.ordered_transactions

        if (
            blockTxsHashes.every(hash =>
                blockOrderedTransactionsHashes.includes(hash),
            )
        ) {
            transactionEntities = blockTxs
        }

        // NODE_CRITICAL_DEBUG (DO NOT REMOVE COMMENTED OUT CODE):
        else {
            log.error(
                "Block transactions mismatch with block ordered transactions",
            )
            if (debugAssertionsEnabled()) {
                process.exit(1)
            }
            throw new BlockInvalidError(
                "Block transactions mismatch with block ordered transactions for block " +
                    block.number,
            )
        }

        const status = new Set<string>([
            TRANSACTION_STATUS.CONFIRMED,
            TRANSACTION_STATUS.FAILED,
        ])

        // confirm all txs have a status set
        const txsWithoutStatus = transactionEntities.filter(
            tx => !status.has(tx.status),
        )
        if (txsWithoutStatus.length > 0) {
            log.error(
                "Transactions without status: " +
                    JSON.stringify(txsWithoutStatus, null, 2),
            )
            if (debugAssertionsEnabled()) {
                process.exit(1)
            }
            throw new BlockInvalidError(
                "Block contains transactions without a final status for block " +
                    block.number,
            )
        }

        transactionEntities = transactionEntities.map(tx => ({
            ...tx,
            blockNumber: block.number,
        }))
    }

    log.debug("================================================")
    log.debug("Saving Transactions for block: " + block.number)
    log.debug(
        JSON.stringify(
            transactionEntities.map(tx => tx.hash),
            null,
            2,
        ),
    )
    log.debug("================================================")

    const db = await Datasource.getInstance()
    const dataSource = db.getDataSource()

    try {
        const commit = () => dataSource.transaction(
            async transactionalEntityManager => {
                // Before the block's state, which logs into this block's
                // rows of the storage undo log.
                await resetStorageHistory(transactionalEntityManager, block.number)

                // The block's state goes first, before the fork hooks that
                // migrate it and before the block that authorises it.
                if (pendingGCR) {
                    await pendingGCR.write(transactionalEntityManager, block.number)
                }

                const saveBlockStart = Date.now()
                // REVIEW: P3b — fork-activation hook. Runs *before* the
                // block is persisted so balances are migrated atomically
                // with the triggering block. Either both commit or both
                // roll back. Idempotency is enforced by `fork_state`.
                //
                // No-op when the fork is inactive (default in production:
                // activationHeight === null in DEFAULT_FORK_CONFIG) OR when
                // the rehearsal-only `DEMOS_DISABLE_FORK_MACHINERY` flag is
                // set (used to simulate a pre-fork binary without
                // maintaining a separate branch). Production must NEVER
                // set that flag.
                if (
                    !isForkMachineryDisabled() &&
                    isForkActive("osDenomination", block.number) &&
                    !(await isOsDenominationMigrationApplied(
                        transactionalEntityManager,
                    ))
                ) {
                    log.info(
                        `[forks][osDenomination] activation hook firing at block ${block.number}`,
                    )
                    await withBlockTime(block.content?.timestamp, () =>
                        runOsDenominationMigration(
                            transactionalEntityManager,
                            block.number,
                        ),
                    )
                }

                // DEM-665: gasFeeSeparation activation hook. MUST run
                // AFTER osDenomination at the same block height so that
                // when burn/treasury accounts are created with balance
                // 0n they are already in OS units (matching every other
                // post-fork account). Order is enforced here by listing
                // osDenomination's hook first.
                //
                // Same atomicity / idempotency story as osDenomination:
                // runs inside the caller transaction (rolls back with
                // the block on failure), fork_state row guards re-runs.
                if (
                    !isForkMachineryDisabled() &&
                    isForkActive("gasFeeSeparation", block.number) &&
                    !(await isGasFeeSeparationMigrationApplied(
                        transactionalEntityManager,
                    ))
                ) {
                    log.info(
                        `[forks][gasFeeSeparation] activation hook firing at block ${block.number}`,
                    )
                    await withBlockTime(block.content?.timestamp, () =>
                        runGasFeeSeparationMigration(
                            transactionalEntityManager,
                            block.number,
                            getSharedState.forkConfig.gasFeeSeparation
                                .treasuryAddress,
                        ),
                    )
                }

                const savedBlock = await transactionalEntityManager.save(
                    blocksRepo.target,
                    newBlock,
                )

                const saveBlockEnd = Date.now()
                log.only(
                    `[insertBlock] Save block took ${saveBlockEnd - saveBlockStart}ms`,
                )

                const insertTransactionsStart = Date.now()

                if (transactionEntities.length > 0) {
                    const rawTransactions = transactionEntities.map(tx =>
                        Transaction.toRawTransaction(tx),
                    )

                    const { skipped } = await chunkedInsert(
                        transactionalEntityManager,
                        Transactions,
                        rawTransactions.map(tx => toTransactionsEntity(tx)),
                    )
                    if (skipped > 0) {
                        log.warn(
                            `[ChainDB] Skipped ${skipped} duplicate transaction(s) in block ${block.number}`,
                        )
                    }

                    // Under l2psGate apply refuses every hash update, so none
                    // may leave a row either. Block N is applied on tip N - 1.
                    const l2psTxs = l2psOffAt(block.number - 1)
                        ? []
                        : transactionEntities.filter(
                              tx => tx.content?.type === "l2ps_hash_update",
                          )
                    for (const tx of l2psTxs) {
                        await persistConfirmedTransactionProjection(
                            tx,
                            block.number,
                            transactionalEntityManager,
                        )
                    }
                }

                const insertTransactionsEnd = Date.now()
                log.only(
                    `[insertBlock] Insert ${transactionEntities.length} transactions took ${insertTransactionsEnd - insertTransactionsStart}ms`,
                )

                const commitmentsStart = Date.now()
                const committedTxHashes = transactionEntities.map(tx => tx.hash)
                if (committedTxHashes.length > 0) {
                    await transactionalEntityManager
                        .createQueryBuilder()
                        .update(IdentityCommitment)
                        .set({ blockNumber: block.number })
                        .where("transaction_hash IN (:...hashes)", {
                            hashes: committedTxHashes,
                        })
                        .andWhere("leaf_index = :leafIndex", {
                            leafIndex: -1,
                        })
                        .execute()
                }
                const commitmentsEnd = Date.now()
                log.only(
                    `[insertBlock] Commitments took ${commitmentsEnd - commitmentsStart}ms`,
                )

                const updateMerkleTreeStart = Date.now()
                const commitmentsAdded = await updateMerkleTreeAfterBlock(
                    dataSource,
                    block.number,
                    transactionalEntityManager,
                )
                if (commitmentsAdded > 0) {
                    log.info(
                        `[ZK] Added ${commitmentsAdded} commitment(s) to Merkle tree for block ${block.number}`,
                    )
                }
                const updateMerkleTreeEnd = Date.now()
                log.only(
                    `[insertBlock] Update Merkle tree took ${updateMerkleTreeEnd - updateMerkleTreeStart}ms`,
                )

                // Governance hooks scoped to the block transaction so they
                // commit/rollback atomically with it. sharedState refresh
                // is deferred to post-commit (below) — RAM never ahead of DB.
                // While governance is dormant no proposal applies, so any row
                // here was left by an older binary: acting on it would move
                // only the nodes that kept it. The block at the activation
                // height drops such rows, so the first block that admits
                // governance edits reads the same, empty, set on every node.
                if (
                    isForkActive("networkGovernance", block.number) &&
                    !isForkActive("networkGovernance", block.number - 1)
                ) {
                    await dropPreGovernanceRows(
                        block.number,
                        transactionalEntityManager.getRepository(NetworkUpgrade),
                        transactionalEntityManager.getRepository(NetworkUpgradeVote),
                    )
                }
                if (isForkActive("networkGovernance", block.number - 1)) {
                    const govProposalRepo =
                        transactionalEntityManager.getRepository(NetworkUpgrade)
                    const govVoteRepo =
                        transactionalEntityManager.getRepository(NetworkUpgradeVote)
                    await tallyUpgradeVotes(
                        block.number,
                        govProposalRepo,
                        govVoteRepo,
                    )
                    await applyNetworkUpgrade(block.number, govProposalRepo)
                }

                // After every hook that can move a stake. Block 0's set is
                // recorded at boot, once the validator seed is in place.
                if (block.number > 0) {
                    await recordValidatorSetSnapshot(
                        transactionalEntityManager,
                        block.number,
                    )
                }

                return savedBlock
            },
        )
        // State writers are serialised; a block carrying state is one.
        const result = await (
            pendingGCR ? gcrWriteMutex.runExclusive(commit) : commit()
        ).catch(async error => {
            throw await commitFailure(block, error)
        })

        if (pendingGCR) {
            try {
                await pendingGCR.afterCommit()
            } catch (error) {
                throw new CommittedBlockFollowUpError(block.number, error)
            }
        }

        countIncludedTransactions(transactionEntities)

        if (block.number > getSharedState.lastBlockNumber) {
            getSharedState.lastBlockNumber = block.number
            getSharedState.lastBlockHash = block.hash
            getSharedState.lastBlockInsertedAt = Date.now()

            void import("@/libs/peer/routines/forkScheduleWatch")
                .then(m => m.onBlockInserted(block.number))
                .catch(() => undefined)
        }

        // Post-commit refresh: rolled-back tx → no-op; committed tx →
        // picks up newly-active proposals. Failure is non-fatal — next
        // block will re-derive.
        try {
            await loadNetworkParameters()
        } catch (e) {
            log.warning(
                "GOVERNANCE",
                `[insertBlock] sharedState refresh after block ${block.number} failed: ${(e as Error).message}`,
            )
        }

        // Stake status is a per-block fact; refresh now so role-gated
        // services react at the block boundary rather than on next read.
        void getStakedSet().catch(e =>
            log.warning(
                `[insertBlock] staked-set refresh after block ${block.number} failed: ${(e as Error).message}`,
            ),
        )

        // Mempool hygiene after every block once the initial fast sync
        // has completed: before that the node is replaying history and
        // the mempool is not in play.
        if (getSharedState.fastSyncCount > 0) {
            try {
                const pruned = await Mempool.pruneAfterBlock(
                    block.number,
                    block.content?.ordered_transactions ?? [],
                )
                if (pruned.included + pruned.expired > 0) {
                    log.debug(
                        `[insertBlock] mempool pruned after block ${block.number}: ${pruned.included} included, ${pruned.expired} expired`,
                    )
                }
            } catch (e) {
                log.warning(
                    `[insertBlock] mempool prune after block ${block.number} failed: ${(e as Error).message}`,
                )
            }
        }

        return result
    } catch (error) {
        log.error(
            `[ChainDB] [ ERROR ]: Failed to insert block ${block.number} with hash ${block.hash}: ${error}`,
        )
        throw error
    }
}

/**
 * A COMMIT whose reply is lost rejects although the block is on disk. Memory
 * then trails disk and sync skips a stored block, so only a restart brings
 * them together again; a block that is not on disk failed like any other.
 */
async function commitFailure(block: Block, error: unknown): Promise<unknown> {
    try {
        const stored = await getBlocksRepo().findOneBy({ hash: block.hash })
        return stored ? new BlockCommitUnknownError(block.number, error) : error
    } catch (lookupError) {
        log.error(
            `[ChainDB] could not tell whether block ${block.number} committed: ${lookupError}`,
        )
        return new BlockCommitUnknownError(block.number, error)
    }
}

export async function pruneBlocksToGenesisBlock(): Promise<void> {
    forgetRecentBlocks()
    await getBlocksRepo().delete({ number: MoreThan(0) })
    forgetRecentBlocks()
    await pruneValidatorSetSnapshots(0)
    await pruneStorageHistory(0)
    log.info("Pruned all blocks except the genesis block.")
}

export async function nukeGenesis(): Promise<void> {
    forgetRecentBlocks()
    await getBlocksRepo().delete({ number: 0 })
    forgetRecentBlocks()
    log.info("Deleted the genesis block.")
}

export async function updateGenesisTimestamp(
    newTimestamp: number,
): Promise<void> {
    const genesisBlock = await getBlocksRepo().findOneBy({ number: 0 })
    if (genesisBlock) {
        genesisBlock.content = {
            ...genesisBlock.content,
            timestamp: newTimestamp,
        }
        forgetRecentBlocks()
        await getBlocksRepo().save(genesisBlock)
        forgetRecentBlocks()
        log.info("Updated the timestamp of the genesis block.")
    }
}
