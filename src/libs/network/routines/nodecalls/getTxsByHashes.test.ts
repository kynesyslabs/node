/**
 * getTxsByHashes falls back to the mempool for a block this node has not applied
 * yet, stamped with its latest block number. Block sync rejects that stamp, so
 * in practice only the commitLock rebuild uses these. A reader of the public
 * nodeCall must be able to tell those apart from included ones.
 */

import { beforeEach, describe, expect, it, jest } from "bun:test"

const getTransactionsFromHashes = jest.fn(async (..._args: unknown[]) => [] as any[])
const getTransactionsByHashes = jest.fn(async (..._args: unknown[]) => [] as any[])
const sharedState = { lastBlockNumber: 4242, batchSyncTxLimit: 100 }

jest.mock("src/libs/blockchain/chain", () => ({ __esModule: true, default: { getTransactionsFromHashes } }))
jest.mock("@/libs/blockchain/mempool", () => ({ __esModule: true, default: { getTransactionsByHashes } }))
jest.mock("@/utilities/sharedState", () => ({ getSharedState: sharedState }))
jest.mock("src/utilities/logger", () => ({
    __esModule: true,
    default: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), warning: jest.fn(), error: jest.fn(), only: jest.fn() },
}))

const { default: getTxsByHashes } = await import("./getTxsByHashes")
const { resetRoundTxs, endRoundTxs, holdRoundTxs } = await import("src/libs/consensus/v2/routines/roundTxs")

beforeEach(() => {
    getTransactionsFromHashes.mockReset()
    getTransactionsByHashes.mockReset()
    getTransactionsFromHashes.mockResolvedValue([])
    getTransactionsByHashes.mockResolvedValue([])
    sharedState.lastBlockNumber = 4242
})

describe("getTxsByHashes", () => {
    it("serves a mempool transaction at the latest block number", async () => {
        getTransactionsByHashes.mockResolvedValue([{ hash: "0xpending", content: { nonce: 1 } }])

        const reply = await getTxsByHashes({ hashes: ["0xpending"] })

        expect(reply.result).toBe(200)
        expect(reply.response).toHaveLength(1)
        expect(reply.response[0].hash).toBe("0xpending")
        expect(reply.response[0].blockNumber).toBe(4242)
    })

    it("marks a mempool transaction as pending", async () => {
        getTransactionsByHashes.mockResolvedValue([{ hash: "0xpending", content: { nonce: 1 } }])

        const reply = await getTxsByHashes({ hashes: ["0xpending"] })

        expect(reply.response[0].pending).toBe(true)
    })

    it("does not mark a stored transaction as pending", async () => {
        getTransactionsFromHashes.mockResolvedValue([{ hash: "0xstored", blockNumber: 4200 }])

        const reply = await getTxsByHashes({ hashes: ["0xstored"] })

        expect(reply.response).toEqual([{ hash: "0xstored", blockNumber: 4200 }])
        expect(getTransactionsByHashes).not.toHaveBeenCalled()
    })

    it("marks only the mempool part of a mixed request", async () => {
        getTransactionsFromHashes.mockResolvedValue([{ hash: "0xstored", blockNumber: 4200 }])
        getTransactionsByHashes.mockResolvedValue([{ hash: "0xpending" }])

        const reply = await getTxsByHashes({ hashes: ["0xstored", "0xpending"] })

        expect(getTransactionsByHashes).toHaveBeenCalledWith(["0xpending"])
        const byHash = Object.fromEntries(reply.response.map((tx: any) => [tx.hash, tx]))
        expect(byHash["0xstored"].pending).toBeUndefined()
        expect(byHash["0xstored"].blockNumber).toBe(4200)
        expect(byHash["0xpending"].pending).toBe(true)
        expect(byHash["0xpending"].blockNumber).toBe(4242)
    })
})

describe("getTxsByHashes: the rows a running round holds for its lists", () => {
    const HEIGHT = 4243
    const row = { hash: "0xlisted", content: { nonce: 1 }, reference_block: 4242, blockNumber: HEIGHT }

    beforeEach(() => resetRoundTxs())

    it("serves a listed transaction the pool no longer holds, as a pooled one", async () => {
        holdRoundTxs(HEIGHT, ["0xlisted"], [row as any])

        const reply = await getTxsByHashes({ hashes: ["0xlisted"] })

        expect(reply.result).toBe(200)
        expect(reply.response).toEqual([{ ...row, blockNumber: 4242, pending: true }])
        // Not read from the pool a second time
        expect(getTransactionsByHashes).not.toHaveBeenCalled()
    })

    it("serves it without the verdict the round's own judgement wrote on the row", async () => {
        const judged = { ...row, status: "failed", attrs: { code: "TX_NONCE_INVALID_LOW" } }
        holdRoundTxs(HEIGHT, ["0xlisted"], [judged as any])

        const reply = await getTxsByHashes({ hashes: ["0xlisted"] })

        expect(reply.response[0].status).toBe("pending")
        expect("attrs" in reply.response[0]).toBe(false)
        // The row the round forges from is left as judged
        expect(judged.status).toBe("failed")
    })

    it("still reads the rest of a request from the pool", async () => {
        holdRoundTxs(HEIGHT, ["0xlisted"], [row as any])
        getTransactionsByHashes.mockResolvedValue([{ hash: "0xpending" }])

        const reply = await getTxsByHashes({ hashes: ["0xlisted", "0xpending"] })

        expect(getTransactionsByHashes).toHaveBeenCalledWith(["0xpending"])
        expect(reply.response.map((tx: any) => tx.hash)).toEqual(["0xlisted", "0xpending"])
    })

    it("serves nothing from memory once the round has ended", async () => {
        holdRoundTxs(HEIGHT, ["0xlisted"], [row as any])
        endRoundTxs(HEIGHT)

        const reply = await getTxsByHashes({ hashes: ["0xlisted"] })

        expect(reply.result).toBe(404)
        expect(getTransactionsByHashes).toHaveBeenCalledWith(["0xlisted"])
    })

    it("holds a row only for a hash the round listed", async () => {
        holdRoundTxs(HEIGHT, ["0xlisted"], [row as any, { ...row, hash: "0xother" } as any])

        const reply = await getTxsByHashes({ hashes: ["0xother"] })

        expect(reply.result).toBe(404)
    })
})
