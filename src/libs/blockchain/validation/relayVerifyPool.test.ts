/** Relay dispatch and worker verdict handling. */

import { beforeEach, describe, expect, it, mock } from "bun:test"

let poolVerdict: () => Promise<{ hash: string; valid: boolean }>
let poolCalls = 0
let poolLane: unknown
let poolTx: unknown
mock.module("./txValidatorPool", () => ({
    __esModule: true,
    default: {
        getInstance: () => ({
            verifyRelayTx: (tx: unknown, _refuse: boolean, lane?: unknown) => {
                poolCalls++
                poolLane = lane
                poolTx = tx
                return poolVerdict()
            },
        }),
    },
}))

const { verifyRelayTxInPool } = await import("./relayVerifyPool")
const tx = {
    hash: "0xbatch",
    signature: { type: "ed25519", data: "abcd" },
    content: {
        type: "l2psBatch",
        from: "0xabc",
        to: "0xabc",
        timestamp: 1_760_000_000_123,
        amount: 0,
        transaction_fee: { network_fee: 0, rpc_fee: 0, additional_fee: 0 },
    },
}

beforeEach(() => {
    poolCalls = 0
})

describe("verifyRelayTxInPool", () => {
    it("passes the complete transaction to the worker and keeps its verdict", async () => {
        poolVerdict = async () => ({ hash: tx.hash, valid: true })
        expect(await verifyRelayTxInPool(tx as never, true)).toEqual({
            hash: tx.hash,
            valid: true,
        })
        expect(poolCalls).toBe(1)
        expect(poolTx).toBe(tx)
    })

    it("runs on the consensus lane, which outside requests cannot fill", async () => {
        poolVerdict = async () => ({ hash: tx.hash, valid: true })
        await verifyRelayTxInPool(tx as never, true)
        expect(poolLane).toBe("consensus")
    })

    it("does not admit a transaction when the worker cannot judge it", async () => {
        poolVerdict = async () => {
            throw new Error("worker unavailable")
        }
        expect(await verifyRelayTxInPool(tx as never, true)).toMatchObject({
            hash: tx.hash,
            valid: false,
            undecided: true,
            reason: "relay verification unavailable: worker unavailable",
        })
        expect(poolCalls).toBe(1)
    })
})
