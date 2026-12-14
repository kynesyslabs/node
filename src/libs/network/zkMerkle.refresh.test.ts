/**
 * A stale tree is rebuilt once, however many reads find it stale at once,
 * and the /zk routes serve a bounded number of requests at a time.
 */
import { beforeEach, describe, expect, it, mock } from "bun:test"

let dbState = { rootHash: "r1", leafCount: 1, blockNumber: 1 }
let builds = 0
let release: () => void = () => {}
let gate: Promise<void> = Promise.resolve()

const realManager = await import("@/features/zk/merkle/MerkleTreeManager")
mock.module("@/features/zk/merkle/MerkleTreeManager", () => ({
    ...realManager,
    MerkleTreeManager: class {
        private stats = { root: "", leafCount: 0 }
        async initialize() {
            builds++
            await gate
            this.stats = { root: dbState.rootHash, leafCount: dbState.leafCount }
        }
        getStats() {
            return this.stats
        }
        async getProofForCommitment() {
            return null
        }
    },
}))
const treeState = await import("@/features/zk/merkle/updateMerkleTreeAfterBlock")
mock.module("@/features/zk/merkle/updateMerkleTreeAfterBlock", () => ({
    ...treeState,
    getCurrentMerkleTreeState: async () => ({ ...dbState }),
}))
const realDatasource = await import("@/model/datasource")
mock.module("@/model/datasource", () => ({
    ...realDatasource,
    default: {
        getInstance: async () => ({
            getDataSource: () => ({ getRepository: () => ({ findOne: async () => null }) }),
        }),
    },
}))

const { getFreshMerkleTreeManager, registerZkRoutes, ZK_ROUTES_IN_FLIGHT } =
    await import("./zkMerkle")

function hold() {
    gate = new Promise<void>(resolve => (release = resolve))
}

beforeEach(async () => {
    gate = Promise.resolve()
    // Bring the singleton to the current state
    await getFreshMerkleTreeManager()
    builds = 0
})

describe("a stale ZK tree", () => {
    it("is rebuilt once for every read that finds it stale at the same time", async () => {
        dbState = { rootHash: "r2", leafCount: 2, blockNumber: 2 }
        hold()
        const reads = Array.from({ length: 50 }, () => getFreshMerkleTreeManager())
        await new Promise(r => setTimeout(r, 5))
        release()
        const managers = await Promise.all(reads)

        expect(builds).toBe(1)
        expect(new Set(managers).size).toBe(1)
        expect(managers[0].getStats().leafCount).toBe(2)
    })

    it("is not rebuilt while it matches the stored tree", async () => {
        await Promise.all(Array.from({ length: 10 }, () => getFreshMerkleTreeManager()))
        expect(builds).toBe(0)
    })
})

describe("the /zk routes", () => {
    it("answer busy past the in-flight limit, and serve again after", async () => {
        const routes = new Map<string, (req: any) => Promise<Response>>()
        registerZkRoutes({ get: (path: string, fn: any) => routes.set(path, fn) } as any)
        const proof = routes.get("/zk/merkle/proof/:commitment")!

        dbState = { rootHash: "r3", leafCount: 3, blockNumber: 3 }
        hold()
        const req = { params: { commitment: "1" } }
        const answers = Array.from({ length: ZK_ROUTES_IN_FLIGHT + 4 }, () => proof(req))
        await new Promise(r => setTimeout(r, 5))
        release()
        const statuses = (await Promise.all(answers)).map(r => r.status)

        expect(statuses.filter(s => s === 503).length).toBe(4)
        expect(builds).toBe(1)
        expect((await proof(req)).status).toBe(404)
    })
})
