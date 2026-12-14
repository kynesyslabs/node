/**
 * Relay signatures in a merged pool are checked in the validator workers,
 * off the thread that runs consensus; when no worker can run the check it
 * runs here, with the same verdict.
 */

import { beforeEach, describe, expect, it, mock } from "bun:test"

let poolVerdict: () => Promise<boolean>
let poolCalls = 0
let poolLane: unknown
mock.module("./txValidatorPool", () => ({
    __esModule: true,
    default: {
        getInstance: () => ({
            verify: (_signed: unknown, lane?: unknown) => {
                poolCalls++
                poolLane = lane
                return poolVerdict()
            },
        }),
    },
}))

let localCalls = 0
mock.module("./systemRelayTx", () => ({
    verifyRelaySignatureHere: async () => {
        localCalls++
        return true
    },
}))

const { verifyRelayInPool } = await import("./relayVerifyPool")

const signed = {
    algorithm: "ed25519",
    message: new Uint8Array([1]),
    signature: new Uint8Array(64),
    publicKey: new Uint8Array(32),
}

beforeEach(() => {
    poolCalls = 0
    localCalls = 0
})

describe("verifyRelayInPool", () => {
    it("takes the worker's verdict, false included", async () => {
        poolVerdict = async () => false
        expect(await verifyRelayInPool(signed)).toBe(false)
        expect(poolCalls).toBe(1)
        expect(localCalls).toBe(0)
    })

    it("runs on the consensus lane, which outside requests cannot fill", async () => {
        poolVerdict = async () => true
        await verifyRelayInPool(signed)
        expect(poolLane).toBe("consensus")
    })

    it("checks on this thread when the pool cannot run the check", async () => {
        poolVerdict = async () => {
            throw new Error("TxValidatorPool.verify() called but pool is not started")
        }
        expect(await verifyRelayInPool(signed)).toBe(true)
        expect(localCalls).toBe(1)
    })
})
