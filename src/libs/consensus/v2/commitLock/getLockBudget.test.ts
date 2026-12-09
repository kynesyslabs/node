import { afterAll, describe, expect, it, jest, mock, setSystemTime } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { mockCore } from "src/utilities/testSupport/coreMocks"

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "getlock-budget-"))
const identityFile = path.join(dir, ".demos_identity")

const sharedState: Record<string, any> = {
    lastBlockNumber: 9,
    lastBlockHash: "hash-9",
    genesisBlockHash: "hash-0",
    publicKeyHex: "me",
    identityFile,
}
mockCore(sharedState)

const committeeReads = jest.fn(async () => ["a", "b", "me"])
const lockReads = jest.fn(() => null)

mock.module("src/libs/network/server_rpc", () => ({
    emptyResponse: { result: 200, response: null, require_reply: false, extra: null },
    serverRpcBun: jest.fn(),
}))
const realShard = await import("../routines/getShard")
mock.module("../routines/getShard", () => ({ ...realShard, getBoundCommittee: committeeReads }))
const realCommitted = await import("../routines/committedBlock")
mock.module("../routines/committedBlock", () => ({ ...realCommitted, committedHeightRefusal: async () => null }))
mock.module("src/libs/utils/calibrateTime", () => ({ getNetworkTimestamp: () => 0 }))
const realDomain = await import("./domain")
mock.module("./domain", () => ({ ...realDomain, commitLockActive: () => true }))
const realLockStore = await import("./lockStore")
mock.module("./lockStore", () => ({ ...realLockStore, lockAt: lockReads }))

const { manageGetLock, GETLOCK_BURST } = await import("./getLock")

afterAll(() => {
    setSystemTime()
    fs.rmSync(dir, { recursive: true, force: true })
})

describe("lock queries from one member", () => {
    it("are answered up to a burst, then 429 until the bucket refills; other members are unaffected", async () => {
        setSystemTime(new Date(1_000_000))
        for (let i = 0; i < GETLOCK_BURST; i++) {
            expect((await manageGetLock("a", [10])).result).toBe(200)
        }
        expect((await manageGetLock("a", [10])).result).toBe(429)
        expect((await manageGetLock("b", [10])).result).toBe(200)

        setSystemTime(new Date(1_001_100))
        expect((await manageGetLock("a", [10])).result).toBe(200)
        expect((await manageGetLock("a", [10])).result).toBe(429)
    })

    it("read the committee and the lock files once while nothing changes", async () => {
        sharedState.lastBlockNumber = 10
        sharedState.lastBlockHash = "hash-10"
        committeeReads.mockClear()
        lockReads.mockClear()
        for (const member of ["a", "b", "me"]) {
            expect((await manageGetLock(member, [11])).result).toBe(200)
        }
        expect(committeeReads).toHaveBeenCalledTimes(1)
        expect(lockReads).toHaveBeenCalledTimes(1)

        fs.writeFileSync(realLockStore.commitLockPath(identityFile), "{}")
        expect((await manageGetLock("a", [11])).result).toBe(200)
        expect(lockReads).toHaveBeenCalledTimes(2)
    })

    it("still refuse a sender outside the committee", async () => {
        expect((await manageGetLock("stranger", [11])).result).toBe(401)
    })
})
