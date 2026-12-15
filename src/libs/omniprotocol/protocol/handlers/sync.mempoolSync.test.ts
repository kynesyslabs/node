/**
 * MEMPOOL_SYNC needs a verified key, which any caller can create for free.
 * Like GET_MEMPOOL, only a merge-eligible validator reads the whole pool;
 * any other caller gets the first page the nodeCall route serves.
 */

import { beforeEach, describe, expect, it, jest, mock } from "bun:test"

const STAKED = "0x" + "11".repeat(32)
const FREE_KEY = "0x" + "99".repeat(32)
const POOL_SIZE = 250
const POOL = Array.from({ length: POOL_SIZE }, (_, i) => ({
    hash: "0x" + i.toString(16).padStart(64, "0"),
}))

const getMempool = jest.fn(async (..._args: unknown[]) => POOL as any[])
const getMempoolPage = jest.fn(async (start: number, limit: number) => ({
    txs: POOL.slice(start, start + limit) as any[],
    total: POOL_SIZE,
}))
const isMergePeerEligible = jest.fn(async (key: string) => key === STAKED)

// The caller's page key; trust is judged by publicReadCap's own tests.
mock.module("src/libs/network/publicReadCap", () => ({
    trustedCallerKey: async (sender: string, ip?: string) => (sender ? `key:${sender}` : `ip:${ip}`),
    runPublicRead: async (_sender: string, _ip: string | undefined, read: () => Promise<unknown>) => read(),
}))
mock.module("src/libs/consensus/mergePeerEligibility", () => ({
    isMergePeerEligible,
}))
mock.module("src/libs/blockchain/mempool", () => ({
    __esModule: true,
    default: { getMempool, getMempoolPage },
}))
mock.module("../../serialization/sync", () => ({
    decodeBlockHashRequest: jest.fn(),
    decodeBlockSyncRequest: jest.fn(),
    decodeBlocksRequest: jest.fn(),
    decodeMempoolMergeRequest: jest.fn(),
    decodeMempoolSyncRequest: jest.fn(),
    decodeTransactionHashRequest: jest.fn(),
    encodeBlockResponse: jest.fn(),
    encodeBlockSyncResponse: jest.fn(),
    encodeBlocksResponse: jest.fn(),
    encodeBlockMetadata: jest.fn(),
    encodeMempoolResponse: jest.fn(),
    encodeMempoolSyncResponse: (r: unknown) => r,
}))
mock.module("../../serialization/transaction", () => ({
    decodeTransaction: jest.fn(),
    encodeTransaction: (tx: { hash: string }) => tx.hash,
    encodeTransactionEnvelope: jest.fn(),
}))

const { handleMempoolSync } = await import("./sync")
const { default: hashing } = await import("src/libs/crypto/hashing")

const call = (context: { peerIdentity?: string; isAuthenticated?: boolean }) =>
    (handleMempoolSync as any)({ message: { payload: Buffer.alloc(0) }, context })

beforeEach(() => {
    getMempool.mockClear()
    getMempoolPage.mockClear()
    isMergePeerEligible.mockClear()
})

describe("handleMempoolSync", () => {
    it("serves an authenticated non-validator only the first page without loading the whole pool", async () => {
        const reply = await call({ peerIdentity: FREE_KEY, isAuthenticated: true })
        const pageHashes = POOL.slice(0, 100).map(tx => tx.hash.slice(2))

        expect(isMergePeerEligible).toHaveBeenCalledWith(FREE_KEY)
        expect(getMempoolPage).toHaveBeenCalledWith(0, 100)
        expect(getMempool).not.toHaveBeenCalled()
        expect(reply.status).toBe(200)
        expect(reply.txCount).toBe(100)
        expect(reply.transactionHashes).toHaveLength(100)
        expect(reply.transactionHashes.map((b: Buffer) => `0x${b.toString("hex")}`)).toEqual(
            POOL.slice(0, 100).map(tx => tx.hash),
        )
        expect(reply.mempoolHash).toEqual(Buffer.from(hashing.sha256(JSON.stringify(pageHashes)), "hex"))
    })

    it("does not take an unproven identity for a validator", async () => {
        await call({ peerIdentity: STAKED, isAuthenticated: false })
        expect(getMempoolPage).toHaveBeenCalledWith(0, 100)
        expect(getMempool).not.toHaveBeenCalled()
    })

    it("serves a merge-eligible validator the whole pool", async () => {
        const reply = await call({ peerIdentity: STAKED, isAuthenticated: true })

        expect(getMempool).toHaveBeenCalledTimes(1)
        expect(getMempoolPage).not.toHaveBeenCalled()
        expect(reply.status).toBe(200)
        expect(reply.txCount).toBe(POOL_SIZE)
        expect(reply.transactionHashes).toHaveLength(POOL_SIZE)
    })
})
