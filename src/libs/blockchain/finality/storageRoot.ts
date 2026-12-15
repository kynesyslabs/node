/**
 * The storage state root: a sparse Merkle tree over every row of
 * `gcr_storageprogram`, keyed and valued as finality/storageRecord.ts defines.
 * It enters the block as `native_tables_hashes.native_storage_programs`, so
 * validators must compute it from committed state only, and get the same
 * value whether they forge, vote or sync.
 *
 * The root is a pure function of the table. Each row carries its leaf in
 * `smtLeaf`, written with the row in the block's database transaction, so a
 * rebuild reads one narrow column; a row without one (genesis restore,
 * migrated rows) has its leaf computed from the row and filled in. The root
 * is cached until a write to the table bumps the dirty epoch, so blocks that
 * write no storage program cost nothing.
 */

import { In, type EntityManager } from "typeorm"
import { Config } from "@/config"
import { SparseMerkleTree, type SparseTerminal } from "@/libs/crypto/merkle/sparse"
import Datasource from "@/model/datasource"
import { GCRStorageProgram } from "@/model/entities/GCRv2/GCR_StorageProgram"
import log from "src/utilities/logger"
import { readStorageHistory, type StorageHistoryRow } from "./storageHistory"
import {
    storageProgramKey,
    storageProgramLeafHex,
    storageProgramRecord,
    storageRecordLeafHex,
    type StorageProgramRecord,
    type StorageProgramRow,
} from "./storageRecord"

export interface StoredLeaf {
    storageAddress: string
    smtLeaf: string | null
    /** Row version, so a filled-in leaf never lands on a row changed since. */
    version: string
}

/** One consistent view of the table and its undo log. */
export interface StorageRootSnapshot {
    leaves(): Promise<StoredLeaf[]>
    rows(addresses: string[]): Promise<StorageProgramRow[]>
    /** Version and sizes of each listed row, without reading its fields. */
    versions(addresses: string[]): Promise<RowVersion[]>
    /** Undo-log rows of blocks `from`..`to`, newest block first. */
    history(from: number, to: number): Promise<StorageHistoryRow[]>
}

export interface RowVersion {
    storageAddress: string
    version: string
    /** Data size as the write path records it; binary data is counted decoded. */
    sizeBytes: number
    /** Stored (possibly compressed) sizes; `metadataBytes` is null without metadata. */
    aclBytes: number
    metadataBytes: number | null
}

export interface StorageRootReader {
    read<T>(work: (snapshot: StorageRootSnapshot) => Promise<T>): Promise<T>
    /** Stores computed leaves on rows that are still at `version`. */
    fillLeaves(leaves: StoredLeaf[]): Promise<void>
}

const ROW_BATCH = 200
const LEAF_HEX = /^[0-9a-f]{64}$/

export const isStoredLeaf = (leaf: string | null): leaf is string =>
    typeof leaf === "string" && LEAF_HEX.test(leaf)

async function leavesFromRows(
    snapshot: StorageRootSnapshot,
    addresses: string[],
): Promise<Map<string, string>> {
    const out = new Map<string, string>()
    for (let i = 0; i < addresses.length; i += ROW_BATCH) {
        const batch = addresses.slice(i, i + ROW_BATCH)
        const rows = await snapshot.rows(batch)
        for (const row of rows) out.set(row.storageAddress, storageProgramLeafHex(row))
        const missing = batch.filter(address => !out.has(address))
        if (missing.length > 0) {
            throw new Error(`storage root: rows vanished inside one snapshot: ${missing.slice(0, 3).join(", ")}`)
        }
    }
    return out
}

function treeOf(leaves: Iterable<[string, string]>): SparseMerkleTree {
    const entries = []
    for (const [storageAddress, leaf] of leaves) {
        entries.push({ key: storageProgramKey(storageAddress), valueHash: leaf })
    }
    return SparseMerkleTree.build(entries)
}

const rootOf = (leaves: Iterable<[string, string]>): string => treeOf(leaves).rootHex

