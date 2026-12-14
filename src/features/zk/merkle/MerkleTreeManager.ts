/**
 * MerkleTreeManager - Global Merkle Tree for Identity Commitments
 *
 * Purpose: Manage a global Merkle tree containing all identity commitments
 *          across all providers for maximum anonymity set.
 *
 * Features:
 * - 20-level tree (supports 1M+ commitments)
 * - Poseidon hash (ZK-friendly)
 * - Persistent state in PostgreSQL
 * - Fast proof generation for users
 * - Root hash verification for validators
 */

import { IncrementalMerkleTree } from "@zk-kit/incremental-merkle-tree"
import { poseidon2 } from "poseidon-lite"
import { DataSource, Repository, EntityManager, MoreThanOrEqual } from "typeorm"
import { MerkleTreeState } from "@/model/entities/GCRv2/MerkleTreeState.js"
import { IdentityCommitment } from "@/model/entities/GCRv2/IdentityCommitment.js"
import log from "src/utilities/logger"
import { handleError } from "src/errors"

function isHexCommitment(value: string): boolean {
    return /^(0x)?[0-9a-fA-F]{64}$/.test(value)
}

function normalizeCommitmentKey(value: string): string {
    return isHexCommitment(value) ? value.toLowerCase().replace(/^0x/, "") : value
}

function parseCommitmentValue(value: string): bigint {
    if (!value || typeof value !== "string") {
        throw new Error("Invalid commitment: must be a non-empty string")
    }

    if (isHexCommitment(value)) {
        return BigInt(`0x${normalizeCommitmentKey(value)}`)
    }

    if (/^\d+$/.test(value)) {
        return BigInt(value)
    }

    throw new Error(`Invalid commitment format: ${value}`)
}

/** The root of the tree these commitments form, in this order. */
export function merkleRootOf(commitments: string[], depth: number): string {
    const leaves = commitments.map(parseCommitmentValue)
    return new IncrementalMerkleTree(poseidon2, depth, BigInt(0), 2, leaves).root.toString()
}

export class MerkleTreeManager {
    private tree: IncrementalMerkleTree
    private dataSource: DataSource
    private stateRepo: Repository<MerkleTreeState>
    private commitmentRepo: Repository<IdentityCommitment>
    private treeId: string
    private depth: number

    /**
     * Create a new Merkle tree manager
     *
     * @param dataSource - TypeORM DataSource for database operations
     * @param depth - Tree depth (default: 20 levels = 1M+ capacity)
     * @param treeId - Tree identifier (default: "global")
     */
    constructor(dataSource: DataSource, depth = 20, treeId = "global") {
        this.dataSource = dataSource
        this.depth = depth
        this.treeId = treeId
        this.stateRepo = dataSource.getRepository(MerkleTreeState)
        this.commitmentRepo = dataSource.getRepository(IdentityCommitment)

        // Initialize empty tree with Poseidon hash
        this.tree = new IncrementalMerkleTree(poseidon2, depth, BigInt(0), 2)
    }

    /**
     * Load existing tree state from database or initialize new tree
     *
     * @returns True if loaded from database, false if initialized new
     */
    async initialize(): Promise<boolean> {
        try {
            // One snapshot for the state row and the commitments: a block
            // committed between two plain reads would leave more commitments
            // than the row counts, and the rebuild would refuse the tree.
            const loaded = await this.dataSource.transaction("REPEATABLE READ", async manager => {
                const state = await manager.getRepository(MerkleTreeState).findOne({
                    where: { treeId: this.treeId },
                })
                if (!state) return null
                // Rows written before the leaves moved out of the state row
                // still carry them; newer rows rebuild from the commitments,
                // which hold every leaf with its index.
                const snapshot = state.treeSnapshot as { leaves?: unknown } | null
                const leaves = Array.isArray(snapshot?.leaves)
                    ? (snapshot.leaves as string[]).map(leaf => BigInt(leaf))
                    : await this.leavesFromCommitments(state.leafCount, manager.getRepository(IdentityCommitment))
                return { state, leaves }
            })

            if (loaded) {
                const { state, leaves } = loaded
                // The @zk-kit/incremental-merkle-tree v1.1.0 library has no
                // import(): the constructor rebuilds the tree from its leaves.
                this.tree = new IncrementalMerkleTree(poseidon2, this.depth, BigInt(0), 2, leaves)
                if (this.getRoot() !== state.rootHash) {
                    throw new Error(
                        `Rebuilt Merkle tree root ${this.getRoot()} does not match the stored root ${state.rootHash}`,
                    )
                }

                // Validate depth consistency
                if (this.tree.depth !== this.depth) {
                    throw new Error(
                        `Tree depth mismatch: expected ${this.depth}, got ${this.tree.depth}`,
                    )
                }

                log.info(
                    `[CORE] Loaded Merkle tree: ${state.leafCount} commitments, root: ${state.rootHash.slice(0, 10)}...`,
                )
                return true
            } else {
                log.info("[CORE] Initialized new Merkle tree")
                return false
            }
        } catch (error) {
            handleError(error, "CORE", { source: "MerkleTreeManager.initialize" })
            throw error
        }
    }

    /**
     * The tree's leaves, from the commitments placed in it, in leaf order.
     * Refuses a gap or a count other than the state row's.
     */
    private async leavesFromCommitments(
        leafCount: number,
        commitments: Repository<IdentityCommitment>,
    ): Promise<bigint[]> {
        const placed = await commitments.find({
            where: { leafIndex: MoreThanOrEqual(0) },
            order: { leafIndex: "ASC" },
            select: { commitmentHash: true, leafIndex: true },
        })
        if (placed.length !== leafCount || placed.some((row, i) => row.leafIndex !== i)) {
            throw new Error(
                `Identity commitments do not form the stored tree: ${placed.length} placed, ${leafCount} expected`,
            )
        }
        return placed.map(row => parseCommitmentValue(row.commitmentHash))
    }

