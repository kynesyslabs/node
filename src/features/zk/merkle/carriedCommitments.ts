/**
 * Identity commitments a genesis snapshot carries over were placed in another
 * chain's tree: their leaf indices (and block numbers) belong to it. This
 * chain's tree starts at genesis, so the carried rows are placed in it there,
 * in one fixed order, and the tree state is stored with them. Without that,
 * the first enrollment starts an empty tree while a rebuild counts every
 * carried row, and a node that restarts can never rebuild the tree again.
 */

import type { EntityManager } from "typeorm"
import { compareCodeUnits } from "src/libs/crypto/canonicalJson"
import { IdentityCommitment } from "@/model/entities/GCRv2/IdentityCommitment"
import { MerkleTreeState } from "@/model/entities/GCRv2/MerkleTreeState"
import { merkleRootOf } from "./MerkleTreeManager"
import { GLOBAL_TREE_CAPACITY, GLOBAL_TREE_DEPTH, GLOBAL_TREE_ID } from "./globalTree"

/** Where a carried commitment sits in this chain's tree: its old block, then its hash. */
function carriedOrder(a: IdentityCommitment, b: IdentityCommitment): number {
    return a.blockNumber - b.blockNumber || compareCodeUnits(a.commitmentHash, b.commitmentHash)
}

/**
 * Places every carried commitment at block 0 with leaf indices 0..n-1 and
 * stores the tree they form. Runs in the genesis transaction, after the rows
 * are inserted into an empty table; returns the number placed.
 */
export async function placeCarriedCommitments(em: EntityManager): Promise<number> {
    const commitments = em.getRepository(IdentityCommitment)
    const carried = await commitments.find()
    if (carried.length === 0) return 0
    if (carried.length > GLOBAL_TREE_CAPACITY) {
        throw new Error(
            `Carried identity commitments exceed the tree capacity: ${carried.length} > ${GLOBAL_TREE_CAPACITY}`,
        )
    }
    carried.sort(carriedOrder)
    carried.forEach((row, leafIndex) => {
        row.leafIndex = leafIndex
        row.blockNumber = 0
    })
    await commitments.save(carried)
    await em.getRepository(MerkleTreeState).save({
        treeId: GLOBAL_TREE_ID,
        rootHash: merkleRootOf(carried.map(row => row.commitmentHash), GLOBAL_TREE_DEPTH),
        blockNumber: 0,
        leafCount: carried.length,
        // Same marker the block commit writes: the leaves are the commitment rows
        treeSnapshot: { leaves: "identity_commitments" },
    })
    return carried.length
}