interface Computed {
    root: string
    /** Leaves computed here for rows that had none. */
    filled: StoredLeaf[]
    /** Set when the from-scratch rebuild ran. */
    scratch?: { root: string; differing: string[] }
}

/** Every leaf of the snapshot: stored ones, and computed ones for rows without. */
async function currentLeaves(
    snapshot: StorageRootSnapshot,
): Promise<{ stored: StoredLeaf[]; leaves: Map<string, string>; filled: StoredLeaf[] }> {
    const stored = await snapshot.leaves()
    const missing = stored.filter(row => !isStoredLeaf(row.smtLeaf))
    const computed = await leavesFromRows(
        snapshot,
        missing.map(row => row.storageAddress),
    )
    const leaves = new Map<string, string>()
    const filled: StoredLeaf[] = []
    for (const row of stored) {
        if (isStoredLeaf(row.smtLeaf)) {
            leaves.set(row.storageAddress, row.smtLeaf)
            continue
        }
        const leaf = computed.get(row.storageAddress) as string
        leaves.set(row.storageAddress, leaf)
        filled.push({ ...row, smtLeaf: leaf })
    }
    return { stored, leaves, filled }
}

async function compute(
    snapshot: StorageRootSnapshot,
    fromScratch: boolean,
): Promise<Computed> {
    const { stored, leaves, filled } = await currentLeaves(snapshot)
    const result: Computed = { root: rootOf(leaves), filled }
    if (fromScratch) {
        const all = await leavesFromRows(snapshot, stored.map(row => row.storageAddress))
        result.scratch = {
            root: rootOf(all),
            differing: stored
                .map(row => row.storageAddress)
                .filter(address => all.get(address) !== leaves.get(address)),
        }
    }
    return result
}

/** One program's place in the tree: its record when present, and the path to it. */
export interface StorageProgramProof {
    storageAddress: string
    record: StorageProgramRecord | null
    siblings: string[]
    terminal: SparseTerminal
}

export interface StorageProofSet {
    root: string
    proofs: StorageProgramProof[]
}

/** Blocks whose storage writes a proof undoes: `fromBlock`..`toBlock`. */
export interface StorageUndo {
    fromBlock: number
    toBlock: number
}

/**
 * Records already hashed for proofs, by row version, and the budget for
 * hashing new ones. `charge` throws StorageProofBusyError past the budget.
 */
interface RecordWork {
    held(storageAddress: string, version: string): HeldRecord | null
    keep(storageAddress: string, held: HeldRecord): void
    charge(bytes: number): void
}

interface HeldRecord {
    version: string
    record: StorageProgramRecord
    leaf: string
}

/**
 * Largest ACL and metadata the write path accepts (STORAGE_ACL_MAX_BYTES,
 * STORAGE_PROGRAM_METADATA_MAX_BYTES). Stored sizes may be compressed, so a
 * row is charged at least these bounds; storageRoot.test.ts pins them to the
 * write limits.
 */
export const RECORD_FIELD_BOUNDS = { aclBytes: 8192, metadataBytes: 65536 }

/** Fixed fields: addresses, names, transaction hashes. */
const ROW_FIXED_BYTES = 1024

const nonNegative = (value: unknown): number => Math.max(0, Number(value) || 0)

/**
 * Bytes a proof reads and hashes for one row, bounded from above: data at
 * its base64 size, ACL and metadata at the larger of their write limit and
 * stored size.
 */
export function rowReadCharge(row: RowVersion): number {
    const data = Math.ceil((nonNegative(row.sizeBytes) * 4) / 3)
    const acl = Math.max(RECORD_FIELD_BOUNDS.aclBytes, nonNegative(row.aclBytes))
    const metadata =
        row.metadataBytes === null || row.metadataBytes === undefined
            ? 0
            : Math.max(RECORD_FIELD_BOUNDS.metadataBytes, nonNegative(row.metadataBytes))
    return data + acl + metadata + ROW_FIXED_BYTES
}