    /**
     * Add a commitment to the tree
     *
     * @param commitment - Commitment hash (as string)
     * @returns Leaf index in the tree
     */
    addCommitment(commitment: string): number {
        try {
            const commitmentBigInt = parseCommitmentValue(commitment)

            // Check tree capacity before insertion
            const capacity = Math.pow(2, this.depth)
            if (this.tree.leaves.length >= capacity) {
                throw new Error(
                    `Merkle tree capacity reached: ${capacity} leaves (depth ${this.depth})`,
                )
            }

            this.tree.insert(commitmentBigInt)
            const leafIndex = this.tree.leaves.length - 1
            return leafIndex
        } catch (error) {
            handleError(error, "CORE", { source: "MerkleTreeManager.addCommitment" })
            throw error
        }
    }

    /**
     * Get the current Merkle root
     *
     * @returns Root hash as string
     */
    getRoot(): string {
        return this.tree.root.toString()
    }

    /**
     * Get the number of commitments in the tree
     *
     * @returns Leaf count
     */
    getLeafCount(): number {
        return this.tree.leaves.length
    }

    /**
     * Generate a Merkle proof for a commitment at given leaf index
     *
     * @param leafIndex - Index of the commitment in the tree
     * @returns Merkle proof (siblings array)
     */
    generateProof(leafIndex: number): {
        siblings: string[][]
        pathIndices: number[]
        root: string
        leaf: string
    } {
        try {
            const proof = this.tree.createProof(leafIndex)

            return {
                siblings: proof.siblings.map((s) => s.map((v) => v.toString())),
                pathIndices: proof.pathIndices,
                root: proof.root.toString(),
                leaf: proof.leaf.toString(),
            }
        } catch (error) {
            handleError(error, "CORE", { source: `MerkleTreeManager.generateProof(leaf=${leafIndex})` })
            throw error
        }
    }

    /**
     * Get Merkle proof for a specific commitment hash
     *
     * @param commitmentHash - The commitment hash to find
     * @returns Merkle proof or null if not found
     */
    async getProofForCommitment(commitmentHash: string): Promise<{
        siblings: string[][]
        pathIndices: number[]
        root: string
        leaf: string
        leafIndex: number
    } | null> {
        try {
            const normalizedCommitmentHash = normalizeCommitmentKey(commitmentHash)

            // Find the commitment in the database to get its leaf index
            const commitment = await this.commitmentRepo.findOne({
                where: { commitmentHash: normalizedCommitmentHash },
            })

            if (!commitment || commitment.leafIndex === -1) {
                log.info(`[CORE] Commitment not found: ${commitmentHash.slice(0, 10)}...`)
                return null
            }

            const proof = this.generateProof(commitment.leafIndex)
            return {
                ...proof,
                leafIndex: commitment.leafIndex,
            }
        } catch (error) {
            handleError(error, "CORE", { source: "MerkleTreeManager.getProofForCommitment" })
            // REVIEW: Throw error instead of returning null to distinguish from "not found"
            throw error
        }
    }

    /**
     * Save current tree state to database
     *
     * @param blockNumber - Current block number
     * @param manager - Optional EntityManager for transactional operations
     */
    async saveToDatabase(blockNumber: number, manager?: EntityManager): Promise<void> {
        // REVIEW: Validate blockNumber to prevent invalid saves
        if (blockNumber < 0) {
            throw new Error(`Invalid block number: ${blockNumber}`)
        }

        try {
            // Every leaf is an identity commitment row with its leaf index,
            // saved in the same transaction: writing them all again here
            // made each block that adds one rewrite the whole tree.
            const snapshot = { leaves: "identity_commitments" }

            // REVIEW: HIGH FIX - Use transactional manager if provided to ensure atomicity
            // When called within a transaction, use the provided EntityManager
            const repo = manager ? manager.getRepository(MerkleTreeState) : this.stateRepo

            await repo.save({
                treeId: this.treeId,
                rootHash: this.getRoot(),
                blockNumber,
                leafCount: this.getLeafCount(),
                treeSnapshot: snapshot,
            })

            log.info(
                `[CORE] Saved Merkle tree state: ${this.getLeafCount()} leaves at block ${blockNumber}`,
            )
        } catch (error) {
            handleError(error, "CORE", { source: "MerkleTreeManager.saveToDatabase" })
            throw error
        }
    }

    /**
     * Verify a Merkle proof
     *
     * @param proof - Merkle proof to verify
     * @param leaf - Leaf value
     * @param root - Expected root hash
     * @returns True if proof is valid
     */
    static verifyProof(
        proof: { siblings: bigint[][]; pathIndices: number[] },
        leaf: bigint,
        root: bigint,
    ): boolean {
        try {
            const verifier = new IncrementalMerkleTree(
                poseidon2,
                proof.pathIndices.length,
                BigInt(0),
                2,
            )
            return verifier.verifyProof({ ...proof, leaf, root })
        } catch (error) {
            handleError(error, "CORE", { source: "MerkleTreeManager.verifyProof" })
            return false
        }
    }

    /**
     * Get tree statistics
     *
     * @returns Tree statistics object
     */
    getStats(): {
        treeId: string
        depth: number
        leafCount: number
        capacity: number
        root: string
        utilizationPercent: number
    } {
        const capacity = Math.pow(2, this.depth)
        const leafCount = this.getLeafCount()

        return {
            treeId: this.treeId,
            depth: this.depth,
            leafCount,
            capacity,
            root: this.getRoot(),
            utilizationPercent: (leafCount / capacity) * 100,
        }
    }
}
