/**
 * The identity tree is extended per block from the tree the last commit left,
 * not rebuilt from every stored leaf; a state the kept tree does not match
 * (a commit that rolled back) rebuilds it, and the root is the same either way.
 */

import { describe, expect, it, spyOn } from "bun:test"
import { mockLogger } from "@/utilities/testSupport/coreMocks"

mockLogger()

const { MerkleTreeManager } = await import("./MerkleTreeManager")
const { forgetCommittedMerkleTree, updateMerkleTreeAfterBlock } = await import("./updateMerkleTreeAfterBlock")
const { IdentityCommitment } = await import("@/model/entities/GCRv2/IdentityCommitment")

interface Commitment { commitmentHash: string; blockNumber: number; leafIndex: number; timestamp: number }

/** gcr state in memory: the commitments table and the one tree row. */
function fakeDatabase() {
    const db = { commitments: [] as Commitment[], state: null as any }
    const repo = (entity: unknown) =>
        entity === IdentityCommitment
            ? {
                  find: async ({ where }: any) =>
                      typeof where.leafIndex === "object"
                          ? // The rebuild: every placed commitment, in leaf order
                            db.commitments
                                .filter(c => c.leafIndex >= where.leafIndex.value)
                                .sort((x, y) => x.leafIndex - y.leafIndex)
                                .map(c => ({ commitmentHash: c.commitmentHash, leafIndex: c.leafIndex }))
                          : db.commitments
                                .filter(c => c.blockNumber === where.blockNumber && c.leafIndex === -1)
                                .map(c => ({ ...c })),
                  save: async (rows: Commitment[]) => {
                      for (const row of rows) {
                          const stored = db.commitments.find(c => c.commitmentHash === row.commitmentHash)!
                          stored.leafIndex = row.leafIndex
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
        // Both TypeORM overloads: (work) and (isolationLevel, work).
        transaction: async (...args: unknown[]) => {
            const work = args.at(-1) as (m: unknown) => Promise<unknown>
            const before = structuredClone(db)
            try {
                return await work(manager)
            } catch (error) {
                Object.assign(db, before)
                throw error
            }
        },
    } as any
    return { db, dataSource, manager }
}

const leaf = (n: number) => "0x" + n.toString(16).padStart(64, "0")

function enroll(db: ReturnType<typeof fakeDatabase>["db"], blockNumber: number, count: number) {
    for (let i = 0; i < count; i++) {
        db.commitments.push({ commitmentHash: leaf(blockNumber * 100 + i), blockNumber, leafIndex: -1, timestamp: i })
    }
}

async function freshRoot(dataSource: unknown): Promise<string> {
    const rebuilt = new MerkleTreeManager(dataSource as any, 20, "global")
    await rebuilt.initialize()
    return rebuilt.getRoot()
}

describe("the identity tree across block commits", () => {
    it("is rebuilt once, then extended block by block with the root a rebuild gives", async () => {
        forgetCommittedMerkleTree()
        const { db, dataSource } = fakeDatabase()
        const rebuilds = spyOn(MerkleTreeManager.prototype, "initialize")
        try {
            for (let block = 1; block <= 4; block++) {
                enroll(db, block, 3)
                expect(await updateMerkleTreeAfterBlock(dataSource, block)).toBe(3)
            }
            expect(rebuilds).toHaveBeenCalledTimes(1)
            expect(db.state.leafCount).toBe(12)
            expect(db.commitments.map(c => c.leafIndex)).toEqual([...Array(12).keys()])
            expect(db.state.rootHash).toBe(await freshRoot(dataSource))
        } finally {
            rebuilds.mockRestore()
        }
    })

    it("is rebuilt after a commit that rolled back, from the stored leaves", async () => {
        forgetCommittedMerkleTree()
        const { db, dataSource } = fakeDatabase()
        enroll(db, 1, 2)
        await updateMerkleTreeAfterBlock(dataSource, 1)

        // The block's database transaction fails after the tree was extended
        enroll(db, 2, 2)
        await expect(
            dataSource.transaction(async (manager: any) => {
                await updateMerkleTreeAfterBlock(dataSource, 2, manager)
                throw new Error("block insert failed")
            }),
        ).rejects.toThrow("block insert failed")
        expect(db.state.leafCount).toBe(2)

        const rebuilds = spyOn(MerkleTreeManager.prototype, "initialize")
        try {
            enroll(db, 3, 1)
            await updateMerkleTreeAfterBlock(dataSource, 2)
            await updateMerkleTreeAfterBlock(dataSource, 3)
            expect(rebuilds).toHaveBeenCalledTimes(1)
            expect(db.state.leafCount).toBe(5)
            expect(db.state.rootHash).toBe(await freshRoot(dataSource))
        } finally {
            rebuilds.mockRestore()
        }
    })

    it("keeps the leaves out of the state row, and rebuilds the same root from the commitments", async () => {
        forgetCommittedMerkleTree()
        const { db, dataSource } = fakeDatabase()
        enroll(db, 1, 5)
        await updateMerkleTreeAfterBlock(dataSource, 1)
        expect(JSON.stringify(db.state.treeSnapshot)).not.toContain(leaf(100).slice(2, 20))
        expect(Array.isArray(db.state.treeSnapshot.leaves)).toBe(false)
        expect(await freshRoot(dataSource)).toBe(db.state.rootHash)
    })

    it("still loads a state row written with its leaves", async () => {
        forgetCommittedMerkleTree()
        const { db, dataSource } = fakeDatabase()
        enroll(db, 1, 4)
        await updateMerkleTreeAfterBlock(dataSource, 1)
        const root = db.state.rootHash
        db.state.treeSnapshot = { leaves: db.commitments.map(c => BigInt(c.commitmentHash).toString()) }
        db.commitments = []
        expect(await freshRoot(dataSource)).toBe(root)
    })

    it("refuses commitments that do not form the stored tree", async () => {
        forgetCommittedMerkleTree()
        const { db, dataSource } = fakeDatabase()
        enroll(db, 1, 3)
        await updateMerkleTreeAfterBlock(dataSource, 1)
        const rebuild = () => new MerkleTreeManager(dataSource as any, 20, "global").initialize()

        db.commitments[1].leafIndex = -1
        await expect(rebuild()).rejects.toThrow("do not form the stored tree")
        db.commitments[1].leafIndex = 1

        db.commitments[2].commitmentHash = leaf(999)
        await expect(rebuild()).rejects.toThrow("does not match the stored root")
    })
})

describe("loading the stored tree", () => {
    it("reads the state row and the commitments in one repeatable-read snapshot", async () => {
        const { db, dataSource } = fakeDatabase()
        enroll(db, 1, 3)
        await updateMerkleTreeAfterBlock(dataSource, 1)
        const isolation: unknown[] = []
        // Repositories taken outside the transaction have no rows to give.
        const snapshotOnly = {
            getRepository: () => ({}),
            transaction: async (...args: unknown[]) => {
                isolation.push(args.length > 1 ? args[0] : undefined)
                return (args.at(-1) as (m: unknown) => Promise<unknown>)({ getRepository: dataSource.getRepository })
            },
        }
        const loader = new MerkleTreeManager(snapshotOnly as any, 20, "global")
        expect(await loader.initialize()).toBe(true)
        expect(loader.getRoot()).toBe(db.state.rootHash)
        expect(isolation).toEqual(["REPEATABLE READ"])
    })
})