/** A built tree with the leaves it holds and the records undo put back, by storage address. */
interface BuiltTree {
    leaves: Map<string, string>
    undone: Map<string, StorageProgramRecord | null>
    tree: SparseMerkleTree
}

/**
 * Proofs for `addresses` from one snapshot of the table, against the root of
 * that same snapshot, or with `undo`, of the table as it stood before
 * `undo.fromBlock`; `built` is that tree when it is already held. A client
 * rebuilds each leaf from the record served, so a stored leaf that no longer
 * matches its row is refused here instead of being served as a proof that
 * cannot verify. A row is read and hashed only when no record of its current
 * version is held, and that work is charged to `work` before the read.
 */
async function proveIn(
    snapshot: StorageRootSnapshot,
    addresses: string[],
    undo: StorageUndo | undefined,
    built: BuiltTree | null,
    work: RecordWork,
): Promise<{ set: StorageProofSet; built: BuiltTree }> {
    if (built === null) {
        const { leaves } = await currentLeaves(snapshot)
        // Newest block first, so the record from before the oldest undone
        // block is the one left for each address.
        const undone = new Map<string, StorageProgramRecord | null>()
        if (undo) {
            for (const row of await snapshot.history(undo.fromBlock, undo.toBlock)) {
                undone.set(row.storageAddress, row.record)
            }
        }
        for (const [storageAddress, record] of undone) {
            if (record === null) leaves.delete(storageAddress)
            else leaves.set(storageAddress, storageRecordLeafHex(record))
        }
        built = { leaves, undone, tree: treeOf(leaves) }
    }
    const { leaves, undone, tree } = built
    const live = [...new Set(addresses.filter(address => !undone.has(address)))]
    const records = new Map<string, HeldRecord>()
    const unread = new Map<string, string>()
    let unreadBytes = 0
    for (const row of await snapshot.versions(live)) {
        const held = work.held(row.storageAddress, row.version)
        if (held !== null) {
            records.set(row.storageAddress, held)
            continue
        }
        unread.set(row.storageAddress, row.version)
        unreadBytes += rowReadCharge(row)
    }
    work.charge(unreadBytes)
    const fresh: [string, HeldRecord][] = []
    for (const row of await snapshot.rows([...unread.keys()])) {
        const record = storageProgramRecord(row)
        const held = {
            version: unread.get(row.storageAddress) as string,
            record,
            leaf: storageRecordLeafHex(record),
        }
        records.set(row.storageAddress, held)
        fresh.push([row.storageAddress, held])
    }

    const proofs = addresses.map(storageAddress => {
        const { siblings, terminal } = tree.prove(storageProgramKey(storageAddress))
        if (undone.has(storageAddress)) {
            return { storageAddress, record: undone.get(storageAddress), siblings, terminal }
        }
        const held = records.get(storageAddress)
        if (held?.leaf !== leaves.get(storageAddress)) {
            throw new LeafMismatchError(storageAddress)
        }
        return {
            storageAddress,
            record: held === undefined ? null : held.record,
            siblings,
            terminal,
        }
    })
    for (const [storageAddress, held] of fresh) work.keep(storageAddress, held)
    return { set: { root: tree.rootHex, proofs }, built }
}

/** A row read for a proof does not give the leaf its tree holds. */
class LeafMismatchError extends Error {
    constructor(storageAddress: string) {
        super(`storage proof: stored leaf of ${storageAddress} does not match its row`)
        this.name = "LeafMismatchError"
    }
}

/** A proof needs a tree rebuild that the work cap does not allow yet. */
export class StorageProofBusyError extends Error {
    constructor(readonly retryAfterMs: number) {
        super("storage proof trees are being rebuilt; retry later")
        this.name = "StorageProofBusyError"
    }
}

/**
 * How much tree work proofs may cause. Proofs are anonymous reads and each
 * rebuild reads every leaf, so rebuilds are capped per window and run one
 * at a time; requests for a tree being built wait for it instead.
 */
