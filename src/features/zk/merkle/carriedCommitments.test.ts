/**
 * Commitments a genesis snapshot carries over come with another chain's leaf
 * indices. Placed in this chain's tree at genesis, they and every later
 * enrollment form one tree that a restarted node can rebuild.
 */

import { describe, expect, it } from "bun:test"
import { mockLogger } from "@/utilities/testSupport/coreMocks"

mockLogger()

const { MerkleTreeManager } = await import("./MerkleTreeManager")
const { placeCarriedCommitments } = await import("./carriedCommitments")
const { forgetCommittedMerkleTree, updateMerkleTreeAfterBlock } = await import("./updateMerkleTreeAfterBlock")
const { IdentityCommitment } = await import("@/model/entities/GCRv2/IdentityCommitment")

interface Commitment { commitmentHash: string; blockNumber: number; leafIndex: number; timestamp: number }

/** The commitments table and the one tree row, in memory. */
function fakeDatabase() {
    const db = { commitments: [] as Commitment[], state: null as any }
    const repo = (entity: unknown) =>
        entity === IdentityCommitment
            ? {
                  find: async (options?: any) => {
                      const where = options?.where
                      if (!where) return db.commitments.map(c => ({ ...c }))
                      return typeof where.leafIndex === "object"
                          ? db.commitments
                                .filter(c => c.leafIndex >= where.leafIndex.value)
                                .sort((x, y) => x.leafIndex - y.leafIndex)
                                .map(c => ({ commitmentHash: c.commitmentHash, leafIndex: c.leafIndex }))
                          : db.commitments
                                .filter(c => c.blockNumber === where.blockNumber && c.leafIndex === -1)
                                .map(c => ({ ...c }))
                  },
                  save: async (rows: Commitment[]) => {
                      for (const row of rows) {
                          const stored = db.commitments.find(c => c.commitmentHash === row.commitmentHash)!
                          stored.leafIndex = row.leafIndex
                          stored.blockNumber = row.blockNumber
                      }
                  },
              }
            : {
                  findOne: async () => (db.state ? structuredClone(db.state) : null),
                  save: async (row: any) => {
                      db.state = structuredClone(row)
                  },
              }
    const manager = { getRepository: repo } as any
    const dataSource = {
        getRepository: repo,
        transaction: async (...args: unknown[]) => (args.at(-1) as (m: unknown) => Promise<unknown>)(manager),
    } as any
    return { db, dataSource, manager }
}

const leaf = (n: number) => "0x" + n.toString(16).padStart(64, "0")

/** Rows as a testnet snapshot carries them: leaf indices from that chain's tree, repeats included. */
function carry(db: ReturnType<typeof fakeDatabase>["db"]) {
    const indices = [2, 3, 1, 0, 0, 1]
    indices.forEach((leafIndex, i) =>
        db.commitments.push({ commitmentHash: leaf(900 + i), blockNumber: 529_000 + i, leafIndex, timestamp: i }),
    )
}

function enroll(db: ReturnType<typeof fakeDatabase>["db"], blockNumber: number, n: number) {
    db.commitments.push({ commitmentHash: leaf(blockNumber * 100 + n), blockNumber, leafIndex: -1, timestamp: n })
}

async function rebuiltRoot(dataSource: unknown): Promise<string> {
    const rebuilt = new MerkleTreeManager(dataSource as any, 20, "global")
    await rebuilt.initialize()
    return rebuilt.getRoot()
}

describe("carried identity commitments", () => {
    it("are placed at genesis as leaves 0..n-1 of this chain's tree, with its state stored", async () => {
        const { db, dataSource, manager } = fakeDatabase()
        carry(db)

        expect(await placeCarriedCommitments(manager)).toBe(6)

        expect(db.commitments.map(c => c.leafIndex).sort()).toEqual([0, 1, 2, 3, 4, 5])
        expect(db.commitments.every(c => c.blockNumber === 0)).toBe(true)
        expect(db.state.leafCount).toBe(6)
        expect(db.state.blockNumber).toBe(0)
        expect(await rebuiltRoot(dataSource)).toBe(db.state.rootHash)
    })

    it("are placed in the same order on every node", async () => {
        const a = fakeDatabase()
        const b = fakeDatabase()
        carry(a.db)
        carry(b.db)
        b.db.commitments.reverse()

        await placeCarriedCommitments(a.manager)
        await placeCarriedCommitments(b.manager)

        expect(b.db.state.rootHash).toBe(a.db.state.rootHash)
    })

    it("leave a tree a restarted node rebuilds at every later enrollment", async () => {
        forgetCommittedMerkleTree()
        const { db, dataSource, manager } = fakeDatabase()
        carry(db)
        await placeCarriedCommitments(manager)

        enroll(db, 5, 1)
        expect(await updateMerkleTreeAfterBlock(dataSource, 5)).toBe(1)
        expect(db.state.leafCount).toBe(7)

        // The node restarts: the next enrollment rebuilds the tree from the rows
        forgetCommittedMerkleTree()
        enroll(db, 17, 1)
        expect(await updateMerkleTreeAfterBlock(dataSource, 17)).toBe(1)
        expect(db.state.leafCount).toBe(8)
        expect(await rebuiltRoot(dataSource)).toBe(db.state.rootHash)
    })

    it("are not touched by an empty snapshot", async () => {
        const { db, manager } = fakeDatabase()
        expect(await placeCarriedCommitments(manager)).toBe(0)
        expect(db.state).toBeNull()
    })
})
