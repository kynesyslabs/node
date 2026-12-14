/**
 * The OmniProtocol mempool merge feeds the same pool admission as the HTTP
 * `mempool` method, so it has the same gate: merge-eligible validators only.
 */

import { beforeEach, describe, expect, it, jest, mock } from "bun:test"
import "src/libs/blockchain/mempoolLimits"

const STAKED = "0x" + "11".repeat(32)

let batch: Buffer[] = [Buffer.from(JSON.stringify({ hash: "0x1" }))]
let pool: unknown[] = []
const receive = jest.fn(async (..._args: unknown[]) => ({ success: true, mempool: pool }))

mock.module("src/libs/consensus/mergePeerEligibility", () => ({
    isMergePeerEligible: async (key: string) => key === STAKED,
}))
mock.module("src/libs/blockchain/mempool", () => ({ __esModule: true, default: { receive } }))
mock.module("../../serialization/sync", () => ({
    decodeBlockHashRequest: jest.fn(),
    decodeBlockSyncRequest: jest.fn(),
    decodeBlocksRequest: jest.fn(),
    decodeMempoolMergeRequest: () => decodeRequest(),
    decodeMempoolSyncRequest: jest.fn(),
    decodeTransactionHashRequest: jest.fn(),
    encodeBlockResponse: jest.fn(),
    encodeBlockSyncResponse: jest.fn(),
    encodeBlocksResponse: jest.fn(),
    encodeBlockMetadata: jest.fn(),
    encodeMempoolResponse: (r: unknown) => r,
    encodeMempoolSyncResponse: jest.fn(),
}))
mock.module("../../serialization/transaction", () => ({
    decodeTransaction: jest.fn(),
    encodeTransaction: (tx: unknown) => tx,
    encodeTransactionEnvelope: jest.fn(),
}))

const decodeRequest = jest.fn(() => ({ transactions: batch }))
const { handleMempoolMerge } = await import("./sync")
const { __resetMergeBudget } = await import("src/libs/network/mergeBudget")
const { getMempoolLimits } = await import("src/libs/blockchain/mempoolLimits")

const call = (peerIdentity: string | undefined, payload = Buffer.from("x")) =>
    (handleMempoolMerge as any)({
        message: { payload },
        context: { peerIdentity },
    })

beforeEach(() => {
    __resetMergeBudget()
    pool = []
    receive.mockClear()
    batch = [Buffer.from(JSON.stringify({ hash: "0x1" }))]
})

describe("handleMempoolMerge sender gate", () => {
    it("refuses a caller with no authenticated identity", async () => {
        expect(await call(undefined)).toEqual({ status: 401, transactions: [] })
        expect(receive).not.toHaveBeenCalled()
    })

    it("refuses an authenticated identity that is not merge-eligible", async () => {
        expect(await call("0x" + "99".repeat(32))).toEqual({ status: 401, transactions: [] })
        expect(receive).not.toHaveBeenCalled()
    })

    it("merges for an eligible validator", async () => {
        expect(await call(STAKED)).toEqual({ status: 200, transactions: [] })
        expect(receive).toHaveBeenCalledTimes(1)
        // The proof checks the merge starts are
        // taken from this peer's bucket, as they are for the HTTP and omni
        // control `mempool` method.
        expect(receive).toHaveBeenCalledWith([{ hash: "0x1" }], true, { mergePeer: STAKED })
    })

    it("refuses a batch longer than a pool can be", async () => {
        batch = Array.from({ length: 10_001 }, () => Buffer.from("{}"))
        expect(await call(STAKED)).toEqual({ status: 400, transactions: [] })
        expect(receive).not.toHaveBeenCalled()
    })
})

describe("handleMempoolMerge budget and reply", () => {
    it("charges the same per-validator budget as the HTTP merge", async () => {
        const codes: number[] = []
        for (let i = 0; i < 40; i++) codes.push((await call(STAKED)).status)
        expect(codes.slice(0, 32).every(code => code === 200)).toBe(true)
        expect(codes.slice(32).every(code => code === 429)).toBe(true)
        expect(receive).toHaveBeenCalledTimes(32)
    })

    it("answers with one merge request's worth of the pool, not all of it", async () => {
        const { maxTxs } = getMempoolLimits()
        pool = Array.from({ length: maxTxs + 500 }, (_, i) => ({ hash: `0x${i}` }))
        const reply = await call(STAKED)
        expect(reply.status).toBe(200)
        expect(reply.transactions.length).toBeLessThanOrEqual(maxTxs)
        expect(reply.transactions.length).toBeGreaterThan(0)
    })

    it("refuses a frame over the byte budget before decoding it, and charges frames at their wire size", async () => {
        const { MERGE_BYTES_BURST } = await import("src/utilities/constants")
        const frame = Buffer.alloc(16 * 1024 * 1024 - 2)
        const codes: number[] = []
        for (let i = 0; i < 4; i++) codes.push((await call(STAKED, frame)).status)
        // The decoded txs are tiny; the frames still spend the burst
        expect(codes.filter(code => code === 200).length).toBe(Math.floor(MERGE_BYTES_BURST / frame.length))
        decodeRequest.mockClear()
        expect((await call(STAKED, frame)).status).toBe(429)
        expect(decodeRequest).not.toHaveBeenCalled()
    })

    it("keeps the bytes of frames that fail to decode, so malformed merges are not free", async () => {
        const { MERGE_BYTES_BURST } = await import("src/utilities/constants")
        const frame = Buffer.alloc(16 * 1024 * 1024 - 2)
        batch = [Buffer.from("{not json")]
        decodeRequest.mockClear()
        const codes: number[] = []
        for (let i = 0; i < 4; i++) codes.push((await call(STAKED, frame)).status)
        const decodedOnce = Math.floor(MERGE_BYTES_BURST / frame.length)
        expect(codes.filter(code => code === 400).length).toBe(decodedOnce)
        expect(codes.filter(code => code === 429).length).toBe(4 - decodedOnce)
        expect(decodeRequest).toHaveBeenCalledTimes(decodedOnce)
    })
})