export interface ProofTreeLimits {
    /** Trees kept by undo range; each holds every leaf. */
    trees: number
    buildsPerWindow: number
    windowMs: number
    /** Row bytes proofs may read and hash per window, for records not held. */
    recordBytesPerWindow: number
    /** Hashed records held by row version. */
    records: number
}

export const PROOF_TREE_LIMITS: ProofTreeLimits = {
    trees: 4,
    buildsPerWindow: 8,
    windowMs: 10_000,
    recordBytesPerWindow: 32 * 1024 * 1024,
    records: 4096,
}

/**
 * Cached root over one reader. The epoch is bumped when a write to the table
 * is issued and again once it commits: a root computed while a write was in
 * flight is cached under the epoch read before it started, so it is never
 * served after that write.
 */
export class StorageProgramsRoot {
    private epoch = 0
    private cached: { epoch: number; root: string } | null = null
    // Kept for proofs only: a node that serves none never holds a tree.
    // Insertion order is recency order.
    private proofTrees = new Map<string, { epoch: number; built: BuiltTree }>()
    private pendingTree: { key: string; epoch: number; built: Promise<BuiltTree | null> } | null = null
    private treeBuildTimes: number[] = []
    private recordReads: { at: number; bytes: number }[] = []
    // Insertion order is recency order.
    private heldRecords = new Map<string, HeldRecord>()
    private readonly recordWork: RecordWork = {
        held: (storageAddress, version) => {
            const held = this.heldRecords.get(storageAddress)
            if (held?.version !== version) return null
            this.heldRecords.delete(storageAddress)
            this.heldRecords.set(storageAddress, held)
            return held
        },
        keep: (storageAddress, held) => {
            this.heldRecords.delete(storageAddress)
            this.heldRecords.set(storageAddress, held)
            while (this.heldRecords.size > this.limits.records) {
                this.heldRecords.delete(this.heldRecords.keys().next().value as string)
            }
        },
        charge: bytes => this.chargeRecordReads(bytes),
    }
    /** Times the root was rebuilt from the table. */
    builds = 0
    /** Times a proof read every leaf and built the tree. */
    proofTreeBuilds = 0

    constructor(
        private readonly reader: StorageRootReader,
        private readonly recomputeFromScratch: () => boolean = () => false,
        private readonly limits: ProofTreeLimits = PROOF_TREE_LIMITS,
        private readonly now: () => number = Date.now,
    ) {}

    markDirty(): void {
        this.epoch++
    }

    async root(): Promise<string> {
        const epoch = this.epoch
        const cached = this.cached?.epoch === epoch ? this.cached.root : null
        const fromScratch = this.recomputeFromScratch()
        if (cached !== null && !fromScratch) return cached

        this.builds++
        const result = await this.reader.read(snapshot => compute(snapshot, fromScratch))
        let root = result.root
        if (result.scratch) {
            if (cached !== null && cached !== result.root) {
                log.error(
                    `[storageRoot] cached root ${cached} is stale: the table gives ${result.root}; a write did not mark the cache dirty`,
                )
            }
            if (result.scratch.root !== result.root || result.scratch.differing.length > 0) {
                log.error(
                    `[storageRoot] stored leaves give ${result.root}, rows give ${result.scratch.root}; ` +
                        `${result.scratch.differing.length} leaf(s) differ, first ${result.scratch.differing.slice(0, 5).join(", ")}`,
                )
            }
            root = result.scratch.root
        }

        if (result.filled.length > 0) {
            try {
                await this.reader.fillLeaves(result.filled)
            } catch (error) {
                // Only a cache of what the rows already determine: the next
                // rebuild computes the same leaves again.
                log.warning(
                    `[storageRoot] could not store ${result.filled.length} computed leaf(s): ${error instanceof Error ? error.message : String(error)}`,
                )
            }
        }
        this.cached = { epoch, root: result.root }
        return root
    }

