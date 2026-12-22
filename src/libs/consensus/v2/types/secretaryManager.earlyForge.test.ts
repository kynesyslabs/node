/**
 * A secretary whose round starts inside the last second of the parent's
 * interval waits for the interval to end; an earlier start is refused.
 */

import { beforeEach, describe, expect, mock, test } from "bun:test"
import { mockSecretaryDeps } from "./secretaryManager.testMocks"

const sharedState: Record<string, any> = {
    lastBlockNumber: 100,
    publicKeyHex: "0x" + "aa".repeat(32),
    shardSize: 4,
    forkConfig: {},
    getConsensusTime: () => 10,
}
const seconds = () => Math.floor(Date.now() / 1000)
let parentTimestamp = 0

mockSecretaryDeps(sharedState)
mock.module("src/libs/blockchain/chain", () => ({
    __esModule: true,
    default: { getBlockByNumber: async () => ({ content: { timestamp: parentTimestamp } }) },
}))
mock.module("src/libs/utils/calibrateTime", () => ({ getNetworkTimestamp: seconds }))

const secretary = (await import("./secretaryManager")).default

function manager() {
    const instance = secretary.getInstance(101, true)
    instance.shard = { blockRef: 101, members: [], validationPhases: {} } as any
    return instance as any
}

beforeEach(() => (secretary as any).instances.clear())

describe("parent interval floor", () => {
    test("waits out a start under a second early", async () => {
        parentTimestamp = seconds() - 9
        const floor = parentTimestamp + 10
        await manager().assertParentIntervalElapsed(100)
        expect(Date.now()).toBeGreaterThanOrEqual(floor * 1000 - 5)
    })

    test("refuses a start more than a second early", async () => {
        parentTimestamp = seconds() - 5
        await expect(manager().assertParentIntervalElapsed(100)).rejects.toThrow("Too early to forge")
    })

    test("starts at once after the interval", async () => {
        parentTimestamp = seconds() - 10
        const before = Date.now()
        await manager().assertParentIntervalElapsed(100)
        expect(Date.now() - before).toBeLessThan(200)
    })
})