    /**
     * Proofs for `addresses` and the root they verify against, from one
     * snapshot. The tree for an undo range is reused until a write marks the
     * table dirty, by the same epoch rule as the root. With `expectedRoot`, a
     * tree giving another root is not kept: it came from a snapshot that does
     * not match the range.
     *
     * @throws StorageProofBusyError when a rebuild is needed and the work cap
     *   does not allow one now
     */
    async prove(
        addresses: string[],
        undo?: StorageUndo,
        expectedRoot?: string,
    ): Promise<StorageProofSet> {
        const epoch = this.epoch
        const key = undo ? `${undo.fromBlock}..${undo.toBlock}` : "live"
        let reuse = this.heldTree(key, epoch)
        const pending = this.pendingTree
        if (reuse === null && pending?.key === key && pending.epoch === epoch) {
            reuse = await pending.built
        }
        if (reuse !== null) {
            try {
                const { set } = await this.reader.read(snapshot =>
                    proveIn(snapshot, addresses, undo, reuse, this.recordWork),
                )
                return set
            } catch (error) {
                if (!(error instanceof LeafMismatchError)) throw error
                // A write committed after the tree was picked and before the
                // snapshot opened, possibly before it marked the table dirty.
                // A rebuild reads tree and rows from one snapshot, so a
                // mismatch there is real.
                this.dropTree(key, reuse)
                return await this.buildAndProve(addresses, undo, key, this.epoch, expectedRoot)
            }
        }
        return await this.buildAndProve(addresses, undo, key, epoch, expectedRoot)
    }

    private async buildAndProve(
        addresses: string[],
        undo: StorageUndo | undefined,
        key: string,
        epoch: number,
        expectedRoot: string | undefined,
    ): Promise<StorageProofSet> {
        this.claimTreeBuild()
        this.proofTreeBuilds++
        let settle: (built: BuiltTree | null) => void = () => {}
        this.pendingTree = { key, epoch, built: new Promise(resolve => (settle = resolve)) }
        let kept: BuiltTree | null = null
        try {
            const { set, built } = await this.reader.read(snapshot =>
                proveIn(snapshot, addresses, undo, null, this.recordWork),
            )
            if (expectedRoot === undefined || set.root === expectedRoot) {
                this.keepTree(key, epoch, built)
                kept = built
            }
            return set
        } finally {
            this.pendingTree = null
            settle(kept)
        }
    }

    private claimTreeBuild(): void {
        const now = this.now()
        if (this.pendingTree !== null) {
            throw new StorageProofBusyError(1_000)
        }
        const since = now - this.limits.windowMs
        this.treeBuildTimes = this.treeBuildTimes.filter(at => at > since)
        if (this.treeBuildTimes.length >= this.limits.buildsPerWindow) {
            throw new StorageProofBusyError(this.treeBuildTimes[0] + this.limits.windowMs - now)
        }
        this.treeBuildTimes.push(now)
    }

    /**
     * Charges row bytes a proof reads and hashes. A request is refused only
     * when the window already holds reads, so one larger than the whole
     * budget still runs on an idle node.
     */
    private chargeRecordReads(bytes: number): void {
        if (bytes === 0) return
        const now = this.now()
        const since = now - this.limits.windowMs
        this.recordReads = this.recordReads.filter(read => read.at > since)
        const spent = this.recordReads.reduce((sum, read) => sum + read.bytes, 0)
        if (spent > 0 && spent + bytes > this.limits.recordBytesPerWindow) {
            throw new StorageProofBusyError(this.recordReads[0].at + this.limits.windowMs - now)
        }
        this.recordReads.push({ at: now, bytes })
    }

    private dropTree(key: string, built: BuiltTree): void {
        if (this.proofTrees.get(key)?.built === built) this.proofTrees.delete(key)
    }

    private heldTree(key: string, epoch: number): BuiltTree | null {
        const held = this.proofTrees.get(key)
        if (!held) return null
        this.proofTrees.delete(key)
        if (held.epoch !== epoch) return null
        this.proofTrees.set(key, held)
        return held.built
    }

    private keepTree(key: string, epoch: number, built: BuiltTree): void {
        // A tree of an older epoch is never served again.
        for (const [heldKey, held] of this.proofTrees) {
            if (held.epoch !== this.epoch) this.proofTrees.delete(heldKey)
        }
        if (epoch !== this.epoch) return
        this.proofTrees.delete(key)
        this.proofTrees.set(key, { epoch, built })
        while (this.proofTrees.size > this.limits.trees) {
            const oldest = this.proofTrees.keys().next().value as string
            this.proofTrees.delete(oldest)
        }
    }
}

const databaseReader: StorageRootReader = {
    async read(work) {
        const dataSource = (await Datasource.getInstance()).getDataSource()
        return await dataSource.transaction("REPEATABLE READ", async (em: EntityManager) =>
            work({
                leaves: async () => {
                    const rows: { storageAddress: string; smtLeaf: string | null; version: string }[] =
                        await em.query(
                            `SELECT "storageAddress", "smtLeaf", xmin::text AS "version"
                             FROM "gcr_storageprogram" ORDER BY "storageAddress"`,
                        )
                    return rows
                },
                rows: async addresses =>
                    addresses.length === 0
                        ? []
                        : await em.getRepository(GCRStorageProgram).find({
                              select: {
                                  storageAddress: true,
                                  owner: true,
                                  programName: true,
                                  encoding: true,
                                  data: true,
                                  sizeBytes: true,
                                  acl: true,
                                  metadata: true,
                                  createdByTx: true,
                                  lastModifiedByTx: true,
                                  isDeleted: true,
                              },
                              where: { storageAddress: In(addresses) },
                          }),
                versions: async addresses =>
                    addresses.length === 0
                        ? []
                        : await em.query(
                              // pg_column_size reads the stored size without detoasting
                              `SELECT "storageAddress", xmin::text AS "version", "sizeBytes",
                                      pg_column_size("acl") AS "aclBytes",
                                      pg_column_size("metadata") AS "metadataBytes"
                               FROM "gcr_storageprogram" WHERE "storageAddress" = ANY($1::text[])`,
                              [addresses],
                          ),
                history: (from, to) => readStorageHistory(em, from, to),
            }),
        )
    },
    async fillLeaves(leaves) {
        const dataSource = (await Datasource.getInstance()).getDataSource()
        for (let i = 0; i < leaves.length; i += ROW_BATCH) {
            const batch = leaves.slice(i, i + ROW_BATCH)
            await dataSource.query(
                `UPDATE "gcr_storageprogram" AS sp SET "smtLeaf" = v.leaf
                 FROM unnest($1::text[], $2::text[], $3::text[]) AS v(address, leaf, version)
                 WHERE sp."storageAddress" = v.address AND sp.xmin::text = v.version`,
                [
                    batch.map(leaf => leaf.storageAddress),
                    batch.map(leaf => leaf.smtLeaf),
                    batch.map(leaf => leaf.version),
                ],
            )
        }
    },
}

const storageRoot = new StorageProgramsRoot(
    databaseReader,
    () => Config.getInstance().debug.storageRootRecompute,
)

/** Root of the committed storage-program table, lowercase hex. */
export function storageProgramsRoot(): Promise<string> {
    return storageRoot.root()
}

/**
 * Proofs for `addresses` against the root of the committed table, or with
 * `undo`, against the root of the table before `undo.fromBlock`, rebuilt by
 * undoing the logged writes of blocks `fromBlock`..`toBlock` (the head).
 * The trees of the last few ranges asked for are kept until a storage
 * write; a rebuild reads every leaf, about 60 ms for 10^4 programs, and is
 * capped by PROOF_TREE_LIMITS. The read is one snapshot and takes no lock,
 * so a block may land before it: the caller checks the root against
 * `expectedRoot`, the anchor's, and a tree that misses it is not kept.
 */
export function proveStoragePrograms(
    addresses: string[],
    undo?: StorageUndo,
    expectedRoot?: string,
): Promise<StorageProofSet> {
    return storageRoot.prove(addresses, undo, expectedRoot)
}

/** Call when a write to `gcr_storageprogram` is issued and once it commits. */
export function markStorageProgramsDirty(): void {
    storageRoot.markDirty()
}
